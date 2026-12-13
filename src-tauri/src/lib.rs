//! 电警喵启动器客户端：单实例、窗口与托盘、游戏安装与启动、组队大厅代理、云存档。

mod catalog;
mod cloud_save;
mod installer;
mod launcher_update;
mod net;
mod netcheck;
use net::SendExt;
mod save_api;
mod settings;

use installer::{Event, GameManager, GameSpec, GameState};
use launcher_update::LauncherUpdate;
use serde::Serialize;
use serde_json::{json, Value};
use settings::{AppConfig, GameInfo, Settings};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::http::{header, Response, StatusCode};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

const GAME_SCHEME: &str = "djm-game";
const KEYRING_SERVICE: &str = "com.dianjingmiao.launcher";
const KEYRING_USER: &str = "login-secret";

// ---------- 状态 ----------

struct AppState {
    config: AppConfig,
    catalog: Mutex<Value>,
    games_info: Mutex<Vec<GameInfo>>,
    data_dir: PathBuf,
    settings: Mutex<Settings>,
    games: Arc<GameManager>,
    secret: Mutex<String>,
    first_run: bool,
    running: Mutex<HashSet<String>>,
    pending_link: Mutex<Option<Value>>,
    tray: Mutex<Option<TrayIcon>>,
    notified: Mutex<HashSet<String>>,
    /// 玩家上线提醒：游戏 ID → (已知的最近上线时间, 上次提醒时刻)。
    online_seen: Mutex<HashMap<String, (String, Option<std::time::Instant>)>>,
    quitting: AtomicBool,
    http: reqwest::Client,
    launcher_update: LauncherUpdate,
    last_refresh: Mutex<Option<std::time::Instant>>,
    /// 云存档：每个游戏上次与云端一致时的云端指纹。
    save_records: cloud_save::SyncRecords,
    /// 正在同步存档的游戏（上传未完成时不比对、不启动）。
    syncing: Mutex<HashSet<String>>,
    /// 游戏存档接口（本机），启动失败时为 None。
    save_api: Mutex<Option<Arc<save_api::SaveApi>>>,
    /// 等待上传的存档：游戏 ID → 上传任务。
    save_jobs: Mutex<HashMap<String, SaveJob>>,
}

/// 一个游戏的存档上传任务。游戏请求上传后等待 SAVE_DEBOUNCE_MS 再打包（游戏可能还在写其他文件），
/// 冷却期（两次上传的最短间隔，或服务端返回的 429）内的多次请求合并为一次，冷却结束后上传最新的存档。
#[derive(Default)]
struct SaveJob {
    /// 等待上传：(存档点名称, 触发方式)。
    pending: Option<(String, &'static str)>,
    /// 计划上传的时刻（毫秒）。
    due: i64,
    /// 冷却结束的时刻（毫秒）。
    not_before: i64,
    worker: bool,
    uploading: bool,
    failures: u32,
    /// 上一次上传的结果。
    last: Value,
}

/// 游戏请求上传后等待的时间（合并短时间内的多次请求）。
const SAVE_DEBOUNCE_MS: i64 = 2_000;
/// 两次上传的最短间隔（与服务端一致，服务端返回 429 时以服务端为准）。
const SAVE_MIN_INTERVAL_MS: i64 = 60_000;
/// 网络失败后重试的间隔与次数。
const SAVE_RETRY_MS: i64 = 60_000;
const SAVE_RETRIES: u32 = 3;

impl AppState {
    fn settings(&self) -> Settings {
        self.settings.lock().unwrap().clone()
    }

    fn game_name(&self, game_id: &str) -> String {
        self.games_info.lock().unwrap().iter().find(|g| g.id == game_id).map(|g| g.name.clone()).unwrap_or_else(|| game_id.into())
    }
}

#[derive(Debug, Serialize)]
struct CmdError {
    message: String,
    status: Option<u16>,
}

impl From<String> for CmdError {
    fn from(message: String) -> Self {
        CmdError { message, status: None }
    }
}

impl From<&str> for CmdError {
    fn from(message: &str) -> Self {
        CmdError { message: message.into(), status: None }
    }
}

type CmdResult<T> = Result<T, CmdError>;

// ---------- 登录口令：Windows 凭据管理器 ----------

fn keyring_entry() -> Result<keyring::Entry, keyring::Error> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
}

fn load_secret() -> CmdResult<String> {
    match keyring_entry().and_then(|entry| entry.get_password()) {
        Ok(secret) if !secret.is_empty() => Ok(secret),
        Err(keyring::Error::NoEntry) => Ok(String::new()),
        _ => Err("暂时无法读取 Windows 中的登录口令，请重试。".into()),
    }
}

// 在加载目录、启动下载器之前判断。旧版用户即使没有保存过设置，也可能已有游戏或缓存。
fn fresh_profile(dir: &std::path::Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_none())
}

/// 凭据存储不可用时只保留在内存中，不写明文文件。
fn store_secret(state: &AppState, secret: &str) -> bool {
    *state.secret.lock().unwrap() = secret.to_string();
    keyring_entry().and_then(|entry| entry.set_password(secret)).is_ok()
}

// ---------- 深度链接：--game=<id>、dianjingmiao://game/<id>、dianjingmiao://join/<id>/<房间>、dianjingmiao://lobby ----------

/// 房间号：字母、数字、_ 和 -，最多 64 个字符（与服务端 live-rooms.cjs 一致）。
fn valid_room(room: &str) -> bool {
    !room.is_empty() && room.len() <= 64 && room.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn parse_link(args: &[String]) -> Option<Value> {
    for arg in args {
        if let Some(id) = arg.strip_prefix("--game=") {
            return Some(json!({ "gameId": id }));
        }
        if let Some(rest) = arg.strip_prefix("dianjingmiao://") {
            if let Some(id) = rest.strip_prefix("game/") {
                return Some(json!({ "gameId": id.trim_end_matches('/') }));
            }
            if let Some((id, room)) = rest.strip_prefix("join/").and_then(|r| r.trim_end_matches('/').split_once('/')) {
                if valid_room(room) {
                    return Some(json!({ "gameId": id, "join": room }));
                }
            }
            if rest.starts_with("lobby") {
                return Some(json!({ "view": "lobby" }));
            }
        }
    }
    None
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    // 从托盘重新打开时顺便检查游戏目录和游戏更新（距上次超过 1 分钟才检查）。
    let handle = app.clone();
    tauri::async_runtime::spawn(async move { refresh_all(&handle, Duration::from_secs(60)).await });
}

fn ensure_tray(app: &AppHandle) -> tauri::Result<()> {
    let state = app.state::<AppState>();
    let mut tray = state.tray.lock().unwrap();
    if tray.is_some() {
        return Ok(());
    }
    let show = MenuItem::with_id(app, "show", "显示主界面", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出启动器", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut builder = TrayIconBuilder::with_id("main").tooltip("电警喵启动器").menu(&menu).show_menu_on_left_click(false);
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let icon = builder
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "quit" => {
                app.state::<AppState>().quitting.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    *tray = Some(icon);
    Ok(())
}

/// 关闭主窗口：按设置最小化到托盘或退出。
fn close_main(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.settings().close_action == "tray" && !state.quitting.load(Ordering::SeqCst) {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.hide();
        }
        let _ = ensure_tray(app);
    } else {
        state.quitting.store(true, Ordering::SeqCst);
        app.exit(0);
    }
}

fn notify(app: &AppHandle, body: String) {
    if cfg!(debug_assertions) {
        println!("[notify] {body}");
    }
    let _ = app.notification().builder().title("电警喵启动器").body(body).show();
}

fn main_focused(app: &AppHandle) -> bool {
    app.get_webview_window("main").and_then(|w| w.is_focused().ok()).unwrap_or(false)
}

// ---------- 游戏事件 ----------

fn on_game_event(app: &AppHandle, event: Event) {
    let state = app.state::<AppState>();
    match event {
        Event::State(game_id, game) => {
            let _ = app.emit("game-state", (&game_id, &game));
            if game.state != "update" {
                return;
            }
            let settings = state.settings();
            let running = state.running.lock().unwrap().contains(&game_id);
            if settings.silent_update && !running {
                if let Ok(task) = state.games.start(&game_id, false) {
                    tauri::async_runtime::spawn(task);
                }
                return;
            }
            let key = format!("{game_id}@{}", game.latest_version.clone().unwrap_or_default());
            if settings.notify_update && state.notified.lock().unwrap().insert(key) {
                notify(app, format!("「{}」有新版本 {} 可以更新", state.game_name(&game_id), game.latest_version.unwrap_or_default()));
            }
        }
        Event::Finished { game_id, repaired, updated } => {
            if !state.settings().notify_download || main_focused(app) {
                return;
            }
            let name = state.game_name(&game_id);
            notify(app, match (repaired, updated) {
                (Some(_), _) => format!("「{name}」校验完成"),
                (None, true) => format!("「{name}」更新完成，可以开始游戏了"),
                (None, false) => format!("「{name}」安装完成，可以开始游戏了"),
            });
        }
    }
}

fn game_ended(app: &AppHandle, game_id: &str) {
    let state = app.state::<AppState>();
    if !state.running.lock().unwrap().remove(game_id) {
        return;
    }
    let _ = app.emit("game-running", (game_id, false));
    report_presence(app);
    if state.settings().restore_after_game {
        show_main(app);
    }
    if let Some(api) = state.save_api.lock().unwrap().as_ref() {
        api.revoke(game_id);
    }
    if !state.settings().cloud_save || save_secret(&state).is_none() {
        return;
    }
    match state.games.save_target(game_id) {
        // 声明 upload: exit 的游戏：退出后上传。
        Some((spec, _, _)) if spec.upload_on_exit() => {
            queue_save(app, game_id, String::new(), "exit", true);
        }
        // 其他游戏只上传游戏请求过的存档：还在等待合并的，退出后立即上传（冷却中则冷却结束后）。
        Some(_) => {
            if let Some(job) = state.save_jobs.lock().unwrap().get_mut(game_id) {
                if job.pending.is_some() {
                    job.due = cloud_save::now_ms().max(job.not_before);
                }
            }
        }
        None => {}
    }
}

// ---------- 云存档 ----------

/// 游戏的存档范围；游戏没有声明存档位置时为 None。
fn save_scope(state: &AppState, game_id: &str) -> Result<Option<cloud_save::Scope>, String> {
    let Some((spec, dir, files)) = state.games.save_target(game_id) else { return Ok(None) };
    cloud_save::Scope::new(spec, &dir, &files).map(Some)
}

fn save_secret(state: &AppState) -> Option<String> {
    Some(state.secret.lock().unwrap().clone()).filter(|s| !s.is_empty())
}

/// 标记游戏正在同步存档，离开作用域时取消。
struct Syncing<'a>(&'a AppState, String);

impl<'a> Syncing<'a> {
    /// 等待同一个游戏之前的同步结束（最多 60 秒）再开始。
    async fn begin(state: &'a AppState, game_id: &str) -> Syncing<'a> {
        for _ in 0..300 {
            if state.syncing.lock().unwrap().insert(game_id.to_string()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        Syncing(state, game_id.to_string())
    }
}

impl Drop for Syncing<'_> {
    fn drop(&mut self) {
        self.0.syncing.lock().unwrap().remove(&self.1);
    }
}

async fn blocking<T: Send + 'static>(task: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task).await.map_err(|e| e.to_string())?
}

/// 上传本地存档（与上次同步时没有变化、或本地没有存档时不上传）。label：存档点名称，trigger：game | exit | manual。
/// 返回 { status, local, cloud }，status = uploaded | unchanged | conflict | throttled | error | unsupported：
/// conflict 为云端已被其他设备更新；throttled 为超出上传频率（附 message、nextAllowedAt、retryAfterMs）；
/// error 为本地存档无法打包（如超过大小上限，retry: false）。网络等可以重试的失败返回 Err。
async fn upload_saves(state: &AppState, game_id: &str, label: &str, trigger: &str) -> Result<Value, String> {
    let Some(scope) = save_scope(state, game_id)? else { return Ok(json!({ "status": "unsupported" })) };
    let secret = save_secret(state).ok_or("登录后才能使用云存档。")?;
    let _guard = Syncing::begin(state, game_id).await;
    let base = state.save_records.base(game_id);
    let (archive, snapshot) = match blocking(move || cloud_save::pack(&scope)).await {
        Ok(packed) => packed,
        Err(message) => return Ok(json!({ "status": "error", "message": message, "retry": false })),
    };
    if snapshot.is_empty() || snapshot.fingerprint == base {
        return Ok(json!({ "status": "unchanged", "local": snapshot.summary() }));
    }
    let api = cloud_save::Api { http: &state.http, server: &state.config.server.url, secret: &secret };
    let device = cloud_save::device_name();
    let info = cloud_save::UploadInfo { device: &device, label, trigger };
    match api.upload(game_id, &base, &info, archive).await {
        Ok(meta) => {
            state.save_records.set(game_id, meta.get("fingerprint").and_then(Value::as_str).unwrap_or(&snapshot.fingerprint));
            Ok(json!({ "status": "uploaded", "local": snapshot.summary(), "cloud": meta }))
        }
        Err(cloud_save::UploadError::Conflict(current)) => Ok(json!({ "status": "conflict", "local": snapshot.summary(), "cloud": current })),
        Err(cloud_save::UploadError::Throttled { wait_ms, next, message }) => Ok(json!({
            "status": "throttled", "message": message, "nextAllowedAt": next, "retryAfterMs": wait_ms, "local": snapshot.summary(),
        })),
        Err(cloud_save::UploadError::Failed(message)) => Err(message),
    }
}

/// 上传任务的状态（游戏查询、请求上传时返回）：status = idle | scheduled | uploading。
fn save_job_status(job: &SaveJob, now: i64) -> Value {
    let status = if job.uploading {
        "uploading"
    } else if job.pending.is_some() {
        "scheduled"
    } else {
        "idle"
    };
    json!({
        "status": status,
        "uploadAt": job.pending.as_ref().map(|_| cloud_save::beijing_iso(job.due.max(now))),
        "nextAllowedAt": (job.not_before > now).then(|| cloud_save::beijing_iso(job.not_before)),
        "last": job.last,
    })
}

/// 安排上传（游戏请求、游戏退出）：立即或在合并等待后上传，冷却中则冷却结束后上传最新的存档。
fn queue_save(app: &AppHandle, game_id: &str, label: String, trigger: &'static str, immediate: bool) -> Value {
    let state = app.state::<AppState>();
    let now = cloud_save::now_ms();
    let mut jobs = state.save_jobs.lock().unwrap();
    let job = jobs.entry(game_id.to_string()).or_default();
    job.pending = Some((label, trigger));
    job.failures = 0;
    job.due = (now + if immediate { 0 } else { SAVE_DEBOUNCE_MS }).max(job.not_before);
    if !job.worker {
        job.worker = true;
        let handle = app.clone();
        let id = game_id.to_string();
        tauri::async_runtime::spawn(async move { save_worker(handle, id).await });
    }
    save_job_status(job, now)
}

/// 执行一个游戏的上传任务，直到没有等待上传的存档。
async fn save_worker(app: AppHandle, game_id: String) {
    let state = app.state::<AppState>();
    loop {
        let next = {
            let mut jobs = state.save_jobs.lock().unwrap();
            let Some(job) = jobs.get_mut(&game_id) else { return };
            let wait = job.due - cloud_save::now_ms();
            if job.pending.is_none() {
                job.worker = false;
                return;
            }
            if wait > 0 {
                Err(wait)
            } else {
                job.uploading = true;
                Ok(job.pending.take().unwrap_or_default())
            }
        };
        let (label, trigger) = match next {
            Ok(work) => work,
            // 分段等待：期间可能有新的请求，游戏退出时也会提前。
            Err(wait) => {
                tokio::time::sleep(Duration::from_millis(wait.clamp(1, 1_000) as u64)).await;
                continue;
            }
        };
        let result = if state.settings().cloud_save {
            upload_saves(&state, &game_id, &label, trigger).await
        } else {
            Ok(json!({ "status": "disabled" }))
        };
        let now = cloud_save::now_ms();
        let mut payload = result.unwrap_or_else(|message| json!({ "status": "error", "message": message }));
        let gave_up;
        {
            let mut jobs = state.save_jobs.lock().unwrap();
            let job = jobs.entry(game_id.clone()).or_default();
            job.uploading = false;
            match payload["status"].as_str() {
                Some("uploaded") => {
                    job.not_before = now + SAVE_MIN_INTERVAL_MS;
                    job.failures = 0;
                }
                Some("throttled") => {
                    job.not_before = now + payload["retryAfterMs"].as_i64().unwrap_or(SAVE_MIN_INTERVAL_MS);
                    // 冷却期间没有新的请求时，冷却结束后再传这一份。
                    if job.pending.is_none() {
                        job.pending = Some((label.clone(), trigger));
                    }
                    job.due = job.due.max(job.not_before);
                }
                Some("error") if payload["retry"] != false => {
                    job.failures += 1;
                    if job.failures < SAVE_RETRIES && job.pending.is_none() {
                        job.pending = Some((label.clone(), trigger));
                        job.due = now + SAVE_RETRY_MS;
                    }
                }
                _ => {}
            }
            gave_up = payload["status"] == "error" && job.pending.is_none();
            payload["label"] = json!(label);
            payload["trigger"] = json!(trigger);
            payload["at"] = json!(cloud_save::beijing_iso(now));
            // 给游戏看的上次结果只保留要点。
            job.last = json!({
                "status": payload["status"], "at": payload["at"], "label": payload["label"], "trigger": payload["trigger"],
                "message": payload.get("message"), "nextAllowedAt": payload.get("nextAllowedAt"),
            });
        }
        if matches!(payload["status"].as_str(), Some("unsupported" | "disabled")) {
            continue;
        }
        let _ = app.emit("cloud-save", (&game_id, &payload));
        // 启动器在后台时，冲突与最终失败以系统通知提醒（超出频率会自动顺延，不提醒）。
        let name = state.game_name(&game_id);
        let alert = match payload["status"].as_str() {
            Some("conflict") => Some(format!("「{name}」的云端存档已被其他电脑更新，本次存档没有上传。下次开始游戏时可以选择使用哪一份。")),
            Some("error") if gave_up => Some(format!("「{name}」的存档没有备份到云端：{}", payload["message"].as_str().unwrap_or_default())),
            _ => None,
        };
        if let Some(alert) = alert {
            if !main_focused(&app) {
                notify(&app, alert);
            }
        }
    }
}

/// 游戏通过存档接口发来的请求。
async fn game_save_call(app: &AppHandle, game_id: &str, call: save_api::Call) -> (u16, Value) {
    let state = app.state::<AppState>();
    let limits = json!({
        "minIntervalSeconds": SAVE_MIN_INTERVAL_MS / 1000,
        "maxBytes": cloud_save::MAX_ARCHIVE_BYTES,
        "maxFiles": cloud_save::MAX_FILES,
    });
    let unavailable = if !state.settings().cloud_save {
        Some(("disabled", "玩家关闭了云存档，存档只保存在本地。"))
    } else if save_secret(&state).is_none() {
        Some(("signed-out", "玩家没有登录，存档只保存在本地。"))
    } else {
        None
    };
    let (code, mut body) = match (call, unavailable) {
        (_, Some((status, message))) => (200, json!({ "status": status, "message": message })),
        (save_api::Call::Status, None) => {
            let now = cloud_save::now_ms();
            let jobs = state.save_jobs.lock().unwrap();
            (200, jobs.get(game_id).map(|job| save_job_status(job, now)).unwrap_or_else(|| json!({ "status": "idle", "last": null })))
        }
        (save_api::Call::Save { label }, None) => (202, queue_save(app, game_id, label, "game", false)),
    };
    body["limits"] = limits;
    (code, body)
}

/// 启动前比对本地存档与云端备份。返回 { status, local, cloud }：
/// status = disabled | unsupported | signed-out | offline | error | synced | local-only | local-newer | conflict。
/// conflict（包括本地没有存档而云端有）时由玩家在界面上按时间选择，然后调用 cloud_save_resolve。
#[tauri::command]
async fn cloud_save_check(state: State<'_, AppState>, game_id: String) -> CmdResult<Value> {
    if !state.settings().cloud_save {
        return Ok(json!({ "status": "disabled" }));
    }
    let scope = match save_scope(&state, &game_id) {
        Ok(Some(scope)) => scope,
        Ok(None) => return Ok(json!({ "status": "unsupported" })),
        Err(message) => return Ok(json!({ "status": "error", "message": message })),
    };
    let Some(secret) = save_secret(&state) else { return Ok(json!({ "status": "signed-out" })) };
    let _guard = Syncing::begin(&state, &game_id).await;
    let local = match blocking(move || cloud_save::scan(&scope)).await {
        Ok(local) => local,
        Err(message) => return Ok(json!({ "status": "error", "message": message })),
    };
    let api = cloud_save::Api { http: &state.http, server: &state.config.server.url, secret: &secret };
    let cloud = match api.current(&game_id).await {
        Ok(cloud) => cloud,
        Err(message) => return Ok(json!({ "status": "offline", "message": message, "local": local.summary() })),
    };
    let cloud_base = cloud.get("fingerprint").and_then(Value::as_str).unwrap_or(cloud_save::NONE).to_string();
    let status = if local.base() == cloud_base {
        state.save_records.set(&game_id, &cloud_base);
        "synced"
    } else if cloud.is_null() {
        state.save_records.set(&game_id, cloud_save::NONE);
        "local-only"
    } else if !local.is_empty() && cloud_base == state.save_records.base(&game_id) {
        // 云端仍是上次同步的那份，只是本地有了新进度（还没上传）：不需要选择。
        "local-newer"
    } else {
        "conflict"
    };
    Ok(json!({ "status": status, "local": local.summary(), "cloud": cloud }))
}

/// 玩家的选择：choice = local（保留本地，退出游戏后覆盖云端）或 cloud（下载云端存档替换本地，本地先备份）。
/// cloud_fingerprint 为选择窗口里显示的云端存档，云端在此期间又变了时拒绝，让玩家重新选择。
#[tauri::command]
async fn cloud_save_resolve(state: State<'_, AppState>, game_id: String, choice: String, cloud_fingerprint: String) -> CmdResult<Value> {
    if choice == "local" {
        state.save_records.set(&game_id, &cloud_fingerprint);
        return Ok(json!({ "backup": null }));
    }
    if choice != "cloud" {
        return Err("无效的选择。".into());
    }
    let scope = save_scope(&state, &game_id)?.ok_or("这个游戏没有开启云存档。")?;
    let secret = save_secret(&state).ok_or("登录后才能使用云存档。")?;
    let _guard = Syncing::begin(&state, &game_id).await;
    let api = cloud_save::Api { http: &state.http, server: &state.config.server.url, secret: &secret };
    let archive = api.download(&game_id).await?;
    let files = cloud_save::unpack(&archive)?;
    let downloaded = cloud_save::fingerprint(files.iter().map(|(f, _)| (f.path.as_str(), f.sha256.as_str())));
    if downloaded != cloud_fingerprint {
        return Err("云端存档刚刚又被更新了，请重新开始游戏再选择。".into());
    }
    let backups = state.data_dir.join("save-backups").join(&game_id);
    let backup = blocking(move || cloud_save::apply(&scope, &archive, &backups)).await?;
    state.save_records.set(&game_id, &downloaded);
    Ok(json!({ "backup": backup.map(|p| p.to_string_lossy().into_owned()) }))
}

/// 手动上传（设置 → 云存档 → 立即备份）。
#[tauri::command]
async fn cloud_save_upload(state: State<'_, AppState>, game_id: String) -> CmdResult<Value> {
    if state.running.lock().unwrap().contains(&game_id) {
        return Err("请先退出游戏再备份。".into());
    }
    let result = upload_saves(&state, &game_id, "", "manual").await?;
    if result["status"] == "uploaded" {
        let mut jobs = state.save_jobs.lock().unwrap();
        jobs.entry(game_id.clone()).or_default().not_before = cloud_save::now_ms() + SAVE_MIN_INTERVAL_MS;
    }
    Ok(result)
}

/// 设置页：已安装且接入了云存档的游戏，各自的本地存档与云端备份。
#[tauri::command]
async fn cloud_save_overview(state: State<'_, AppState>) -> CmdResult<Value> {
    let ids: Vec<String> = state.games_info.lock().unwrap().iter().map(|g| g.id.clone()).collect();
    let mut games = Vec::new();
    for id in ids {
        let scope = match save_scope(&state, &id) {
            Ok(Some(scope)) => scope,
            Ok(None) => continue,
            Err(message) => {
                games.push(json!({ "gameId": id, "error": message }));
                continue;
            }
        };
        let local = blocking(move || cloud_save::scan(&scope)).await;
        games.push(match local {
            Ok(local) => json!({ "gameId": id, "local": local.summary() }),
            Err(message) => json!({ "gameId": id, "error": message }),
        });
    }
    let mut cloud = None;
    if let (Some(secret), false) = (save_secret(&state), games.is_empty()) {
        let api = cloud_save::Api { http: &state.http, server: &state.config.server.url, secret: &secret };
        cloud = api.list().await.ok();
    }
    if let Some(list) = &cloud {
        for game in &mut games {
            game["cloud"] = list.get(game["gameId"].as_str().unwrap_or_default()).cloned().unwrap_or(Value::Null);
        }
    }
    Ok(json!({ "games": games, "online": cloud.is_some() }))
}

#[tauri::command]
async fn cloud_save_delete(state: State<'_, AppState>, game_id: String) -> CmdResult<()> {
    let secret = save_secret(&state).ok_or("登录后才能使用云存档。")?;
    let _guard = Syncing::begin(&state, &game_id).await;
    let api = cloud_save::Api { http: &state.http, server: &state.config.server.url, secret: &secret };
    api.delete(&game_id).await?;
    state.save_records.set(&game_id, cloud_save::NONE);
    Ok(())
}

#[tauri::command]
fn cloud_save_open_folder(app: AppHandle, state: State<'_, AppState>, game_id: String) -> CmdResult<()> {
    let scope = save_scope(&state, &game_id)?.ok_or("这个游戏没有开启云存档。")?;
    if !scope.root.is_dir() {
        return Err("还没有存档。".into());
    }
    app.opener().open_path(scope.root.to_string_lossy(), None::<&str>).map_err(|e| CmdError::from(e.to_string()))
}

/// 打开覆盖本地存档前的备份目录。
#[tauri::command]
fn cloud_save_open_backups(app: AppHandle, state: State<'_, AppState>) -> CmdResult<()> {
    let dir = state.data_dir.join("save-backups");
    std::fs::create_dir_all(&dir).map_err(|e| CmdError::from(e.to_string()))?;
    app.opener().open_path(dir.to_string_lossy(), None::<&str>).map_err(|e| CmdError::from(e.to_string()))
}

// ---------- 在线状态与玩家上线提醒 ----------

/// 同一个游戏两次「有玩家上线」提醒的最短间隔。
const ONLINE_NOTIFY_GAP: Duration = Duration::from_secs(600);

/// 向服务端上报正在运行的游戏（空列表表示下线），其他玩家据此看到在线人数。
fn report_presence(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<AppState>();
        if state.secret.lock().unwrap().is_empty() {
            return;
        }
        let games: Vec<String> = state.running.lock().unwrap().iter().cloned().collect();
        let _ = lobby_request(&state, "PUT", "/v1/me/presence", Some(json!({ "games": games })), None).await;
    });
}

/// 读取各游戏的在线人数交给界面；订阅了提醒的游戏有其他玩家新上线时发系统通知（自己正在玩的游戏不提醒）。
async fn poll_online(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Ok(Value::Array(list)) = lobby_request(&state, "GET", "/v1/game-status", None, None).await else { return };
    let _ = app.emit("game-status", json!({ "games": &list }));
    let subscribed = state.settings().notify_online;
    let running = state.running.lock().unwrap().clone();
    let mut alerts = Vec::new();
    {
        let mut seen = state.online_seen.lock().unwrap();
        seen.retain(|game_id, _| subscribed.contains(game_id));
        for item in &list {
            let Some(game_id) = item.get("gameId").and_then(Value::as_str) else { continue };
            if !subscribed.iter().any(|id| id == game_id) {
                continue;
            }
            let last = item.get("lastOnlineAt").and_then(Value::as_str).unwrap_or("").to_string();
            let online = item.get("online").and_then(Value::as_u64).unwrap_or(0);
            match seen.get_mut(game_id) {
                // 第一次读到只记下当前状态，不提醒。
                None => {
                    seen.insert(game_id.to_string(), (last, None));
                }
                Some((known, notified_at)) => {
                    // 时间都是服务端生成的同格式 ISO 字符串，可以直接比较。
                    if last.is_empty() || last <= *known {
                        continue;
                    }
                    *known = last;
                    if running.contains(game_id) || notified_at.is_some_and(|t| t.elapsed() < ONLINE_NOTIFY_GAP) {
                        continue;
                    }
                    *notified_at = Some(std::time::Instant::now());
                    alerts.push((game_id.to_string(), online));
                }
            }
        }
    }
    for (game_id, online) in alerts {
        notify(app, format!("有玩家上线了「{}」，当前 {online} 人在线", state.game_name(&game_id)));
    }
}

/// 网页游戏的文件经自定义协议提供：djm-game://localhost/<gameId>/<相对路径>，
/// 只能读取该游戏安装目录内的文件。
fn game_url(game_id: &str, file: &str) -> url::Url {
    // Windows（WebView2）上自定义协议以 http://<scheme>.localhost 访问；其他平台仅用于开发测试。
    let base = if cfg!(windows) { format!("http://{GAME_SCHEME}.localhost/") } else { format!("{GAME_SCHEME}://localhost/") };
    let mut url = url::Url::parse(&base).unwrap();
    url.path_segments_mut().unwrap().push(game_id).extend(file.split('/'));
    url
}

fn serve_game_file(app: &AppHandle, path: &str) -> Response<Vec<u8>> {
    let not_found = || Response::builder().status(StatusCode::NOT_FOUND).body(Vec::new()).unwrap();
    let decoded: Vec<String> = path.trim_start_matches('/').split('/').map(percent_decode).collect();
    let Some((game_id, rest)) = decoded.split_first() else { return not_found() };
    let Some(dir) = app.state::<AppState>().games.installed_dir(game_id) else { return not_found() };
    let mut file = dir.clone();
    for part in rest {
        if part.is_empty() || part == "." || part == ".." || part.contains(['\\', '\0']) || part.starts_with(".launcher") {
            return not_found();
        }
        file.push(part);
    }
    if !installer::is_inside(&dir, &file) {
        return not_found();
    }
    let Ok(bytes) = std::fs::read(&file) else { return not_found() };
    let mime = match file.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "webp" => "image/webp",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    };
    Response::builder().header(header::CONTENT_TYPE, mime).header("X-Content-Type-Options", "nosniff").body(bytes).unwrap()
}

fn percent_decode(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(value) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(value);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---------- 命令 ----------

#[tauri::command]
fn get_state(app: AppHandle, state: State<'_, AppState>) -> Value {
    let running: Vec<String> = state.running.lock().unwrap().iter().cloned().collect();
    json!({
        "catalog": *state.catalog.lock().unwrap(),
        "appConfig": { "launcherId": state.config.launcher_id, "channel": state.config.channel },
        "version": app.package_info().version.to_string(),
        "platform": std::env::consts::OS,
        "settings": state.settings(),
        "games": state.games.snapshot(),
        "running": running,
        "server": state.config.server.url,
        "signedIn": !state.secret.lock().unwrap().is_empty(),
        "firstRun": state.first_run,
        "pendingLink": state.pending_link.lock().unwrap().take(),
    })
}

#[tauri::command]
fn update_settings(app: AppHandle, state: State<'_, AppState>, patch: Value) -> CmdResult<Settings> {
    let next = state.settings().patched(&patch);
    next.save(&state.data_dir)?;
    // 开机自启只对安装后的正式程序生效，开发运行时不写入系统登录项。
    if patch.get("autoStart").is_some() && !cfg!(debug_assertions) {
        let launcher = app.autolaunch();
        let _ = if next.auto_start { launcher.enable() } else { launcher.disable() };
    }
    *state.settings.lock().unwrap() = next.clone();
    Ok(next)
}

#[tauri::command]
async fn choose_install_root(app: AppHandle, state: State<'_, AppState>) -> CmdResult<Settings> {
    let current = state.settings().install_root;
    let picked = app.dialog().file().set_title("选择游戏安装目录").set_directory(&current).blocking_pick_folder();
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else { return Ok(state.settings()) };
    update_settings(app.clone(), state, json!({ "installRoot": path.to_string_lossy() }))
}

#[tauri::command]
fn open_data_folder(app: AppHandle, state: State<'_, AppState>) -> CmdResult<()> {
    app.opener().open_path(state.data_dir.to_string_lossy(), None::<&str>).map_err(|e| CmdError::from(e.to_string()))
}

#[tauri::command]
fn game_install(state: State<'_, AppState>, game_id: String) -> CmdResult<()> {
    let task = state.games.start(&game_id, false)?;
    tauri::async_runtime::spawn(task);
    Ok(())
}

#[tauri::command]
fn game_repair(state: State<'_, AppState>, game_id: String) -> CmdResult<()> {
    if state.running.lock().unwrap().contains(&game_id) {
        return Err("请先退出游戏。".into());
    }
    let task = state.games.start(&game_id, true)?;
    tauri::async_runtime::spawn(task);
    Ok(())
}

/// 使用已有的游戏文件夹：选择文件夹 → 登记为安装位置 → 校验并补齐缺少或损坏的文件。取消选择时返回 None。
#[tauri::command]
async fn game_locate(app: AppHandle, state: State<'_, AppState>, game_id: String) -> CmdResult<Option<String>> {
    if state.running.lock().unwrap().contains(&game_id) {
        return Err("请先退出游戏。".into());
    }
    let picked = app.dialog().file().set_title("选择已有的游戏文件夹").blocking_pick_folder();
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else { return Ok(None) };
    let dir = state.games.locate(&game_id, &path).await?;
    let task = state.games.start(&game_id, false)?;
    tauri::async_runtime::spawn(task);
    Ok(Some(dir.to_string_lossy().into_owned()))
}

#[tauri::command]
fn game_pause(state: State<'_, AppState>, game_id: String) {
    state.games.pause(&game_id);
}

#[tauri::command]
async fn game_uninstall(state: State<'_, AppState>, game_id: String) -> CmdResult<GameState> {
    if state.running.lock().unwrap().contains(&game_id) {
        return Err("请先退出游戏。".into());
    }
    Ok(state.games.uninstall(&game_id).await?)
}

#[tauri::command]
async fn game_check_updates(state: State<'_, AppState>) -> CmdResult<HashMap<String, GameState>> {
    state.games.check_updates().await;
    Ok(state.games.snapshot())
}

#[tauri::command]
fn game_open_folder(app: AppHandle, state: State<'_, AppState>, game_id: String) -> CmdResult<()> {
    let dir = state.games.snapshot().get(&game_id).and_then(|s| s.path.clone()).unwrap_or_else(|| state.settings().install_root);
    std::fs::create_dir_all(&dir).map_err(|e| CmdError::from(e.to_string()))?;
    app.opener().open_path(dir, None::<&str>).map_err(|e| CmdError::from(e.to_string()))
}

/// 交给游戏的账号与房间信息（见 docs/开发者接入文档.md「四、五」）：
/// DJM_TICKET 登录票据、DJM_PLAYER_ID 玩家 ID、DJM_NICKNAME 昵称、DJM_JOIN 要加入的房间、DJM_SERVER 启动器服务地址。
/// 未登录或服务不可用时只给 DJM_SERVER（和 DJM_JOIN），游戏应能以游客身份继续。
/// 云存档开启且游戏声明了存档位置时：DJM_CLOUD_SAVE=1、DJM_SAVE_DIR 为存档目录。
async fn launch_env(state: &AppState, game_id: &str, join: Option<&str>, web: bool) -> Vec<(&'static str, String)> {
    let mut env = vec![("DJM_SERVER", state.config.server.url.clone()), ("DJM_LAUNCHER", "1".to_string())];
    if let Some(room) = join {
        env.push(("DJM_JOIN", room.to_string()));
    }
    if state.settings().cloud_save {
        if let Ok(Some(scope)) = save_scope(state, game_id) {
            env.push(("DJM_CLOUD_SAVE", "1".to_string()));
            env.push(("DJM_SAVE_DIR", scope.root.to_string_lossy().into_owned()));
            // 存档接口：游戏写完存档后请求上传（网页游戏的存档在浏览器存储中，不提供）。
            if let (false, Some(api)) = (web, state.save_api.lock().unwrap().as_ref()) {
                env.push(("DJM_SAVE_API", api.url()));
                env.push(("DJM_SAVE_TOKEN", api.issue(game_id)));
            }
        }
    }
    if state.secret.lock().unwrap().is_empty() {
        return env;
    }
    let path = format!("/v1/games/{}/tickets", game_id);
    let request = lobby_request(state, "POST", &path, None, None);
    if let Ok(Ok(issued)) = tokio::time::timeout(Duration::from_secs(5), request).await {
        for (key, field) in [("DJM_TICKET", "ticket"), ("DJM_PLAYER_ID", "playerId"), ("DJM_NICKNAME", "nickname")] {
            if let Some(value) = issued.get(field).and_then(Value::as_str) {
                env.push((key, value.to_string()));
            }
        }
    }
    env
}

/// 启动游戏，join 为要加入的房间号。网页游戏在独立、无任何权限的窗口中运行，账号信息以网址参数传入。
#[tauri::command]
async fn game_launch(app: AppHandle, state: State<'_, AppState>, game_id: String, join: Option<String>) -> CmdResult<()> {
    if join.as_deref().is_some_and(|room| !valid_room(room)) {
        return Err("房间号无效。".into());
    }
    if state.running.lock().unwrap().contains(&game_id) {
        return Err("游戏正在运行。".into());
    }
    let target = state.games.launch_target(&game_id)?;
    if state.syncing.lock().unwrap().contains(&game_id) {
        return Err("正在同步存档，请稍候。".into());
    }
    let env = launch_env(&state, &game_id, join.as_deref(), target.web).await;
    if state.running.lock().unwrap().contains(&game_id) {
        return Err("游戏正在运行。".into());
    }
    if target.web {
        let label = format!("game-{}", game_id.replace(|c: char| !c.is_ascii_alphanumeric(), "-"));
        let file = target.exe.strip_prefix(&target.dir).map_err(|_| "游戏程序路径无效。")?.to_string_lossy().replace('\\', "/");
        let mut url = game_url(&game_id, &file);
        url.query_pairs_mut().extend_pairs(env.iter().map(|(k, v)| (k.to_ascii_lowercase(), v)));
        let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::CustomProtocol(url))
            .title(state.game_name(&game_id))
            .inner_size(1280.0, 720.0)
            .center()
            .build()
            .map_err(|e| CmdError::from(format!("无法启动游戏：{e}")))?;
        let handle = app.clone();
        let id = game_id.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::Destroyed = event {
                game_ended(&handle, &id);
            }
        });
        state.running.lock().unwrap().insert(game_id.clone());
        report_presence(&app);
    } else {
        let mut child = std::process::Command::new(&target.exe)
            .args(&target.args)
            .envs(env)
            .current_dir(&target.dir)
            .spawn()
            .map_err(|e| CmdError::from(format!("无法启动游戏：{e}")))?;
        state.running.lock().unwrap().insert(game_id.clone());
        report_presence(&app);
        let handle = app.clone();
        let id = game_id.clone();
        std::thread::spawn(move || {
            let _ = child.wait();
            game_ended(&handle, &id);
        });
    }
    let _ = app.emit("game-running", (&game_id, true));
    if state.settings().restore_after_game {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.hide();
        }
    }
    Ok(())
}

/// 组队大厅代理：附加登录口令，界面只能访问 /v1/ 下的接口。
async fn lobby_request(state: &AppState, method: &str, path: &str, body: Option<Value>, secret: Option<String>) -> CmdResult<Value> {
    let secret = secret.unwrap_or_else(|| state.secret.lock().unwrap().clone());
    request_json(&state.http, &state.config.server.url, method, path, body, secret).await
}

async fn request_json(http: &reqwest::Client, server: &str, method: &str, path: &str, body: Option<Value>, secret: String) -> CmdResult<Value> {
    let method = match method {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "DELETE" => reqwest::Method::DELETE,
        _ => return Err("无效的请求。".into()),
    };
    let valid = path.starts_with("/v1/") && path.chars().all(|c| c.is_ascii_alphanumeric() || "/._-%".contains(c)) && !path.contains("..");
    if !valid {
        return Err("无效的请求。".into());
    }
    let mut request = http
        .request(method, format!("{server}{path}"))
        .header("X-DJM-Launcher", env!("CARGO_PKG_VERSION"))
        .timeout(Duration::from_secs(8));
    if !secret.is_empty() {
        request = request.bearer_auth(secret);
    }
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send_smart().await.map_err(|_| CmdError { message: "无法连接启动器服务。".into(), status: Some(0) })?;
    let status = response.status();
    let data: Value = if status == reqwest::StatusCode::NO_CONTENT { Value::Null } else { response.json().await.unwrap_or(Value::Null) };
    if !status.is_success() {
        let message = data.get("message").and_then(Value::as_str).unwrap_or("请求失败。").to_string();
        return Err(CmdError { message, status: Some(status.as_u16()) });
    }
    if path == "/v1/me" && (!data["playerId"].is_string() || !data["nickname"].is_string()) {
        return Err(CmdError { message: "暂时无法获取账号资料。".into(), status: Some(502) });
    }
    Ok(data)
}

// 只读自检，沿用启动器的账号接口。只通过退出码报告状态，不写文件、不启动第二个窗口。
async fn check_account() -> i32 {
    let Ok(config) = AppConfig::load() else { return 10 };
    if config.server.url != "https://djm.pheobe.net:9443" { return 10; }
    let Ok(secret) = load_secret() else { return 11 };
    if secret.is_empty() { return 12; }
    let Ok(http) = net::client_builder().redirect(reqwest::redirect::Policy::none()).build() else { return 13 };
    match request_json(&http, &config.server.url, "GET", "/v1/me", None, secret).await {
        Ok(_) => 0,
        Err(error) => error.status.filter(|code| *code != 0).map(i32::from).unwrap_or(13),
    }
}

#[tauri::command]
async fn net_check(state: State<'_, AppState>) -> CmdResult<Value> {
    let secret = state.secret.lock().unwrap().clone();
    Ok(netcheck::run(&state.config.server.url, secret).await)
}

#[tauri::command]
async fn lobby(state: State<'_, AppState>, method: String, path: String, body: Option<Value>) -> CmdResult<Value> {
    lobby_request(&state, &method, &path, body, None).await
}

#[tauri::command]
async fn account_create(state: State<'_, AppState>) -> CmdResult<Value> {
    if !state.secret.lock().unwrap().is_empty() || !load_secret()?.is_empty() {
        return Err("本机已有登录口令，请先检查已有账号。".into());
    }
    let mut created = lobby_request(&state, "POST", "/v1/accounts", None, Some(String::new())).await?;
    let secret = created.get("loginSecret").and_then(Value::as_str).ok_or("服务返回的账号信息无效。")?.to_string();
    let saved = store_secret(&state, &secret);
    if let Some(fields) = created.as_object_mut() {
        fields.remove("loginSecret");
        fields.insert("saved".into(), json!(saved));
    }
    Ok(created)
}

#[tauri::command]
async fn account_login(state: State<'_, AppState>, secret: String) -> CmdResult<Value> {
    let secret = secret.trim().to_string();
    let mut me = lobby_request(&state, "GET", "/v1/me", None, Some(secret.clone())).await?;
    me["saved"] = json!(store_secret(&state, &secret));
    Ok(me)
}

#[tauri::command]
async fn account_me(state: State<'_, AppState>) -> CmdResult<Value> {
    {
        let mut secret = state.secret.lock().unwrap();
        if secret.is_empty() {
            *secret = load_secret()?;
            if secret.is_empty() {
                return Ok(Value::Null);
            }
        }
    }
    // 资料查询是只读操作。即使收到 401 也保留口令，由玩家决定是否退出。
    lobby_request(&state, "GET", "/v1/me", None, None).await
}

#[tauri::command]
fn account_secret(state: State<'_, AppState>) -> String {
    state.secret.lock().unwrap().clone()
}

#[tauri::command]
fn account_logout(state: State<'_, AppState>) -> CmdResult<()> {
    match keyring_entry().and_then(|entry| entry.delete_credential()) {
        Ok(()) | Err(keyring::Error::NoEntry) => {
            state.secret.lock().unwrap().clear();
            Ok(())
        }
        Err(_) => Err("无法从 Windows 移除登录口令，尚未退出。".into()),
    }
}

#[tauri::command]
fn window_minimize(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.minimize();
    }
}

#[tauri::command]
fn window_close(app: AppHandle) {
    close_main(&app);
}

// ---------- 启动器自更新 ----------

/// 检查启动器更新：有新版本时返回 { version, currentVersion, notes, date, portable }，否则返回 null。
#[tauri::command]
async fn launcher_check_update(app: AppHandle, state: State<'_, AppState>) -> CmdResult<Option<Value>> {
    Ok(state.launcher_update.check(&app, &state.config.server.url).await?)
}

/// 下载并安装启动器更新。游戏下载中或运行中时拒绝，避免中断。成功时启动器会退出并由安装程序重新启动。
#[tauri::command]
async fn launcher_install_update(app: AppHandle, state: State<'_, AppState>) -> CmdResult<()> {
    if !state.running.lock().unwrap().is_empty() {
        return Err("请先退出游戏再更新启动器。".into());
    }
    if state.games.snapshot().values().any(|game| matches!(game.state, "downloading" | "verifying")) {
        return Err("请等待游戏下载完成后再更新启动器。".into());
    }
    let handle = app.clone();
    let before_exit = move || handle.state::<AppState>().quitting.store(true, Ordering::SeqCst);
    Ok(state.launcher_update.install(&app, before_exit).await?)
}

/// 开发调试：界面自动化脚本的输出（仅调试版本打印）。
#[tauri::command]
fn debug_log(message: String) {
    if cfg!(debug_assertions) {
        println!("[ui] {message}");
    }
}

// ---------- 启动 ----------

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let config = AppConfig::load()?;
    if let Some(host) = url::Url::parse(&config.server.url).ok().and_then(|u| u.host_str().map(String::from)) {
        net::init(&[&host]);
    }
    let data_dir = match std::env::var_os("DJM_DATA_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => app.path().app_data_dir()?,
    };
    std::fs::create_dir_all(&data_dir)?;
    let first_run = fresh_profile(&data_dir);
    let settings = Settings::load(&data_dir);
    let catalog = catalog::load(&data_dir);
    let games_info = settings::games_info(&catalog);

    let handle = app.handle().clone();
    let url = config.server.url.clone();
    let games = GameManager::new(installer::Options {
        games: game_specs(&games_info),
        registry_file: data_dir.join("installs.json"),
        server_url: Box::new(move || url.clone()),
        install_root: {
            let handle = handle.clone();
            Box::new(move || PathBuf::from(handle.state::<AppState>().settings().install_root))
        },
        speed_limit: {
            let handle = handle.clone();
            Box::new(move || handle.state::<AppState>().settings().speed_limit)
        },
        emit: {
            let handle = handle.clone();
            Box::new(move |event| on_game_event(&handle, event))
        },
    });

    let args: Vec<String> = std::env::args().collect();
    let save_records = cloud_save::SyncRecords::load(&data_dir);
    app.manage(AppState {
        config,
        catalog: Mutex::new(catalog),
        games_info: Mutex::new(games_info),
        data_dir,
        settings: Mutex::new(settings),
        games: games.clone(),
        secret: Mutex::new(load_secret().unwrap_or_default()),
        first_run,
        running: Mutex::new(HashSet::new()),
        pending_link: Mutex::new(parse_link(&args)),
        tray: Mutex::new(None),
        notified: Mutex::new(HashSet::new()),
        online_seen: Mutex::new(HashMap::new()),
        quitting: AtomicBool::new(false),
        http: net::client(),
        launcher_update: LauncherUpdate::default(),
        last_refresh: Mutex::new(None),
        save_records,
        syncing: Mutex::new(HashSet::new()),
        save_api: Mutex::new(None),
        save_jobs: Mutex::new(HashMap::new()),
    });

    // 游戏存档接口（本机）。
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        let caller = handle.clone();
        let handler: save_api::Handler = Arc::new(move |game_id, call| {
            let app = caller.clone();
            Box::pin(async move { game_save_call(&app, &game_id, call).await })
        });
        match save_api::SaveApi::start(handler) {
            Ok(api) => *handle.state::<AppState>().save_api.lock().unwrap() = Some(api),
            Err(error) => eprintln!("存档接口启动失败：{error}"),
        }
    });

    let main = app.get_webview_window("main").ok_or("main window")?;
    let handle = app.handle().clone();
    main.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            close_main(&handle);
        }
    });
    main.show()?;

    // 开发调试：DJM_SCRIPT=<脚本文件> 在界面加载后执行，用于自动化验证（仅调试版本）。
    if cfg!(debug_assertions) {
        if let Some(script) = std::env::var_os("DJM_SCRIPT").and_then(|path| std::fs::read_to_string(path).ok()) {
            let window = main.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(2500));
                let _ = window.eval(&script);
            });
        }
    }

    let handle = app.handle().clone();
    // 启动时检查一次，之后每 10 分钟检查一次：启动器常驻托盘，开发者新发布的游戏和版本也能及时出现。
    tauri::async_runtime::spawn(async move {
        loop {
            refresh_all(&handle, Duration::ZERO).await;
            tokio::time::sleep(Duration::from_secs(600)).await;
        }
    });
    // 每分钟：游戏运行中续报在线状态（服务端 150 秒未收到视为下线），并刷新在线人数与上线提醒。
    let handle = app.handle().clone();
    tauri::async_runtime::spawn(async move {
        loop {
            if !handle.state::<AppState>().running.lock().unwrap().is_empty() {
                report_presence(&handle);
            }
            poll_online(&handle).await;
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
    });
    Ok(())
}

/// 刷新游戏目录并检查各游戏的新版本；距上次刷新不足 min_interval 时跳过。
async fn refresh_all(app: &AppHandle, min_interval: Duration) {
    let state = app.state::<AppState>();
    {
        let mut last = state.last_refresh.lock().unwrap();
        if last.is_some_and(|t| t.elapsed() < min_interval) {
            return;
        }
        *last = Some(std::time::Instant::now());
    }
    refresh_catalog(app).await;
    state.games.check_updates().await;
}

fn game_specs(games: &[GameInfo]) -> Vec<GameSpec> {
    games.iter().map(|g| GameSpec { id: g.id.clone(), released: g.status == "released" }).collect()
}

/// 从服务端更新游戏目录（开发者发布的游戏、公告与图片）；有变化时通知界面。离线时继续使用缓存。
async fn refresh_catalog(app: &AppHandle) {
    let state = app.state::<AppState>();
    let current = state.catalog.lock().unwrap().clone();
    match catalog::refresh(&state.http, &state.config.server.url, &state.data_dir, &current).await {
        Ok(Some(next)) => {
            let info = settings::games_info(&next);
            state.games.set_games(game_specs(&info));
            *state.games_info.lock().unwrap() = info;
            *state.catalog.lock().unwrap() = next.clone();
            let _ = app.emit("catalog", next);
        }
        Ok(None) => {}
        Err(error) => eprintln!("无法更新游戏目录：{error}"),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--check-account")) {
        std::process::exit(tauri::async_runtime::block_on(check_account()));
    }
    // 命令行网络检测：把报告打印到标准输出（可重定向到文件），不打开窗口。
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--net-check")) {
        let code = tauri::async_runtime::block_on(async {
            let Ok(config) = AppConfig::load() else { return 10 };
            let secret = load_secret().unwrap_or_default();
            if let Some(host) = url::Url::parse(&config.server.url).ok().and_then(|u| u.host_str().map(String::from)) {
                net::init(&[&host]);
            }
            let result = netcheck::run(&config.server.url, secret).await;
            println!("{}", result["report"].as_str().unwrap_or_default());
            if result["connected"] == true { 0 } else { 1 }
        });
        std::process::exit(code);
    }
    tauri::Builder::default()
        // 单实例：第二个实例把参数交给已运行的实例后退出。
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            show_main(app);
            if let Some(link) = parse_link(&argv) {
                let _ = app.emit("deeplink", link);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol(catalog::ASSET_SCHEME, |ctx, request| {
            catalog::serve(&ctx.app_handle().state::<AppState>().data_dir, request.uri().path())
        })
        .register_asynchronous_uri_scheme_protocol(GAME_SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let path = request.uri().path().to_string();
            std::thread::spawn(move || {
                let response = serve_game_file(&app, &path);
                if cfg!(debug_assertions) {
                    println!("[game-protocol] {path} {}", response.status().as_u16());
                }
                responder.respond(response)
            });
        })
        .setup(setup)
        .invoke_handler(tauri::generate_handler![
            get_state,
            update_settings,
            choose_install_root,
            open_data_folder,
            game_install,
            game_repair,
            game_pause,
            game_uninstall,
            game_locate,
            game_check_updates,
            game_open_folder,
            game_launch,
            lobby,
            account_create,
            account_login,
            account_me,
            account_secret,
            account_logout,
            window_minimize,
            window_close,
            launcher_check_update,
            launcher_install_update,
            cloud_save_check,
            cloud_save_resolve,
            cloud_save_upload,
            cloud_save_overview,
            cloud_save_delete,
            cloud_save_open_folder,
            cloud_save_open_backups,
            debug_log,
            net_check,
        ])
        .build(tauri::generate_context!())
        .expect("电警喵启动器无法启动")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                // 主窗口隐藏到托盘时，关闭游戏窗口不应让启动器退出。
                let state = app.state::<AppState>();
                if code.is_none() && !state.quitting.load(Ordering::SeqCst) {
                    api.prevent_exit();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_empty_profiles_are_new() {
        let dir = tempfile::tempdir().unwrap();
        assert!(fresh_profile(dir.path()));
        assert!(!fresh_profile(&dir.path().join("missing")));
        std::fs::create_dir(dir.path().join("catalog")).unwrap();
        assert!(!fresh_profile(dir.path()));
    }

    #[test]
    fn links_and_urls() {
        assert_eq!(parse_link(&["app".into(), "--game=demo".into()]), Some(json!({ "gameId": "demo" })));
        assert_eq!(parse_link(&["dianjingmiao://game/demo/".into()]), Some(json!({ "gameId": "demo" })));
        assert_eq!(parse_link(&["dianjingmiao://lobby".into()]), Some(json!({ "view": "lobby" })));
        assert_eq!(parse_link(&["dianjingmiao://join/demo/AB12/".into()]), Some(json!({ "gameId": "demo", "join": "AB12" })));
        assert_eq!(parse_link(&["dianjingmiao://join/demo/a b".into()]), None);
        assert_eq!(parse_link(&["--other".into()]), None);
        let url = game_url("test.game", "data/world.pak");
        assert!(url.as_str().ends_with("/test.game/data/world.pak"));
        assert_eq!(percent_decode("a%20b%E6%B7%B1"), "a b深");
    }
}
