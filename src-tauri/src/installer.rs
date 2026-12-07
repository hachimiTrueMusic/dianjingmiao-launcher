//! 游戏安装管理：下载（断点续传、限速、逐文件 SHA-256 校验）、增量更新、校验修复、卸载。
//! 不依赖 Tauri，便于测试。

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const META_DIR: &str = ".launcher";

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub done: u64,
    pub total: u64,
    pub speed: u64,
    pub phase: &'static str,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameState {
    /// none | downloading | verifying | paused | installed | update
    pub state: &'static str,
    pub installed_version: Option<String>,
    pub latest_version: Option<String>,
    pub path: Option<String>,
    pub progress: Option<Progress>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ManifestFile {
    pub path: String,
    pub size: u64,
    pub sha256: String,
    #[serde(default, skip_serializing)]
    pub url: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Manifest {
    pub version: String,
    pub exe: String,
    /// 启动参数（例如关闭游戏自带的更新：--no-update）。
    #[serde(default)]
    pub args: Vec<String>,
    pub files: Vec<ManifestFile>,
    /// 云存档位置（可选），安装时原样写入 .launcher/saves.json（读取时再校验），见 cloud_save.rs。
    #[serde(default)]
    pub saves: Option<serde_json::Value>,
}

pub struct Installed {
    pub version: String,
    pub exe: String,
    pub args: Vec<String>,
    pub files: Vec<ManifestFile>,
}

/// 同时下载的文件数。
const PARALLEL: usize = 16;

/// 限速（字节/秒，0 不限）：所有并行下载共用一个时间表，每收到一段数据就预约它占用的发送时间。
#[derive(Default)]
struct Limiter {
    next: Mutex<Option<Instant>>,
}

impl Limiter {
    /// 返回这段数据按限速应当收完的时刻；不限速时返回现在。
    fn reserve(&self, bytes: u64, limit: u64) -> Instant {
        let now = Instant::now();
        let mut next = self.next.lock().unwrap();
        if limit == 0 {
            *next = None;
            return now;
        }
        let start = next.filter(|t| *t > now).unwrap_or(now);
        let due = start + Duration::from_secs_f64(bytes as f64 / limit as f64);
        *next = Some(due);
        due
    }
}

pub enum Event {
    State(String, GameState),
    /// repaired: 校验修复时重新下载的文件数；updated: 是否为更新。
    Finished { game_id: String, repaired: Option<usize>, updated: bool },
}

#[derive(Clone)]
pub struct GameSpec {
    pub id: String,
    pub released: bool,
}

pub struct LaunchTarget {
    pub dir: PathBuf,
    pub exe: PathBuf,
    pub args: Vec<String>,
    pub web: bool,
}

pub struct Options {
    pub games: Vec<GameSpec>,
    pub registry_file: PathBuf,
    pub server_url: Box<dyn Fn() -> String + Send + Sync>,
    pub install_root: Box<dyn Fn() -> PathBuf + Send + Sync>,
    /// 字节/秒，0 表示不限速。
    pub speed_limit: Box<dyn Fn() -> u64 + Send + Sync>,
    pub emit: Box<dyn Fn(Event) + Send + Sync>,
}

pub struct GameManager {
    opts: Options,
    games: Mutex<Vec<GameSpec>>,
    http: reqwest::Client,
    registry: Mutex<HashMap<String, PathBuf>>,
    states: Mutex<HashMap<String, GameState>>,
    tasks: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

enum Failure {
    Cancelled,
    Failed(String),
}

impl<E: std::fmt::Display> From<E> for Failure {
    fn from(error: E) -> Self {
        Failure::Failed(error.to_string())
    }
}

pub fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let parse = |v: &str| v.split('.').map(|p| p.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let (pa, pb) = (parse(a), parse(b));
    for i in 0..pa.len().max(pb.len()) {
        let ord = pa.get(i).unwrap_or(&0).cmp(pb.get(i).unwrap_or(&0));
        if ord.is_ne() {
            return ord;
        }
    }
    std::cmp::Ordering::Equal
}

pub fn parse_ini(text: &str) -> HashMap<String, HashMap<String, String>> {
    let mut result: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut section = String::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].to_string();
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            result.entry(section.clone()).or_default().insert(key.trim().into(), value.trim().into());
        }
    }
    result
}

/// child 是否严格位于 parent 之内（不允许 ..）。
pub fn is_inside(parent: &Path, child: &Path) -> bool {
    match child.strip_prefix(parent) {
        Ok(rel) => rel.components().next().is_some() && rel.components().all(|c| matches!(c, Component::Normal(_))),
        Err(_) => false,
    }
}

/// 清单中的相对路径必须是普通路径段，且不能写入启动器的记录目录。
fn safe_relative(path: &str) -> Option<PathBuf> {
    let rel = PathBuf::from(path);
    let ok = rel.components().next().is_some()
        && rel.components().all(|c| matches!(c, Component::Normal(_)))
        && rel.components().next() != Some(Component::Normal(META_DIR.as_ref()));
    ok.then_some(rel)
}

async fn remove_if_exists(path: &Path) -> Result<(), String> {
    match tokio::fs::remove_file(path).await {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("无法删除游戏文件：{e}")),
        _ => Ok(()),
    }
}

/// 自下而上删除空目录（不跟随符号链接）；目录本身也为空时一并删除，返回是否已删除。
fn prune_empty_dirs(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return false };
    let mut empty = true;
    for entry in entries.flatten() {
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if !(is_dir && prune_empty_dirs(&entry.path())) {
            empty = false;
        }
    }
    empty && std::fs::remove_dir(dir).is_ok()
}

fn folder_name(game_id: &str) -> String {
    game_id.chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect()
}

async fn file_size(path: &Path) -> Option<u64> {
    tokio::fs::metadata(path).await.ok().filter(|m| m.is_file()).map(|m| m.len())
}

async fn hash_into(path: &Path, hasher: &mut Sha256) -> std::io::Result<()> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let read = file.read(&mut buffer).await?;
        if read == 0 {
            return Ok(());
        }
        hasher.update(&buffer[..read]);
    }
}

async fn hash_file(path: &Path) -> Option<String> {
    let mut hasher = Sha256::new();
    hash_into(path, &mut hasher).await.ok()?;
    Some(hex::encode(hasher.finalize()))
}

impl GameManager {
    pub fn new(mut opts: Options) -> Arc<Self> {
        let initial = std::mem::take(&mut opts.games);
        let registry: HashMap<String, PathBuf> = std::fs::read_to_string(&opts.registry_file)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        let manager = Arc::new(GameManager {
            games: Mutex::new(Vec::new()),
            // 服务端支持 HTTP/2 时，并行下载复用同一条连接；自适应窗口让远距离连接也能跑满带宽。
            http: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(8))
                .http2_adaptive_window(true)
                .build()
                .expect("http client"),
            registry: Mutex::new(registry),
            states: Mutex::new(HashMap::new()),
            tasks: Mutex::new(HashMap::new()),
            opts,
        });
        manager.set_games(initial);
        manager
    }

    /// 更新游戏列表（服务端目录变化时）。新出现的游戏按安装记录初始化状态，已有状态保持不变。
    pub fn set_games(&self, games: Vec<GameSpec>) {
        for game in &games {
            if self.states.lock().unwrap().contains_key(&game.id) {
                continue;
            }
            let installed = self.read_installed(&game.id);
            let path = self.registry.lock().unwrap().get(&game.id).map(|p| p.to_string_lossy().into_owned());
            let state = GameState {
                state: if installed.is_some() { "installed" } else { "none" },
                installed_version: installed.map(|i| i.version),
                latest_version: None,
                path,
                ..Default::default()
            };
            self.states.lock().unwrap().insert(game.id.clone(), normalize(state));
        }
        *self.games.lock().unwrap() = games;
    }

    pub fn snapshot(&self) -> HashMap<String, GameState> {
        self.states.lock().unwrap().clone()
    }

    pub fn is_busy(&self, game_id: &str) -> bool {
        self.tasks.lock().unwrap().contains_key(game_id)
    }

    fn spec(&self, game_id: &str) -> Option<GameSpec> {
        self.games.lock().unwrap().iter().find(|g| g.id == game_id).cloned()
    }

    fn update_state(&self, game_id: &str, change: impl FnOnce(&mut GameState)) -> GameState {
        let next = {
            let mut states = self.states.lock().unwrap();
            let state = states.entry(game_id.to_string()).or_default();
            change(state);
            *state = normalize(state.clone());
            state.clone()
        };
        (self.opts.emit)(Event::State(game_id.to_string(), next.clone()));
        next
    }

    fn game_dir(&self, game_id: &str) -> PathBuf {
        self.registry.lock().unwrap().get(game_id).cloned().unwrap_or_else(|| (self.opts.install_root)().join(folder_name(game_id)))
    }

    fn save_registry(&self) -> Result<(), String> {
        let text = serde_json::to_string_pretty(&*self.registry.lock().unwrap()).map_err(|e| e.to_string())?;
        if let Some(parent) = self.opts.registry_file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&self.opts.registry_file, text).map_err(|e| e.to_string())
    }

    pub fn read_installed(&self, game_id: &str) -> Option<Installed> {
        let dir = self.registry.lock().unwrap().get(game_id).cloned()?;
        let ini = parse_ini(&std::fs::read_to_string(dir.join("config.ini")).ok()?);
        let general = ini.get("general")?;
        if general.get("game_id").map(String::as_str) != Some(game_id) {
            return None;
        }
        let files: Vec<ManifestFile> = serde_json::from_str(&std::fs::read_to_string(dir.join(META_DIR).join("files.json")).ok()?).ok()?;
        let args = general.get("game_args").and_then(|a| serde_json::from_str(a).ok()).unwrap_or_default();
        Some(Installed { version: general.get("game_version")?.clone(), exe: general.get("game_exe_name")?.clone(), args, files })
    }

    async fn fetch_manifest(&self, game_id: &str) -> Result<Manifest, String> {
        let url = format!("{}/v1/games/{}/package", (self.opts.server_url)(), game_id);
        let response = self.http.get(url).send().await.map_err(|_| "无法连接启动器服务。".to_string())?;
        let ok = response.status().is_success();
        let body: serde_json::Value = response.json().await.map_err(|_| "安装包信息格式错误。".to_string())?;
        if !ok {
            return Err(body.get("message").and_then(|m| m.as_str()).unwrap_or("无法获取安装包信息。").to_string());
        }
        let manifest: Manifest = serde_json::from_value(body).map_err(|_| "安装包信息格式错误。".to_string())?;
        if safe_relative(&manifest.exe).is_none() || manifest.files.iter().any(|f| safe_relative(&f.path).is_none()) {
            return Err("安装包清单包含无效路径。".into());
        }
        if manifest.args.len() > 32 || manifest.args.iter().any(|a| a.len() > 1024 || a.contains('\0')) {
            return Err("安装包清单包含无效的启动参数。".into());
        }
        Ok(manifest)
    }

    /// 获取各游戏的最新版本（已安装的据此提示更新）；离线时保留现有状态。
    pub async fn check_updates(&self) {
        let ids: Vec<String> = self.games.lock().unwrap().iter().filter(|g| g.released && !self.is_busy(&g.id)).map(|g| g.id.clone()).collect();
        for id in ids {
            if let Ok(manifest) = self.fetch_manifest(&id).await {
                self.update_state(&id, |s| s.latest_version = Some(manifest.version));
            }
        }
    }

    /// 安装 / 更新（full_verify = false）或校验修复（true）。返回需要在异步运行时中执行的任务。
    /// 已存在且哈希一致的文件会被跳过，因此更新只下载变化的部分。
    pub fn start(self: &Arc<Self>, game_id: &str, full_verify: bool) -> Result<impl Future<Output = Result<GameState, String>> + Send + 'static, String> {
        let spec = self.spec(game_id).ok_or("游戏不存在。")?;
        if !spec.released {
            return Err("该游戏尚未开放下载。".into());
        }
        if full_verify && self.read_installed(game_id).is_none() {
            return Err("游戏尚未安装。".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut tasks = self.tasks.lock().unwrap();
            if tasks.contains_key(game_id) {
                return Err("任务正在进行中。".into());
            }
            tasks.insert(game_id.to_string(), cancel.clone());
        }
        let this = self.clone();
        let id = game_id.to_string();
        Ok(async move {
            let result = this.run(&id, full_verify, &cancel).await;
            this.tasks.lock().unwrap().remove(&id);
            result
        })
    }

    pub fn pause(&self, game_id: &str) {
        if let Some(flag) = self.tasks.lock().unwrap().get(game_id) {
            flag.store(true, Ordering::SeqCst);
        }
    }

    async fn run(&self, game_id: &str, full_verify: bool, cancel: &AtomicBool) -> Result<GameState, String> {
        let previous = self.snapshot().get(game_id).cloned().unwrap_or_default();
        let busy = if full_verify { "verifying" } else { "downloading" };
        let mut progress = Progress { phase: "preparing", ..Default::default() };
        self.update_state(game_id, |s| {
            s.state = busy;
            s.progress = Some(progress.clone());
            s.error = None;
        });

        match self.install_inner(game_id, full_verify, cancel, &mut progress).await {
            Ok(state) => Ok(state),
            Err(Failure::Cancelled) => Ok(self.update_state(game_id, |s| {
                s.state = "paused";
                s.progress = Some(Progress { speed: 0, ..progress.clone() });
            })),
            Err(Failure::Failed(message)) => {
                self.update_state(game_id, |s| {
                    s.state = if previous.installed_version.is_some() { "installed" } else { "none" };
                    s.progress = None;
                    s.error = Some(message.clone());
                });
                Err(message)
            }
        }
    }

    async fn install_inner(&self, game_id: &str, full_verify: bool, cancel: &AtomicBool, progress: &mut Progress) -> Result<GameState, Failure> {
        let busy = if full_verify { "verifying" } else { "downloading" };
        let report = |p: &Progress| {
            let p = p.clone();
            self.update_state(game_id, move |s| {
                s.state = busy;
                s.progress = Some(p);
            });
        };
        let dir = self.game_dir(game_id);
        let root = dir.parent().map(Path::to_path_buf).unwrap_or_default();
        if !dir.is_absolute() || !is_inside(&root, &dir) {
            return Err(Failure::Failed("安装路径无效。".into()));
        }

        let manifest = self.fetch_manifest(game_id).await.map_err(Failure::Failed)?;
        let installed = self.read_installed(game_id);
        let known: HashMap<&str, &str> = installed.iter().flat_map(|i| i.files.iter()).map(|f| (f.path.as_str(), f.sha256.as_str())).collect();
        tokio::fs::create_dir_all(dir.join(META_DIR)).await.map_err(|e| Failure::Failed(format!("无法创建安装目录：{e}")))?;
        self.registry.lock().unwrap().insert(game_id.to_string(), dir.clone());
        self.save_registry().map_err(Failure::Failed)?;

        // 1. 找出需要下载的文件。
        *progress = Progress { total: manifest.files.iter().map(|f| f.size).sum(), phase: "checking", ..Default::default() };
        report(progress);
        let mut pending = vec![];
        for file in &manifest.files {
            if cancel.load(Ordering::SeqCst) {
                return Err(Failure::Cancelled);
            }
            let target = dir.join(safe_relative(&file.path).unwrap());
            let same_size = file_size(&target).await == Some(file.size);
            let ok = same_size
                && (if !full_verify && known.get(file.path.as_str()) == Some(&file.sha256.as_str()) {
                    true
                } else {
                    hash_file(&target).await.as_deref() == Some(file.sha256.as_str())
                });
            if ok {
                progress.done += file.size;
            } else {
                pending.push(file.clone());
            }
            report(progress);
        }

        // 2. 并行下载并逐文件校验。游戏多为小文件、服务器又远时，逐个下载的时间几乎全花在网络往返上，
        //    所以同时下载 PARALLEL 个文件；大文件先开始，限速对所有文件合计生效。
        progress.phase = "downloading";
        pending.sort_by(|a, b| b.size.cmp(&a.size));
        let started = Instant::now();
        let shared = Mutex::new((progress.clone(), 0u64, Instant::now() - Duration::from_secs(1)));
        let on_bytes = |delta: i64, resumed: bool| {
            let mut guard = shared.lock().unwrap();
            let (p, transferred, last_emit) = &mut *guard;
            p.done = p.done.saturating_add_signed(delta);
            if !resumed {
                *transferred = transferred.saturating_add_signed(delta);
            }
            if last_emit.elapsed() >= Duration::from_millis(200) {
                p.speed = (*transferred as f64 / started.elapsed().as_secs_f64().max(0.2)) as u64;
                *last_emit = Instant::now();
                report(p);
            }
        };
        let limiter = Limiter::default();
        let result = {
            let mut queue = pending.iter();
            let mut running = futures_util::stream::FuturesUnordered::new();
            loop {
                while running.len() < PARALLEL {
                    let Some(file) = queue.next() else { break };
                    running.push(self.download_with_retry(&dir, file, cancel, &on_bytes, &limiter));
                }
                match running.next().await {
                    None => break Ok(()),
                    Some(Err(error)) => break Err(error),
                    Some(Ok(())) => {}
                }
            }
        };
        *progress = shared.into_inner().unwrap().0;
        result?;

        // 3. 清理旧版本残留的文件，写入安装记录。
        progress.phase = "finishing";
        report(progress);
        let wanted: Vec<&str> = manifest.files.iter().map(|f| f.path.as_str()).collect();
        for old in installed.iter().flat_map(|i| i.files.iter()) {
            if !wanted.contains(&old.path.as_str()) {
                if let Some(rel) = safe_relative(&old.path) {
                    let _ = tokio::fs::remove_file(dir.join(rel)).await;
                }
            }
        }
        tokio::fs::write(dir.join(META_DIR).join("files.json"), serde_json::to_string(&manifest.files)?).await?;
        let saves_file = dir.join(META_DIR).join(crate::cloud_save::SPEC_FILE);
        match &manifest.saves {
            Some(saves) => tokio::fs::write(&saves_file, serde_json::to_string(saves)?).await?,
            None => remove_if_exists(&saves_file).await?,
        }
        let args = serde_json::to_string(&manifest.args)?;
        let ini = format!("[general]\ngame_id={}\ngame_version={}\ngame_exe_name={}\ngame_args={}\n", game_id, manifest.version, manifest.exe, args);
        tokio::fs::write(dir.join("config.ini"), ini).await?;

        let version = manifest.version.clone();
        let path = dir.to_string_lossy().into_owned();
        let state = self.update_state(game_id, |s| {
            s.state = "installed";
            s.installed_version = Some(version.clone());
            s.latest_version = Some(version);
            s.path = Some(path);
            s.progress = None;
            s.error = None;
        });
        (self.opts.emit)(Event::Finished {
            game_id: game_id.to_string(),
            repaired: full_verify.then_some(pending.len()),
            updated: installed.is_some() && !full_verify,
        });
        Ok(state)
    }

    /// 下载失败（连接中断、校验失败）时重试，最多 3 次；暂停立即返回。
    async fn download_with_retry(&self, dir: &Path, file: &ManifestFile, cancel: &AtomicBool, on_bytes: &(impl Fn(i64, bool) + Sync), limiter: &Limiter) -> Result<(), Failure> {
        let mut attempt = 1;
        loop {
            match self.download_file(dir, file, cancel, on_bytes, limiter).await {
                Err(Failure::Failed(_)) if attempt < 3 && !cancel.load(Ordering::SeqCst) => {
                    attempt += 1;
                    tokio::time::sleep(Duration::from_secs(attempt)).await;
                }
                other => return other,
            }
        }
    }

    async fn download_file(&self, dir: &Path, file: &ManifestFile, cancel: &AtomicBool, on_bytes: &(impl Fn(i64, bool) + Sync), limiter: &Limiter) -> Result<(), Failure> {
        let target = dir.join(safe_relative(&file.path).unwrap());
        let mut part = target.clone().into_os_string();
        part.push(".part");
        let part = PathBuf::from(part);
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let url = url::Url::parse(&(self.opts.server_url)())?.join(&file.url)?;

        loop {
            let mut offset = file_size(&part).await.unwrap_or(0);
            if offset > file.size {
                tokio::fs::remove_file(&part).await?;
                offset = 0;
            }
            let mut hasher = Sha256::new();
            if offset > 0 {
                hash_into(&part, &mut hasher).await?;
                on_bytes(offset as i64, true);
            }
            if offset < file.size {
                let mut request = self.http.get(url.clone());
                if offset > 0 {
                    request = request.header("Range", format!("bytes={offset}-"));
                }
                let response = request.send().await.map_err(|_| Failure::Failed("下载连接中断。".into()))?;
                if !response.status().is_success() {
                    return Err(Failure::Failed(format!("下载失败（{}）。", response.status().as_u16())));
                }
                if offset > 0 && response.status().as_u16() != 206 {
                    // 服务端不支持续传：从头开始。
                    on_bytes(-(offset as i64), true);
                    tokio::fs::remove_file(&part).await?;
                    continue;
                }
                let mut out = tokio::fs::OpenOptions::new().create(true).append(true).open(&part).await?;
                let mut stream = response.bytes_stream();
                while let Some(chunk) = stream.next().await {
                    if cancel.load(Ordering::SeqCst) {
                        out.flush().await?;
                        return Err(Failure::Cancelled);
                    }
                    let chunk = chunk.map_err(|_| Failure::Failed("下载连接中断。".into()))?;
                    hasher.update(&chunk);
                    out.write_all(&chunk).await?;
                    on_bytes(chunk.len() as i64, false);
                    let due = limiter.reserve(chunk.len() as u64, (self.opts.speed_limit)());
                    while Instant::now() < due {
                        if cancel.load(Ordering::SeqCst) {
                            out.flush().await?;
                            return Err(Failure::Cancelled);
                        }
                        tokio::time::sleep((due - Instant::now()).min(Duration::from_millis(100))).await;
                    }
                }
                out.flush().await?;
            }
            if hex::encode(hasher.finalize()) != file.sha256 {
                let _ = tokio::fs::remove_file(&part).await;
                return Err(Failure::Failed(format!("文件校验失败：{}", file.path)));
            }
            tokio::fs::rename(&part, &target).await?;
            return Ok(());
        }
    }

    pub async fn uninstall(&self, game_id: &str) -> Result<GameState, String> {
        if self.is_busy(game_id) {
            return Err("请先暂停当前任务。".into());
        }
        let dir = self.registry.lock().unwrap().get(game_id).cloned();
        if let Some(dir) = dir {
            // 只处理确实由启动器创建的目录（带有 .launcher 记录）。
            let marked = tokio::fs::metadata(dir.join(META_DIR)).await.map(|m| m.is_dir()).unwrap_or(false);
            let parent = dir.parent().map(Path::to_path_buf).unwrap_or_default();
            if marked && is_inside(&parent, &dir) {
                match self.read_installed(game_id) {
                    // 已安装：只删除清单中的文件和启动器记录，游戏自己生成的存档、设置、录像保留在原目录。
                    Some(installed) => {
                        for file in &installed.files {
                            if let Some(rel) = safe_relative(&file.path) {
                                remove_if_exists(&dir.join(&rel)).await?;
                                let mut part = dir.join(&rel).into_os_string();
                                part.push(".part");
                                remove_if_exists(Path::new(&part)).await?;
                            }
                        }
                        let _ = tokio::fs::remove_file(dir.join("config.ini")).await;
                        tokio::fs::remove_dir_all(dir.join(META_DIR)).await.map_err(|e| format!("无法删除游戏文件：{e}"))?;
                        let dir = dir.clone();
                        let _ = tokio::task::spawn_blocking(move || prune_empty_dirs(&dir)).await;
                    }
                    // 安装未完成：游戏从未运行过，整个目录都是下载内容。
                    None => tokio::fs::remove_dir_all(&dir).await.map_err(|e| format!("无法删除游戏文件：{e}"))?,
                }
            }
            self.registry.lock().unwrap().remove(game_id);
            self.save_registry()?;
        }
        Ok(self.update_state(game_id, |s| {
            *s = GameState { state: "none", latest_version: s.latest_version.take(), ..Default::default() };
        }))
    }

    pub fn launch_target(&self, game_id: &str) -> Result<LaunchTarget, String> {
        match self.snapshot().get(game_id).map(|s| s.state) {
            Some("installed") => {}
            Some("update") => return Err("请先更新游戏。".into()),
            _ => return Err("游戏尚未安装。".into()),
        }
        let installed = self.read_installed(game_id).ok_or("游戏文件不完整，请校验修复。")?;
        let dir = self.registry.lock().unwrap().get(game_id).cloned().ok_or("游戏尚未安装。")?;
        let exe = dir.join(safe_relative(&installed.exe).ok_or("游戏程序路径无效。")?);
        if !exe.is_file() {
            return Err("找不到游戏程序，请校验修复。".into());
        }
        let web = exe.extension().is_some_and(|ext| ext == "html");
        Ok(LaunchTarget { dir, exe, args: installed.args, web })
    }

    /// 已安装游戏的云存档范围：(存档声明, 安装目录, 发布文件)。没有声明时为 None。
    pub fn save_target(&self, game_id: &str) -> Option<(crate::cloud_save::SaveSpec, PathBuf, Vec<String>)> {
        let installed = self.read_installed(game_id)?;
        let dir = self.registry.lock().unwrap().get(game_id).cloned()?;
        let spec = crate::cloud_save::read_spec(&dir.join(META_DIR))?;
        Some((spec, dir, installed.files.into_iter().map(|f| f.path).collect()))
    }

    /// 已安装游戏的目录（供游戏窗口的自定义协议读取文件）。
    pub fn installed_dir(&self, game_id: &str) -> Option<PathBuf> {
        self.read_installed(game_id)?;
        self.registry.lock().unwrap().get(game_id).cloned()
    }
}

fn normalize(mut state: GameState) -> GameState {
    if let (Some(latest), Some(installed)) = (&state.latest_version, &state.installed_version) {
        let newer = compare_versions(latest, installed).is_gt();
        if state.state == "installed" && newer {
            state.state = "update";
        } else if state.state == "update" && !newer {
            state.state = "installed";
        }
    }
    state
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};

    struct Server {
        child: Child,
        url: String,
    }

    impl Drop for Server {
        fn drop(&mut self) {
            let _ = self.child.kill();
        }
    }

    /// 启动仓库中的 Node 服务端（随机端口，内存数据库），再用开发者发布工具发布测试游戏 test-game：
    /// 一个网页游戏（index.html）+ 24 MB 资源文件，版本 1.2.0，带启动参数。
    fn server(rate: u64, dir: &Path) -> Server {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        let data = dir.join("server-data");
        let mut child = Command::new("node")
            .arg(root.join("server/lobby-server.cjs"))
            .env("LAUNCHER_PORT", "0")
            .env("LAUNCHER_DB", ":memory:")
            .env("LAUNCHER_DATA", &data)
            .env("LAUNCHER_PACKAGE_RATE", rate.to_string())
            .stdout(Stdio::piped())
            .spawn()
            .expect("需要 Node 24 运行测试服务端");
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let port = loop {
            let line = lines.next().expect("服务端未启动").unwrap();
            if let Some(port) = line.strip_prefix("LISTENING ") {
                break port.trim().to_string();
            }
        };
        std::thread::spawn(move || for _ in lines {});
        let server = Server { child, url: format!("http://127.0.0.1:{port}") };

        let project = dir.join("project");
        let build = project.join("build");
        std::fs::create_dir_all(build.join("data")).unwrap();
        std::fs::write(build.join("index.html"), "<!doctype html><title>测试游戏</title><script src=game.js></script>").unwrap();
        std::fs::write(build.join("game.js"), "console.log('ok')").unwrap();
        let pak: Vec<u8> = (0..24u32 * 1024 * 1024).map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8).collect();
        std::fs::write(build.join("data/world.pak"), pak).unwrap();
        let config = serde_json::json!({
            "server": server.url, "game": "test-game", "build": "build", "exe": "index.html", "args": ["--no-update", "--lang=zh"]
        });
        std::fs::write(project.join("djm.json"), config.to_string()).unwrap();
        let admin = Command::new("node").arg(root.join("server/admin.cjs")).args(["add-developer", "测试"]).env("LAUNCHER_DATA", &data).output().unwrap();
        let token = String::from_utf8(admin.stdout).unwrap().lines().find_map(|l| l.strip_prefix("发布密钥：").map(str::to_string)).expect("发布密钥");
        let publish = Command::new("node")
            .arg(root.join("tools/djm-publish.cjs"))
            .args(["release", "1.2.0"])
            .current_dir(&project)
            .env("DJM_TOKEN", token)
            .stdout(Stdio::null())
            .status()
            .unwrap();
        assert!(publish.success(), "发布测试游戏失败");
        server
    }

    fn manager(url: String, dir: &Path, events: Arc<Mutex<Vec<GameState>>>) -> Arc<GameManager> {
        let root = dir.join("games");
        GameManager::new(Options {
            games: vec![GameSpec { id: "test-game".into(), released: true }, GameSpec { id: "test-soon".into(), released: false }],
            registry_file: dir.join("installs.json"),
            server_url: Box::new(move || url.clone()),
            install_root: Box::new(move || root.clone()),
            speed_limit: Box::new(|| 0),
            emit: Box::new(move |event| {
                if let Event::State(_, state) = event {
                    events.lock().unwrap().push(state);
                }
            }),
        })
    }

    #[test]
    fn helpers() {
        assert!(compare_versions("1.10.0", "1.9.9").is_gt());
        assert!(compare_versions("1.0", "1.0.0").is_eq());
        let ini = parse_ini("[general]\na = 1\n; note\nb=x=y");
        assert_eq!(ini["general"]["b"], "x=y");
        assert!(is_inside(Path::new("/a/b"), Path::new("/a/b/c")));
        assert!(!is_inside(Path::new("/a/b"), Path::new("/a/b")));
        assert!(!is_inside(Path::new("/a/b"), Path::new("/a/b/../c")));
        assert!(safe_relative("data/world.pak").is_some());
        assert!(safe_relative("../x").is_none());
        assert!(safe_relative("/etc/passwd").is_none());
        assert!(safe_relative(".launcher/files.json").is_none());
    }

    #[tokio::test]
    async fn install_launch_repair_uninstall() {
        let dir = tempfile::tempdir().unwrap();
        let server = server(0, dir.path());
        let games = manager(server.url.clone(), dir.path(), Default::default());
        assert_eq!(games.snapshot()["test-game"].state, "none");
        games.check_updates().await;
        assert_eq!(games.snapshot()["test-game"].latest_version.as_deref(), Some("1.2.0"));

        let state = games.start("test-game", false).unwrap().await.unwrap();
        assert_eq!(state.state, "installed");
        assert_eq!(state.installed_version.as_deref(), Some("1.2.0"));

        let target = games.launch_target("test-game").unwrap();
        assert!(target.web);
        assert_eq!(target.args, vec!["--no-update".to_string(), "--lang=zh".to_string()]);
        assert!(std::fs::read_to_string(target.dir.join("index.html")).unwrap().contains("测试游戏"));

        // 重新创建管理器：安装记录（含启动参数）可从磁盘恢复。
        let games = manager(server.url.clone(), dir.path(), Default::default());
        assert_eq!(games.snapshot()["test-game"].state, "installed");
        assert_eq!(games.launch_target("test-game").unwrap().args.len(), 2);

        // 损坏一个文件后校验修复。
        std::fs::write(target.dir.join("game.js"), "broken").unwrap();
        games.start("test-game", true).unwrap().await.unwrap();
        assert_ne!(std::fs::read_to_string(target.dir.join("game.js")).unwrap(), "broken");

        // 游戏运行中生成的文件（存档、录像）不在清单中：卸载后保留，其余内容删除。
        std::fs::write(target.dir.join("profile.txt"), "player").unwrap();
        std::fs::create_dir_all(target.dir.join("replays")).unwrap();
        std::fs::write(target.dir.join("replays/1.glr"), "replay").unwrap();
        games.uninstall("test-game").await.unwrap();
        assert_eq!(games.snapshot()["test-game"].state, "none");
        assert_eq!(games.snapshot()["test-game"].latest_version.as_deref(), Some("1.2.0"));
        let mut left: Vec<String> = walk(&target.dir);
        left.sort();
        assert_eq!(left, vec!["profile.txt".to_string(), "replays/1.glr".to_string()]);

        // 重新安装后存档仍在；没有存档时卸载会删除整个目录。
        games.start("test-game", false).unwrap().await.unwrap();
        assert_eq!(std::fs::read_to_string(target.dir.join("profile.txt")).unwrap(), "player");
        std::fs::remove_file(target.dir.join("profile.txt")).unwrap();
        std::fs::remove_dir_all(target.dir.join("replays")).unwrap();
        games.uninstall("test-game").await.unwrap();
        assert!(!target.dir.exists());
    }

    fn walk(dir: &Path) -> Vec<String> {
        let mut out = vec![];
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if entry.file_type().unwrap().is_dir() {
                out.extend(walk(&entry.path()).into_iter().map(|p| format!("{name}/{p}")));
            } else {
                out.push(name);
            }
        }
        out
    }

    #[tokio::test]
    async fn pause_and_resume() {
        let dir = tempfile::tempdir().unwrap();
        let server = server(16 * 1024 * 1024, dir.path());
        let events: Arc<Mutex<Vec<GameState>>> = Default::default();
        let games = manager(server.url.clone(), dir.path(), events.clone());

        let task = tokio::spawn(games.start("test-game", false).unwrap());
        loop {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let done = events.lock().unwrap().last().and_then(|s| s.progress.clone()).map(|p| p.done).unwrap_or(0);
            if done > 4 * 1024 * 1024 {
                break;
            }
        }
        games.pause("test-game");
        let paused = task.await.unwrap().unwrap();
        assert_eq!(paused.state, "paused");
        let paused_at = paused.progress.unwrap().done;

        events.lock().unwrap().clear();
        let done = games.start("test-game", false).unwrap().await.unwrap();
        assert_eq!(done.state, "installed");
        let resumed_from = events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|s| s.progress.clone())
            .find(|p| p.phase == "downloading")
            .map(|p| p.done)
            .unwrap();
        assert!(resumed_from >= paused_at.min(4 * 1024 * 1024), "续传应从已下载的位置继续");
    }

    #[tokio::test]
    async fn upcoming_game_cannot_install() {
        let dir = tempfile::tempdir().unwrap();
        let games = manager("http://127.0.0.1:9".into(), dir.path(), Default::default());
        assert!(games.start("test-soon", false).is_err());
    }
}
