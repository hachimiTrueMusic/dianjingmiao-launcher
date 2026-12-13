//! 云存档（进阶功能，设置里可关闭，默认开启）。
//!
//! 游戏在版本里声明存档位置（djm.json 的 saves，安装时写入 .launcher/saves.json），启动器：
//! - 启动游戏前比对本地存档与云端备份的指纹，不一致时让玩家按时间选择用哪一份；
//! - 选用云端时，先把本地存档备份到数据目录 save-backups/ 再覆盖；
//! - 游戏退出后，存档有变化就上传（带上次同步时云端的指纹，云端已被其他设备更新时服务端拒绝）。
//!
//! 所有时间以北京时间（UTC+8）记录。格式与接口见 docs/开发者接入文档.md「六」与 server/cloud-saves.cjs。

use crate::net::SendExt;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const MAGIC: &[u8] = b"DJMSAVE1\n";
pub const MAX_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_FILES: usize = 2000;
const BACKUPS_KEPT: usize = 5;
/// 没有云存档时的 base。
pub const NONE: &str = "none";

/// 版本声明的存档位置。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct SaveSpec {
    pub root: String,
    #[serde(default)]
    pub include: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
    /// 上传时机：game = 游戏调用启动器存档接口时（默认）；exit = 游戏退出后。
    #[serde(default = "upload_on_game", skip_serializing_if = "is_game")]
    pub upload: String,
}

fn upload_on_game() -> String {
    "game".into()
}

fn is_game(value: &String) -> bool {
    value == "game"
}

impl SaveSpec {
    pub fn upload_on_exit(&self) -> bool {
        self.upload == "exit"
    }
}

pub const SPEC_FILE: &str = "saves.json";

/// 读取已安装游戏的存档声明（.launcher/saves.json）。
pub fn read_spec(meta_dir: &Path) -> Option<SaveSpec> {
    serde_json::from_str(&std::fs::read_to_string(meta_dir.join(SPEC_FILE)).ok()?).ok()
}

// ---------- 北京时间 ----------

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn system_ms(time: SystemTime) -> i64 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_millis() as i64,
        Err(e) => -(e.duration().as_millis() as i64),
    }
}

/// 自 1970-01-01 起的天数 → (年, 月, 日)。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// 北京时间（UTC+8，无夏令时）：2026-12-07T20:31:05+08:00。
pub fn beijing_iso(ms: i64) -> String {
    let secs = ms.div_euclid(1000) + 8 * 3600;
    let (y, m, d) = civil_from_days(secs.div_euclid(86_400));
    let t = secs.rem_euclid(86_400);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}+08:00", t / 3600, t / 60 % 60, t % 60)
}

/// (年, 月, 日) → 自 1970-01-01 起的天数。
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = i64::from((m + 9) % 12);
    let doy = (153 * mp + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// 解析 beijing_iso 的格式，返回毫秒。
pub fn parse_beijing(text: &str) -> Option<i64> {
    let b = text.as_bytes();
    if b.len() != 25 || &text[19..] != "+08:00" || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let num = |range: std::ops::Range<usize>| text.get(range)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, s) = (num(0..4)?, num(5..7)?, num(8..10)?, num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || s > 59 {
        return None;
    }
    let days = days_from_civil(y, mo as u32, d as u32);
    Some((days * 86_400 + h * 3600 + mi * 60 + s - 8 * 3600) * 1000)
}

/// 备份目录名用的北京时间：20261207-203105。
fn beijing_stamp(ms: i64) -> String {
    beijing_iso(ms)[..19].replace(['-', ':'], "").replace('T', "-")
}

// ---------- 存档位置与范围 ----------

/// 解析存档根目录：{appdata}、{localappdata}、{userprofile}、{documents}、{savedgames}、{install} 后接相对目录。
/// env(name) 读取环境变量（测试时可替换）。
pub fn resolve_root_with(spec: &SaveSpec, install_dir: &Path, env: impl Fn(&str) -> Option<PathBuf>) -> Result<PathBuf, String> {
    let invalid = || format!("存档位置无效：{}", spec.root);
    let rest = spec.root.strip_prefix('{').ok_or_else(invalid)?;
    let (token, rel) = rest.split_once('}').ok_or_else(invalid)?;
    let home = || env("USERPROFILE").or_else(|| env("HOME"));
    let base = match token {
        "appdata" => env("APPDATA").or_else(|| home().map(|h| h.join("AppData").join("Roaming"))),
        "localappdata" => env("LOCALAPPDATA").or_else(|| home().map(|h| h.join("AppData").join("Local"))),
        "userprofile" => home(),
        "documents" => home().map(|h| h.join("Documents")),
        "savedgames" => home().map(|h| h.join("Saved Games")),
        "install" => Some(install_dir.to_path_buf()),
        _ => None,
    }
    .ok_or_else(invalid)?;
    let mut root = base;
    if !rel.is_empty() {
        let rel = rel.strip_prefix('/').ok_or_else(invalid)?;
        if !safe_path(rel) {
            return Err(invalid());
        }
        root.extend(rel.split('/'));
    }
    Ok(root)
}

pub fn resolve_root(spec: &SaveSpec, install_dir: &Path) -> Result<PathBuf, String> {
    resolve_root_with(spec, install_dir, |name| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from))
}

/// 存档内的相对路径：/ 分隔，不含 . 和 ..，不含 Windows 不允许的字符（与服务端一致）。
pub fn safe_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 260
        && !path.chars().any(|c| "\\:*?\"<>|".contains(c) || c.is_control())
        && path.split('/').all(|part| !part.is_empty() && part != "." && part != ".." && !part.ends_with(['.', ' ']))
}

/// * 匹配任意字符（包括 /），不区分大小写。
fn wildcard(pattern: &str, text: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    let (first, last) = (parts[0], parts[parts.len() - 1]);
    if parts.len() == 1 {
        return pattern == text;
    }
    if !text.starts_with(first) || text.len() < first.len() + last.len() || !text.ends_with(last) {
        return false;
    }
    let mut rest = &text[first.len()..text.len() - last.len()];
    for middle in &parts[1..parts.len() - 1] {
        match rest.find(middle) {
            Some(i) => rest = &rest[i + middle.len()..],
            None => return false,
        }
    }
    true
}

/// 路径规则（与发布工具的 exclude 相同）：含 * 时与完整路径或文件名匹配；否则是文件或目录本身。
pub fn matches(pattern: &str, rel: &str) -> bool {
    let (pattern, rel) = (pattern.to_lowercase(), rel.to_lowercase());
    if pattern.contains('*') {
        let name = rel.rsplit('/').next().unwrap_or(&rel);
        return wildcard(&pattern, &rel) || wildcard(&pattern, name);
    }
    rel == pattern || rel.starts_with(&format!("{pattern}/"))
}

pub fn in_scope(spec: &SaveSpec, rel: &str) -> bool {
    (spec.include.is_empty() || spec.include.iter().any(|p| matches(p, rel))) && !spec.exclude.iter().any(|p| matches(p, rel))
}

/// 存档范围：根目录、包含规则、以及不能当作存档的路径（存档放在安装目录下时，游戏的发布文件与启动器记录）。
#[derive(Clone, Debug)]
pub struct Scope {
    pub root: PathBuf,
    pub spec: SaveSpec,
    /// 小写的相对路径（文件或目录）。
    pub skip: HashSet<String>,
}

impl Scope {
    /// release_files：已安装版本的文件清单（相对安装目录）。
    pub fn new(spec: SaveSpec, install_dir: &Path, release_files: &[String]) -> Result<Scope, String> {
        let root = resolve_root(&spec, install_dir)?;
        let mut skip = HashSet::new();
        if let Ok(rel) = root.strip_prefix(install_dir) {
            let prefix = rel.components().map(|c| c.as_os_str().to_string_lossy().to_lowercase()).collect::<Vec<_>>().join("/");
            for file in release_files.iter().map(String::as_str).chain([".launcher", "config.ini"]) {
                let file = file.to_lowercase();
                let inside = if prefix.is_empty() { Some(file.as_str()) } else { file.strip_prefix(&format!("{prefix}/")) };
                if let Some(inside) = inside {
                    skip.insert(inside.to_string());
                }
            }
            // 存档目录本身就是启动器记录目录时不允许。
            if prefix == ".launcher" || prefix.starts_with(".launcher/") {
                return Err("存档位置无效。".into());
            }
        }
        Ok(Scope { root, spec, skip })
    }

    fn skipped(&self, rel: &str) -> bool {
        let rel = rel.to_lowercase();
        let mut prefix = String::new();
        for part in rel.split('/') {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(part);
            if self.skip.contains(&prefix) {
                return true;
            }
        }
        false
    }
}

// ---------- 扫描与指纹 ----------

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SaveFile {
    pub path: String,
    pub size: u64,
    pub sha256: String,
    #[serde(default)]
    pub modified_at: String,
}

#[derive(Clone, Debug, Default)]
pub struct Snapshot {
    pub files: Vec<SaveFile>,
    pub fingerprint: String,
    /// 最新的文件修改时间（毫秒），没有文件时为 0。
    pub modified_ms: i64,
    pub size: u64,
}

impl Snapshot {
    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    /// 交给界面的摘要；没有存档时为 null。
    pub fn summary(&self) -> Value {
        if self.is_empty() {
            return Value::Null;
        }
        serde_json::json!({
            "fingerprint": self.fingerprint,
            "files": self.files.len(),
            "size": self.size,
            "modifiedAt": beijing_iso(self.modified_ms),
        })
    }

    /// 与云端比较用的指纹：没有存档时为 none。
    pub fn base(&self) -> &str {
        if self.is_empty() { NONE } else { &self.fingerprint }
    }
}

/// 指纹：按路径的 UTF-8 字节排序后，对每个文件的 "<path>\t<sha256>\n" 求 SHA-256（与服务端一致）。
pub fn fingerprint<'a>(files: impl IntoIterator<Item = (&'a str, &'a str)>) -> String {
    let mut list: Vec<(&str, &str)> = files.into_iter().collect();
    list.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    let mut hasher = Sha256::new();
    for (path, sha) in list {
        hasher.update(format!("{path}\t{sha}\n").as_bytes());
    }
    hex::encode(hasher.finalize())
}

fn hash_bytes(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn too_large() -> String {
    format!("存档超过 {} MB 或 {MAX_FILES} 个文件，无法备份到云端。", MAX_ARCHIVE_BYTES / 1024 / 1024)
}

/// 列出范围内的存档文件（不跟随符号链接）。根目录不存在时为空。
fn list_files(scope: &Scope) -> Result<Vec<(String, PathBuf, std::fs::Metadata)>, String> {
    let mut out = Vec::new();
    let mut stack = vec![(scope.root.clone(), String::new())];
    let mut total = 0u64;
    while let Some((dir, rel)) = stack.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && rel.is_empty() => return Ok(out),
            Err(e) => return Err(format!("无法读取存档目录：{e}")),
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let child = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            let Ok(meta) = std::fs::symlink_metadata(entry.path()) else { continue };
            if !safe_path(&child) || scope.skipped(&child) || child.ends_with(".djmtmp") {
                continue;
            }
            if meta.is_dir() {
                stack.push((entry.path(), child));
            } else if meta.is_file() && in_scope(&scope.spec, &child) {
                total += meta.len();
                if out.len() >= MAX_FILES || total > MAX_ARCHIVE_BYTES {
                    return Err(too_large());
                }
                out.push((child, entry.path(), meta));
            }
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

/// 扫描本地存档（读取并计算每个文件的哈希）。
pub fn scan(scope: &Scope) -> Result<Snapshot, String> {
    Ok(read_all(scope)?.0)
}

fn read_all(scope: &Scope) -> Result<(Snapshot, Vec<Vec<u8>>), String> {
    let mut snapshot = Snapshot::default();
    let mut contents = Vec::new();
    for (rel, path, meta) in list_files(scope)? {
        let bytes = std::fs::read(&path).map_err(|e| format!("无法读取存档文件 {rel}：{e}"))?;
        let modified = meta.modified().map(system_ms).unwrap_or(0);
        snapshot.modified_ms = snapshot.modified_ms.max(modified);
        snapshot.size += bytes.len() as u64;
        snapshot.files.push(SaveFile { path: rel, size: bytes.len() as u64, sha256: hash_bytes(&bytes), modified_at: beijing_iso(modified) });
        contents.push(bytes);
    }
    snapshot.fingerprint = fingerprint(snapshot.files.iter().map(|f| (f.path.as_str(), f.sha256.as_str())));
    Ok((snapshot, contents))
}

// ---------- DJMSAVE1 归档 ----------

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    v: u32,
    modified_at: String,
    files: Vec<SaveFile>,
}

/// 打包本地存档。返回 (归档, 快照)。
pub fn pack(scope: &Scope) -> Result<(Vec<u8>, Snapshot), String> {
    let (snapshot, contents) = read_all(scope)?;
    let header = Header { v: 1, modified_at: beijing_iso(snapshot.modified_ms.min(now_ms())), files: snapshot.files.clone() };
    let mut out = MAGIC.to_vec();
    out.extend(serde_json::to_vec(&header).map_err(|e| e.to_string())?);
    out.push(b'\n');
    for bytes in contents {
        out.extend(bytes);
    }
    if out.len() as u64 > MAX_ARCHIVE_BYTES {
        return Err(too_large());
    }
    Ok((out, snapshot))
}

/// 解包并校验归档：返回 (文件信息, 内容)。
pub fn unpack(bytes: &[u8]) -> Result<Vec<(SaveFile, Vec<u8>)>, String> {
    let invalid = || "云存档格式错误。".to_string();
    let body = bytes.strip_prefix(MAGIC).ok_or_else(invalid)?;
    let end = body.iter().position(|b| *b == b'\n').ok_or_else(invalid)?;
    let header: Header = serde_json::from_slice(&body[..end]).map_err(|_| invalid())?;
    if header.v != 1 || header.files.len() > MAX_FILES {
        return Err(invalid());
    }
    let mut offset = end + 1;
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(header.files.len());
    for file in header.files {
        let size = usize::try_from(file.size).map_err(|_| invalid())?;
        if !safe_path(&file.path) || !seen.insert(file.path.to_lowercase()) || offset + size > body.len() {
            return Err(invalid());
        }
        let content = body[offset..offset + size].to_vec();
        if hash_bytes(&content) != file.sha256 {
            return Err(format!("云存档文件校验失败：{}", file.path));
        }
        offset += size;
        out.push((file, content));
    }
    if offset != body.len() {
        return Err(invalid());
    }
    Ok(out)
}

/// 用云端存档替换本地存档：先把当前存档备份到 backup_root/<北京时间>/（保留最近 5 份），
/// 写入云端的文件，再删除云端没有的本地存档文件。返回备份目录（本地没有存档时为 None）。
pub fn apply(scope: &Scope, archive: &[u8], backup_root: &Path) -> Result<Option<PathBuf>, String> {
    let incoming = unpack(archive)?;
    if let Some((file, _)) = incoming.iter().find(|(f, _)| scope.skipped(&f.path)) {
        return Err(format!("云存档包含游戏文件，已拒绝：{}", file.path));
    }
    let current = list_files(scope)?;
    let backup = if current.is_empty() {
        None
    } else {
        let dir = backup_root.join(beijing_stamp(now_ms()));
        for (rel, path, _) in &current {
            let target = dir.join(rel.split('/').collect::<PathBuf>());
            std::fs::create_dir_all(target.parent().unwrap()).map_err(|e| format!("无法备份本地存档：{e}"))?;
            std::fs::copy(path, &target).map_err(|e| format!("无法备份本地存档：{e}"))?;
        }
        prune_backups(backup_root);
        Some(dir)
    };
    let mut written = HashSet::new();
    for (file, content) in &incoming {
        let target = scope.root.join(file.path.split('/').collect::<PathBuf>());
        std::fs::create_dir_all(target.parent().unwrap()).map_err(|e| format!("无法写入存档：{e}"))?;
        let mut tmp = target.clone().into_os_string();
        tmp.push(".djmtmp");
        std::fs::write(&tmp, content).map_err(|e| format!("无法写入存档：{e}"))?;
        // 保留云端记录的修改时间，选择窗口和设置页显示的本地时间才与云端一致。
        if let Some(ms) = parse_beijing(&file.modified_at).filter(|ms| *ms > 0) {
            if let Ok(handle) = std::fs::File::options().write(true).open(&tmp) {
                let _ = handle.set_modified(UNIX_EPOCH + Duration::from_millis(ms as u64));
            }
        }
        std::fs::rename(&tmp, &target).map_err(|e| format!("无法写入存档（文件可能被占用）：{e}"))?;
        written.insert(file.path.to_lowercase());
    }
    for (rel, path, _) in current {
        if !written.contains(&rel.to_lowercase()) {
            std::fs::remove_file(path).map_err(|e| format!("无法删除旧存档文件 {rel}：{e}"))?;
        }
    }
    Ok(backup)
}

fn prune_backups(backup_root: &Path) {
    let Ok(entries) = std::fs::read_dir(backup_root) else { return };
    let mut dirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    while dirs.len() > BACKUPS_KEPT {
        let _ = std::fs::remove_dir_all(dirs.remove(0));
    }
}

// ---------- 同步记录 ----------

/// 每个游戏上次与云端一致时云端存档的指纹（上传时作为 base）。保存在数据目录 cloud-saves.json。
pub struct SyncRecords {
    file: PathBuf,
    bases: std::sync::Mutex<HashMap<String, String>>,
}

impl SyncRecords {
    pub fn load(data_dir: &Path) -> SyncRecords {
        let file = data_dir.join("cloud-saves.json");
        let bases = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        SyncRecords { file, bases: std::sync::Mutex::new(bases) }
    }

    pub fn base(&self, game_id: &str) -> String {
        self.bases.lock().unwrap().get(game_id).cloned().unwrap_or_else(|| NONE.into())
    }

    pub fn set(&self, game_id: &str, base: &str) {
        let text = {
            let mut bases = self.bases.lock().unwrap();
            bases.insert(game_id.to_string(), base.to_string());
            serde_json::to_string_pretty(&*bases).unwrap_or_default()
        };
        let _ = std::fs::write(&self.file, text);
    }
}

// ---------- 服务端接口 ----------

pub struct Api<'a> {
    pub http: &'a reqwest::Client,
    pub server: &'a str,
    pub secret: &'a str,
}

pub enum UploadError {
    /// 云端已被其他设备更新（服务端返回的当前存档）。
    Conflict(Value),
    /// 超出上传频率（两次上传的最短间隔或每天的次数）：wait_ms 后可以再传，next 为北京时间。
    Throttled { wait_ms: i64, next: String, message: String },
    Failed(String),
}

/// 一次上传附带的信息：存档点名称（游戏给出，可以为空）与触发方式（game | exit | manual）。
pub struct UploadInfo<'a> {
    pub device: &'a str,
    pub label: &'a str,
    pub trigger: &'a str,
}

fn offline() -> String {
    "无法连接启动器服务。".into()
}

async fn error_message(response: reqwest::Response) -> String {
    let status = response.status().as_u16();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    body.get("message").and_then(Value::as_str).map(String::from).unwrap_or_else(|| format!("云存档请求失败（{status}）。"))
}

impl Api<'_> {
    fn request(&self, method: reqwest::Method, path: &str, timeout: Duration) -> reqwest::RequestBuilder {
        self.http
            .request(method, format!("{}{}", self.server, path))
            .header("X-DJM-Launcher", env!("CARGO_PKG_VERSION"))
            .bearer_auth(self.secret)
            .timeout(timeout)
    }

    fn game_path(game_id: &str) -> String {
        let mut url = url::Url::parse("http://x/v1/me/saves/").unwrap();
        url.path_segments_mut().unwrap().pop_if_empty().push(game_id);
        url.path().to_string()
    }

    /// 云端当前存档（没有时为 Null）。
    pub async fn current(&self, game_id: &str) -> Result<Value, String> {
        let response = self.request(reqwest::Method::GET, &Self::game_path(game_id), Duration::from_secs(8)).send_smart().await.map_err(|_| offline())?;
        if !response.status().is_success() {
            return Err(error_message(response).await);
        }
        let body: Value = response.json().await.map_err(|_| offline())?;
        Ok(body.get("current").cloned().unwrap_or(Value::Null))
    }

    /// 玩家所有游戏的云存档：游戏 ID → 当前存档。
    pub async fn list(&self) -> Result<HashMap<String, Value>, String> {
        let response = self.request(reqwest::Method::GET, "/v1/me/saves", Duration::from_secs(8)).send_smart().await.map_err(|_| offline())?;
        if !response.status().is_success() {
            return Err(error_message(response).await);
        }
        let body: Value = response.json().await.map_err(|_| offline())?;
        let list = body.get("saves").and_then(Value::as_array).cloned().unwrap_or_default();
        Ok(list.into_iter().filter_map(|meta| Some((meta.get("gameId")?.as_str()?.to_string(), meta))).collect())
    }

    pub async fn download(&self, game_id: &str) -> Result<Vec<u8>, String> {
        let path = format!("{}/data", Self::game_path(game_id));
        let response = self.request(reqwest::Method::GET, &path, Duration::from_secs(120)).send_smart().await.map_err(|_| offline())?;
        if !response.status().is_success() {
            return Err(error_message(response).await);
        }
        let bytes = response.bytes().await.map_err(|_| "云存档下载中断。".to_string())?;
        if bytes.len() as u64 > MAX_ARCHIVE_BYTES {
            return Err("云存档格式错误。".into());
        }
        Ok(bytes.to_vec())
    }

    pub async fn upload(&self, game_id: &str, base: &str, info: &UploadInfo<'_>, archive: Vec<u8>) -> Result<Value, UploadError> {
        let mut url = url::Url::parse(&format!("{}{}", self.server, Self::game_path(game_id))).map_err(|e| UploadError::Failed(e.to_string()))?;
        url.query_pairs_mut()
            .append_pair("base", base)
            .append_pair("device", info.device)
            .append_pair("label", info.label)
            .append_pair("trigger", info.trigger);
        let response = self
            .http
            .put(url)
            .header("X-DJM-Launcher", env!("CARGO_PKG_VERSION"))
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .bearer_auth(self.secret)
            .timeout(Duration::from_secs(120))
            .body(archive)
            .send_smart()
            .await
            .map_err(|_| UploadError::Failed(offline()))?;
        if response.status() == reqwest::StatusCode::CONFLICT {
            let body: Value = response.json().await.unwrap_or(Value::Null);
            return Err(UploadError::Conflict(body.get("current").cloned().unwrap_or(Value::Null)));
        }
        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let body: Value = response.json().await.unwrap_or(Value::Null);
            let seconds = body.get("retryAfter").and_then(Value::as_i64).unwrap_or(60).clamp(1, 86_400);
            return Err(UploadError::Throttled {
                wait_ms: seconds * 1000,
                next: body.get("nextAllowedAt").and_then(Value::as_str).map(String::from).unwrap_or_else(|| beijing_iso(now_ms() + seconds * 1000)),
                message: body.get("message").and_then(Value::as_str).unwrap_or("存档上传太频繁。").to_string(),
            });
        }
        if !response.status().is_success() {
            return Err(UploadError::Failed(error_message(response).await));
        }
        response.json().await.map_err(|_| UploadError::Failed(offline()))
    }

    pub async fn delete(&self, game_id: &str) -> Result<(), String> {
        let response = self.request(reqwest::Method::DELETE, &Self::game_path(game_id), Duration::from_secs(8)).send_smart().await.map_err(|_| offline())?;
        if !response.status().is_success() {
            return Err(error_message(response).await);
        }
        Ok(())
    }
}

/// 上传时附带的设备名（在选择窗口里显示「来自 …」）。
pub fn device_name() -> String {
    std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")).unwrap_or_default().chars().take(40).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(root: &str, include: &[&str], exclude: &[&str]) -> SaveSpec {
        SaveSpec { root: root.into(), include: include.iter().map(|s| s.to_string()).collect(), exclude: exclude.iter().map(|s| s.to_string()).collect(), upload: "game".into() }
    }

    #[test]
    fn beijing_time() {
        assert_eq!(beijing_iso(0), "1970-01-01T08:00:00+08:00");
        // 2026-12-07T12:31:05Z
        assert_eq!(beijing_iso(1_796_646_665_000), "2026-12-07T20:31:05+08:00");
        // 跨日：UTC 16:00 是北京时间次日 0 点。
        assert_eq!(beijing_iso(1_796_659_200_000), "2026-12-08T00:00:00+08:00");
        assert_eq!(beijing_iso(951_782_400_000 - 8 * 3_600_000), "2000-02-29T00:00:00+08:00");
        assert_eq!(beijing_stamp(1_796_646_665_000), "20261207-203105");
        for ms in [0, 1_796_646_665_000, 1_796_659_200_000, 951_782_400_000 - 8 * 3_600_000] {
            assert_eq!(parse_beijing(&beijing_iso(ms)), Some(ms));
        }
        assert_eq!(parse_beijing("2026-12-07T20:31:05Z"), None);
        assert_eq!(parse_beijing("2026-13-07T20:31:05+08:00"), None);
    }

    #[test]
    fn roots_and_patterns() {
        let env = |name: &str| match name {
            "APPDATA" => Some(PathBuf::from("/u/AppData/Roaming")),
            "USERPROFILE" => Some(PathBuf::from("/u")),
            _ => None,
        };
        let install = Path::new("/games/demo");
        assert_eq!(resolve_root_with(&spec("{appdata}/我的游戏/saves", &[], &[]), install, env).unwrap(), PathBuf::from("/u/AppData/Roaming/我的游戏/saves"));
        assert_eq!(resolve_root_with(&spec("{documents}/My Games", &[], &[]), install, env).unwrap(), PathBuf::from("/u/Documents/My Games"));
        assert_eq!(resolve_root_with(&spec("{install}", &[], &[]), install, env).unwrap(), PathBuf::from("/games/demo"));
        for bad in ["{appdata}/../x", "{temp}/x", "C:/x", "{appdata}x", "{appdata}/a\\b", "{appdata}/a:b"] {
            assert!(resolve_root_with(&spec(bad, &[], &[]), install, env).is_err(), "{bad}");
        }

        assert!(matches("saves", "saves/slot1.sav"));
        assert!(matches("Saves", "saves"));
        assert!(!matches("saves", "saves2/x"));
        assert!(matches("*.sav", "deep/dir/slot1.SAV"));
        assert!(matches("profiles/*/data.bin", "profiles/1/data.bin"));
        assert!(!matches("*.sav", "slot1.sav.bak"));
        let s = spec("{appdata}/G", &["saves", "*.cfg"], &["*.tmp"]);
        assert!(in_scope(&s, "saves/a.dat"));
        assert!(in_scope(&s, "video.cfg"));
        assert!(!in_scope(&s, "saves/a.tmp"));
        assert!(!in_scope(&s, "logs/today.log"));
    }

    #[test]
    fn pack_apply_and_skip_release_files() {
        let dir = tempfile::tempdir().unwrap();
        let install = dir.path().join("game");
        std::fs::create_dir_all(install.join("saves")).unwrap();
        std::fs::create_dir_all(install.join(".launcher")).unwrap();
        std::fs::write(install.join("Game.exe"), "MZ").unwrap();
        std::fs::write(install.join("config.ini"), "[general]").unwrap();
        std::fs::write(install.join(".launcher/files.json"), "[]").unwrap();
        std::fs::write(install.join("saves/slot1.sav"), "level 1").unwrap();
        std::fs::write(install.join("saves/slot2.sav"), "level 2").unwrap();
        std::fs::write(install.join("options.cfg"), "vol=3").unwrap();

        // 存档在安装目录：只取声明的范围，发布文件和启动器记录不算存档。
        let scope = Scope::new(spec("{install}", &["saves", "*.cfg", "*.exe"], &[]), &install, &["Game.exe".into()]).unwrap();
        let snapshot = scan(&scope).unwrap();
        let paths: Vec<&str> = snapshot.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["options.cfg", "saves/slot1.sav", "saves/slot2.sav"]);
        assert!(snapshot.modified_ms > 0);
        assert_eq!(snapshot.summary()["files"], 3);

        let (archive, packed) = pack(&scope).unwrap();
        assert_eq!(packed.fingerprint, snapshot.fingerprint);
        assert!(archive.starts_with(MAGIC));
        assert_eq!(unpack(&archive).unwrap().len(), 3);
        let mut broken = archive.clone();
        *broken.last_mut().unwrap() ^= 1;
        assert!(unpack(&broken).is_err());

        // 本地改动后恢复云端那份：改动的文件、新增的文件被备份，存档回到云端版本。
        std::fs::write(install.join("saves/slot1.sav"), "level 99").unwrap();
        std::fs::write(install.join("saves/slot3.sav"), "new").unwrap();
        let backups = dir.path().join("backups");
        let backup = apply(&scope, &archive, &backups).unwrap().unwrap();
        assert_eq!(std::fs::read_to_string(backup.join("saves/slot1.sav")).unwrap(), "level 99");
        assert_eq!(std::fs::read_to_string(install.join("saves/slot1.sav")).unwrap(), "level 1");
        assert!(!install.join("saves/slot3.sav").exists());
        // 写回的文件保留原来的修改时间。
        let restored = scan(&scope).unwrap();
        assert_eq!(restored.modified_ms / 1000, snapshot.modified_ms / 1000);
        assert_eq!(scan(&scope).unwrap().fingerprint, snapshot.fingerprint);
        assert_eq!(std::fs::read_to_string(install.join("Game.exe")).unwrap(), "MZ");
        assert!(install.join("config.ini").exists());

        // 指纹与服务端一致（server/cloud-saves.cjs）：顺序无关。
        let a = fingerprint([("b", "2"), ("a", "1")]);
        assert_eq!(a, fingerprint([("a", "1"), ("b", "2")]));
        assert_eq!(fingerprint(Vec::<(&str, &str)>::new()), hex::encode(Sha256::digest(b"")));
    }

    #[test]
    fn archive_cannot_overwrite_game_files() {
        let dir = tempfile::tempdir().unwrap();
        let install = dir.path().join("game");
        std::fs::create_dir_all(&install).unwrap();
        std::fs::write(install.join("Game.exe"), "MZ").unwrap();
        let open = Scope::new(spec("{install}", &["*"], &[]), &install, &[]).unwrap();
        let (archive, _) = pack(&open).unwrap();
        let guarded = Scope::new(spec("{install}", &["*"], &[]), &install, &["Game.exe".into()]).unwrap();
        assert!(apply(&guarded, &archive, &dir.path().join("b")).is_err());
        assert!(Scope::new(spec("{install}/.launcher", &[], &[]), &install, &[]).is_err());
    }

    #[test]
    fn empty_and_backup_pruning() {
        let dir = tempfile::tempdir().unwrap();
        let scope = Scope::new(spec("{install}/saves", &[], &[]), dir.path(), &[]).unwrap();
        let empty = scan(&scope).unwrap();
        assert!(empty.is_empty());
        assert_eq!(empty.base(), NONE);
        assert_eq!(empty.summary(), Value::Null);
        let backups = dir.path().join("b");
        for i in 0..8 {
            std::fs::create_dir_all(backups.join(format!("2026120{i}-000000"))).unwrap();
        }
        prune_backups(&backups);
        let mut left: Vec<String> = std::fs::read_dir(&backups).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, ["20261203-000000", "20261204-000000", "20261205-000000", "20261206-000000", "20261207-000000"]);
    }

    #[test]
    fn records_persist() {
        let dir = tempfile::tempdir().unwrap();
        let records = SyncRecords::load(dir.path());
        assert_eq!(records.base("demo"), NONE);
        records.set("demo", "abc");
        assert_eq!(SyncRecords::load(dir.path()).base("demo"), "abc");
    }
}
