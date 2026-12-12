//! 启动器配置：随程序分发的 config/app.json（编译进程序，只读）+ 用户设置 settings.json（可写）。
//! 先读分发配置并校验，再合并本地设置与环境变量。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

const APP_CONFIG: &str = include_str!("../../config/app.json");
pub const SPEED_LIMITS_MB: [u64; 5] = [0, 1, 5, 10, 20];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub launcher_id: String,
    pub channel: String,
    pub region: String,
    pub server: ServerConfig,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ServerConfig {
    pub url: String,
}

impl AppConfig {
    pub fn load() -> Result<Self, String> {
        let mut config: AppConfig =
            serde_json::from_str(APP_CONFIG).map_err(|e| format!("Failed to parse app config data: {e}"))?;
        if let Ok(url) = std::env::var("DJM_SERVER") {
            if !url.is_empty() {
                config.server.url = url;
            }
        }
        config.server.url = config.server.url.trim_end_matches('/').to_string();
        if config.launcher_id.is_empty() {
            return Err("Missing or invalid app config field: launcherId".to_string());
        }
        url::Url::parse(&config.server.url).map_err(|_| "Missing or invalid app config field: server.url".to_string())?;
        Ok(config)
    }
}

/// 目录中每个游戏与客户端逻辑相关的字段（其余字段原样交给界面）。
#[derive(Clone, Debug, Deserialize)]
pub struct GameInfo {
    pub id: String,
    pub name: String,
    pub status: String,
}

/// 目录（来自服务端，已校验）中与客户端逻辑相关的字段。
pub fn games_info(catalog: &Value) -> Vec<GameInfo> {
    catalog.as_array().map(|list| list.iter().filter_map(|g| serde_json::from_value(g.clone()).ok()).collect()).unwrap_or_default()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub skin: String,
    pub aero_artwork: bool,
    pub y2k_artwork: bool,
    pub live_scene: bool,
    pub auto_start: bool,
    pub restore_after_game: bool,
    pub close_action: String,
    pub silent_update: bool,
    pub install_root: String,
    pub speed_limit: u64,
    pub notify_download: bool,
    pub notify_update: bool,
    /// 有玩家上线时提醒的游戏 ID。
    pub notify_online: Vec<String>,
    /// 云存档（进阶功能）：游戏请求时上传存档，启动游戏前比对云端备份。默认开启。
    pub cloud_save: bool,
    pub reserved: Vec<String>,
    pub selected_game: Option<String>,
}

impl Settings {
    pub fn defaults(data_dir: &Path) -> Self {
        Settings {
            skin: "classic".into(),
            aero_artwork: false,
            y2k_artwork: false,
            live_scene: true,
            auto_start: false,
            restore_after_game: true,
            close_action: "tray".into(),
            silent_update: false,
            install_root: data_dir.join("games").to_string_lossy().into_owned(),
            speed_limit: 0,
            notify_download: true,
            notify_update: true,
            notify_online: vec![],
            cloud_save: true,
            reserved: vec![],
            selected_game: None,
        }
    }

    pub fn file(data_dir: &Path) -> PathBuf {
        data_dir.join("settings.json")
    }

    pub fn load(data_dir: &Path) -> Self {
        let base = Self::defaults(data_dir);
        match std::fs::read_to_string(Self::file(data_dir)).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()) {
            Some(saved) => base.patched(&saved),
            None => base,
        }
    }

    pub fn save(&self, data_dir: &Path) -> Result<(), String> {
        std::fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(Self::file(data_dir), text).map_err(|e| format!("无法保存设置：{e}"))
    }

    /// 只接受合法的字段与取值，其余忽略。
    pub fn patched(&self, patch: &Value) -> Self {
        let mut next = self.clone();
        let flag = |key: &str, target: &mut bool| {
            if let Some(value) = patch.get(key).and_then(Value::as_bool) {
                *target = value;
            }
        };
        flag("autoStart", &mut next.auto_start);
        flag("restoreAfterGame", &mut next.restore_after_game);
        flag("silentUpdate", &mut next.silent_update);
        flag("notifyDownload", &mut next.notify_download);
        flag("notifyUpdate", &mut next.notify_update);
        flag("cloudSave", &mut next.cloud_save);
        flag("aeroArtwork", &mut next.aero_artwork);
        flag("y2kArtwork", &mut next.y2k_artwork);
        flag("liveScene", &mut next.live_scene);
        if let Some(skin @ ("classic" | "aero" | "y2k")) = patch.get("skin").and_then(Value::as_str) {
            next.skin = skin.into();
        }
        if let Some(action) = patch.get("closeAction").and_then(Value::as_str) {
            if action == "tray" || action == "quit" {
                next.close_action = action.into();
            }
        }
        if let Some(limit) = patch.get("speedLimit").and_then(Value::as_u64) {
            if SPEED_LIMITS_MB.iter().any(|mb| mb * 1024 * 1024 == limit) {
                next.speed_limit = limit;
            }
        }
        if let Some(root) = patch.get("installRoot").and_then(Value::as_str) {
            if Path::new(root).is_absolute() {
                next.install_root = root.into();
            }
        }
        let ids = |list: &Vec<Value>| list.iter().filter_map(Value::as_str).take(64).map(String::from).collect();
        if let Some(list) = patch.get("reserved").and_then(Value::as_array) {
            next.reserved = ids(list);
        }
        if let Some(list) = patch.get("notifyOnline").and_then(Value::as_array) {
            next.notify_online = ids(list);
        }
        match patch.get("selectedGame") {
            Some(Value::String(id)) => next.selected_game = Some(id.clone()),
            Some(Value::Null) => next.selected_game = None,
            _ => {}
        }
        next
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn app_config_is_valid() {
        let config = AppConfig::load().unwrap();
        assert_eq!(config.launcher_id, "dianjingmiao-launcher");
    }

    #[test]
    fn skin_migrates_and_survives_restarts() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(Settings::file(dir.path()), r#"{"selectedGame":"demo"}"#).unwrap();
        let classic = Settings::load(dir.path());
        assert_eq!(classic.skin, "classic");
        let aero = classic.patched(&json!({"skin":"aero", "aeroArtwork":true}));
        aero.save(dir.path()).unwrap();
        let saved = Settings::load(dir.path());
        assert_eq!(saved.skin, "aero");
        assert_eq!(saved.selected_game.as_deref(), Some("demo"));
        assert_eq!(saved.patched(&json!({"skin":"unknown", "aeroArtwork":1})), saved);
        let y2k = saved.patched(&json!({"skin":"y2k"}));
        assert!(!y2k.y2k_artwork);
        assert!(y2k.live_scene);
        y2k.patched(&json!({"y2kArtwork":true,"liveScene":false})).save(dir.path()).unwrap();
        let loaded = Settings::load(dir.path());
        assert_eq!(loaded.skin, "y2k");
        assert!(loaded.y2k_artwork);
        assert!(!loaded.live_scene);
        let restored = loaded.patched(&json!({"skin":"classic","y2kArtwork":false}));
        assert!(restored.aero_artwork);
        assert_eq!(restored.skin, "classic");
    }

    #[test]
    fn settings_reject_invalid_values_and_persist() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Settings::load(dir.path());
        assert_eq!(settings.close_action, "tray");
        assert!(settings.cloud_save, "云存档默认开启");
        assert!(!settings.patched(&json!({ "cloudSave": false })).cloud_save);

        let next = settings.patched(&json!({
            "closeAction": "explode", "speedLimit": 12345, "autoStart": "yes",
            "restoreAfterGame": false, "installRoot": "relative/path"
        }));
        assert_eq!(next.close_action, "tray");
        assert_eq!(next.speed_limit, 0);
        assert!(!next.auto_start);
        assert!(!next.restore_after_game);
        assert_eq!(next.install_root, settings.install_root);

        let next = next.patched(&json!({ "closeAction": "quit", "speedLimit": 5 * 1024 * 1024, "reserved": ["test.soon", 3], "notifyOnline": ["demo"] }));
        next.save(dir.path()).unwrap();
        let reloaded = Settings::load(dir.path());
        assert_eq!(reloaded, next);
        assert_eq!(reloaded.reserved, vec!["test.soon".to_string()]);
        assert_eq!(reloaded.notify_online, vec!["demo".to_string()]);
    }
}
