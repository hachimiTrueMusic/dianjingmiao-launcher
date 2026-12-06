//! 游戏目录：随程序分发一份（shared/catalog.json），启动后从服务端 /v1/catalog 获取最新目录（含开发者发布的游戏）。
//! 最新目录与其中的图片缓存在 <数据目录>/catalog/，离线时使用上次的缓存。
//!
//! 服务端目录里的图片地址形如 /assets/<sha256>.<webp|png|jpg>：下载后核对哈希，存为本地文件，
//! 经自定义协议 djm-asset 交给界面（界面 CSP 只允许本地与该协议的图片）。
//! 目录内容来自第三方开发者，这里只保留界面用到的字段并逐项校验，界面另外对文本做 HTML 转义。

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const ASSET_SCHEME: &str = "djm-asset";
const MAX_GAMES: usize = 64;
const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;

pub fn dir(data_dir: &Path) -> PathBuf {
    data_dir.join("catalog")
}

/// 界面里图片的地址前缀。Windows（WebView2）上自定义协议以 http://<scheme>.localhost 访问。
pub fn asset_base() -> String {
    if cfg!(windows) { format!("http://{ASSET_SCHEME}.localhost/") } else { format!("{ASSET_SCHEME}://localhost/") }
}

fn valid_id(id: &str) -> bool {
    (2..=40).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.')
}

fn asset_name(name: &str) -> bool {
    let Some((hash, ext)) = name.split_once('.') else { return false };
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) && matches!(ext, "webp" | "png" | "jpg")
}

fn text(value: Option<&Value>, max: usize) -> Option<Value> {
    let s = value?.as_str()?;
    Some(Value::String(s.chars().take(max).collect()))
}

/// 只保留界面用到的字段；image 为图片地址的转换函数（返回 None 时丢弃该图片）。
fn sanitize(input: &Value, image: &mut dyn FnMut(&str) -> Option<String>) -> Option<Value> {
    let games = input.as_array()?;
    let mut out = Vec::new();
    for g in games.iter().take(MAX_GAMES) {
        let id = g.get("id")?.as_str()?;
        if !valid_id(id) || out.iter().any(|o: &Value| o["id"] == id) {
            continue;
        }
        let Some(artwork) = g.get("artwork").and_then(Value::as_str).and_then(&mut *image) else { continue };
        let mut entry = Map::new();
        entry.insert("id".into(), json!(id));
        entry.insert("name".into(), text(g.get("name"), 40).unwrap_or(json!(id)));
        for (key, max) in [("nameEn", 60), ("description", 800), ("genre", 20), ("developer", 40)] {
            if let Some(v) = text(g.get(key), max) {
                entry.insert(key.into(), v);
            }
        }
        let slogan: Vec<Value> = g.get("slogan").and_then(Value::as_array).map(|a| a.iter().take(2).filter_map(|s| text(Some(s), 30)).collect()).unwrap_or_default();
        entry.insert("slogan".into(), json!(slogan));
        entry.insert("artwork".into(), json!(artwork));
        if let Some(thumb) = g.get("thumb").and_then(Value::as_str).and_then(&mut *image) {
            entry.insert("thumb".into(), json!(thumb));
        }
        let color = g.get("color").and_then(Value::as_str).filter(|c| c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit()));
        entry.insert("color".into(), json!(color.unwrap_or("#f0b428")));
        let status = if g.get("status").and_then(Value::as_str) == Some("released") { "released" } else { "upcoming" };
        entry.insert("status".into(), json!(status));
        let banners: Vec<Value> = g
            .get("banners")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .take(6)
                    .filter_map(|b| {
                        let mut banner = Map::new();
                        banner.insert("title".into(), text(b.get("title"), 40)?);
                        if let Some(caption) = text(b.get("caption"), 80) {
                            banner.insert("caption".into(), caption);
                        }
                        if let Some(img) = b.get("image").and_then(Value::as_str).and_then(&mut *image) {
                            banner.insert("image".into(), json!(img));
                        }
                        let focus = b.get("focus").and_then(Value::as_str).filter(|f| f.len() <= 20 && f.bytes().all(|c| c.is_ascii_digit() || b" .%abcdefghijklmnopqrstuvwxyz".contains(&c)));
                        if let Some(focus) = focus {
                            banner.insert("focus".into(), json!(focus));
                        }
                        Some(Value::Object(banner))
                    })
                    .collect()
            })
            .unwrap_or_default();
        entry.insert("banners".into(), json!(banners));
        let mut news = Map::new();
        for kind in ["活动", "公告", "资讯"] {
            if let Some(items) = g.get("news").and_then(|n| n.get(kind)).and_then(Value::as_array) {
                let items: Vec<Value> = items
                    .iter()
                    .take(10)
                    .filter_map(|n| Some(json!({ "title": text(n.get("title"), 80)?, "date": text(n.get("date"), 10).unwrap_or(json!("")) })))
                    .collect();
                news.insert(kind.into(), json!(items));
            }
        }
        entry.insert("news".into(), Value::Object(news));
        out.push(Value::Object(entry));
    }
    (!out.is_empty()).then(|| Value::Array(out))
}

/// 随程序分发的图片路径（games/<id>/<文件>）。
fn bundled(path: &str) -> bool {
    path.starts_with("games/") && !path.contains("..") && !path.contains(':') && !path.contains('\\')
}

/// 启动时使用的目录：上次缓存的服务端目录，没有则用随程序分发的目录。
pub fn load(data_dir: &Path, builtin: &Value) -> Value {
    let cached = std::fs::read_to_string(dir(data_dir).join("catalog.json")).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let base = asset_base();
    let assets = dir(data_dir).join("assets");
    cached
        .and_then(|c| {
            // 缓存里的图片地址是本机格式；对应文件缺失时视为缓存无效。
            sanitize(&c, &mut |p| {
                if bundled(p) {
                    return Some(p.to_string());
                }
                let name = p.strip_prefix(&base)?;
                (asset_name(name) && assets.join(name).is_file()).then(|| p.to_string())
            })
        })
        .unwrap_or_else(|| builtin.clone())
}

/// 从服务端获取目录并缓存图片。返回新目录；与 current 相同或失败时返回 None。
pub async fn refresh(http: &reqwest::Client, server: &str, data_dir: &Path, current: &Value) -> Result<Option<Value>, String> {
    let response = http
        .get(format!("{server}/v1/catalog"))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let remote: Value = response.json().await.map_err(|e| e.to_string())?;

    // 先收集需要的图片，下载缺少的，再生成本机目录。
    let mut wanted = Vec::new();
    sanitize(&remote, &mut |p| {
        if let Some(name) = p.strip_prefix("/assets/").filter(|n| asset_name(n)) {
            wanted.push(name.to_string());
        }
        Some(String::new())
    });
    let assets = dir(data_dir).join("assets");
    std::fs::create_dir_all(&assets).map_err(|e| e.to_string())?;
    for name in &wanted {
        let path = assets.join(name);
        if path.is_file() {
            continue;
        }
        let bytes = http
            .get(format!("{server}/assets/{name}"))
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| e.to_string())?
            .bytes()
            .await
            .map_err(|e| e.to_string())?;
        if bytes.len() > MAX_IMAGE_BYTES || hex::encode(Sha256::digest(&bytes)) != name[..64] {
            return Err(format!("图片 {name} 校验失败"));
        }
        let tmp = path.with_extension("part");
        std::fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    }

    let base = asset_base();
    let catalog = sanitize(&remote, &mut |p| {
        if bundled(p) {
            return Some(p.to_string());
        }
        let name = p.strip_prefix("/assets/").filter(|n| asset_name(n) && assets.join(n).is_file())?;
        Some(format!("{base}{name}"))
    })
    .ok_or("目录为空")?;

    // 删除不再使用的图片。
    if let Ok(entries) = std::fs::read_dir(&assets) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !wanted.contains(&name) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    if &catalog == current {
        return Ok(None);
    }
    let file = dir(data_dir).join("catalog.json");
    std::fs::write(file.with_extension("tmp"), serde_json::to_vec_pretty(&catalog).unwrap()).map_err(|e| e.to_string())?;
    std::fs::rename(file.with_extension("tmp"), &file).map_err(|e| e.to_string())?;
    Ok(Some(catalog))
}

/// djm-asset 协议：/<sha256>.<ext> → 缓存的图片。
pub fn serve(data_dir: &Path, path: &str) -> tauri::http::Response<Vec<u8>> {
    let name = path.trim_start_matches('/');
    let file = asset_name(name).then(|| dir(data_dir).join("assets").join(name));
    match file.and_then(|f| std::fs::read(f).ok()) {
        Some(bytes) => {
            let mime = match name.rsplit('.').next() {
                Some("png") => "image/png",
                Some("jpg") => "image/jpeg",
                _ => "image/webp",
            };
            tauri::http::Response::builder()
                .header("Content-Type", mime)
                .header("Cache-Control", "max-age=31536000, immutable")
                .body(bytes)
                .unwrap()
        }
        None => tauri::http::Response::builder().status(404).body(Vec::new()).unwrap(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_keeps_only_safe_fields() {
        let input = json!([
            { "id": "good", "name": "<b>好</b>", "artwork": "games/good/a.webp", "color": "red;x", "status": "released",
              "banners": [{ "title": "t", "focus": "50%;background:url(x)" }], "news": { "公告": [{ "title": "n" }], "其他": [] }, "evil": 1 },
            { "id": "Bad ID", "name": "x", "artwork": "games/x.webp" },
            { "id": "noart", "name": "x", "artwork": "../../secret" },
        ]);
        let out = sanitize(&input, &mut |p| bundled(p).then(|| p.to_string())).unwrap();
        let games = out.as_array().unwrap();
        assert_eq!(games.len(), 1);
        let g = &games[0];
        assert_eq!(g["color"], "#f0b428");
        assert_eq!(g["banners"][0].get("focus"), None);
        assert_eq!(g.get("evil"), None);
        assert_eq!(g["news"].as_object().unwrap().keys().collect::<Vec<_>>(), vec!["公告"]);
        assert_eq!(g["news"]["公告"][0]["date"], "");
        assert!(asset_name(&format!("{}.webp", "a".repeat(64))));
        assert!(!asset_name(&format!("{}.svg", "a".repeat(64))));
        assert!(!asset_name("../x.webp"));
    }

    #[test]
    fn builtin_catalog_survives_sanitize() {
        let builtin: Value = serde_json::from_str(crate::settings::CATALOG).unwrap();
        let out = sanitize(&builtin, &mut |p| bundled(p).then(|| p.to_string())).unwrap();
        assert_eq!(out.as_array().unwrap().len(), builtin.as_array().unwrap().len());
        assert_eq!(out[0]["banners"].as_array().unwrap().len(), builtin[0]["banners"].as_array().unwrap().len());
    }
}
