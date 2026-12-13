//! 启动器自更新（tauri-plugin-updater，整包更新）。
//!
//! 更新地址在运行时由服务地址拼出（config/app.json 的 server.url，或 DJM_SERVER），
//! 不写在 tauri.conf.json 里。安装包由发布脚本用 ~/.dianjingmiao/updater.key 签名，
//! 客户端用 tauri.conf.json 中的公钥校验后才会运行。
//!
//! Windows 上更新由 NSIS 安装程序完成，装到当前用户的安装目录（%LOCALAPPDATA%\电警喵启动器）。
//! 免安装版（没有 uninstall.exe 的目录）不走 /UPDATE 模式，而是以普通的被动安装运行同一个安装包，
//! 这样会创建开始菜单与桌面快捷方式；之后这台电脑上就是安装版。两者的数据目录都由
//! identifier 决定（%APPDATA%\com.dianjingmiao.launcher），设置、登录状态与已安装游戏保持不变。

use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const PROGRESS_EVENT: &str = "launcher-update-progress";

#[derive(Default)]
pub struct LauncherUpdate {
    pending: Mutex<Option<Update>>,
    installing: Mutex<bool>,
}

/// 更新检查地址：<server>/v1/launcher/update/{{target}}/{{arch}}/{{current_version}}。
pub fn endpoint(server_url: &str) -> Result<url::Url, String> {
    let text = format!("{}/v1/launcher/update/{{{{target}}}}/{{{{arch}}}}/{{{{current_version}}}}", server_url.trim_end_matches('/'));
    url::Url::parse(&text).map_err(|_| "启动器服务地址无效。".to_string())
}

/// 免安装版：程序所在目录没有 NSIS 写入的 uninstall.exe。
pub fn is_portable() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| !dir.join("uninstall.exe").exists()))
        .unwrap_or(false)
}

fn describe(error: tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error as E;
    match error {
        E::InsecureTransportProtocol => "启动器更新服务需要 HTTPS 地址。".into(),
        E::Reqwest(_) | E::Network(_) => "无法连接启动器更新服务。".into(),
        E::Minisign(_) | E::Base64(_) | E::SignatureUtf8(_) | E::SignedVersionMismatch { .. } | E::MissingSignedVersion => {
            "更新包签名校验失败，已取消更新。".into()
        }
        other => format!("启动器更新失败：{other}"),
    }
}

impl LauncherUpdate {
    pub async fn check(&self, app: &AppHandle, server_url: &str) -> Result<Option<Value>, String> {
        let updater = app
            .updater_builder()
            .endpoints(vec![endpoint(server_url)?])
            .map_err(describe)?
            .timeout(Duration::from_secs(15))
            .configure_client(crate::net::configure)
            .build()
            .map_err(describe)?;
        let update = updater.check().await.map_err(describe)?;
        let info = update.as_ref().map(|u| {
            json!({
                "version": u.version,
                "currentVersion": u.current_version,
                "notes": u.body.clone().unwrap_or_default(),
                "date": u.date.map(|d| d.to_string()),
                "portable": cfg!(windows) && is_portable(),
            })
        });
        *self.pending.lock().unwrap() = update;
        Ok(info)
    }

    /// 下载（校验签名）并安装。Windows 上成功时不会返回：安装程序接管并在完成后重新启动启动器。
    pub async fn install(&self, app: &AppHandle, before_exit: impl Fn() + Send + Sync + 'static) -> Result<(), String> {
        {
            let mut installing = self.installing.lock().unwrap();
            if *installing {
                return Err("正在更新启动器。".into());
            }
            *installing = true;
        }
        let result = self.download_and_run(app, before_exit).await;
        *self.installing.lock().unwrap() = false;
        result
    }

    async fn download_and_run(&self, app: &AppHandle, before_exit: impl Fn() + Send + Sync + 'static) -> Result<(), String> {
        let update = self.pending.lock().unwrap().clone().ok_or("没有可用的启动器更新。")?;
        let mut downloaded = 0u64;
        let mut last = Instant::now() - Duration::from_secs(1);
        let progress = app.clone();
        // download 会用公钥校验签名（以及签名中记录的版本号），不通过则返回错误。
        let bytes = update
            .download(
                |chunk, total| {
                    downloaded += chunk as u64;
                    if last.elapsed() >= Duration::from_millis(120) || Some(downloaded) == total {
                        last = Instant::now();
                        let _ = progress.emit(PROGRESS_EVENT, (downloaded, total));
                    }
                },
                || {},
            )
            .await
            .map_err(describe)?;
        if cfg!(debug_assertions) {
            println!("[launcher-update] {} bytes downloaded, signature verified", bytes.len());
        }
        run_installer(&update, bytes, before_exit)
    }
}

#[cfg(windows)]
fn run_installer(update: &Update, bytes: Vec<u8>, before_exit: impl Fn()) -> Result<(), String> {
    if !is_portable() {
        before_exit();
        // 以 /P /UPDATE /R 运行 NSIS 安装程序后退出当前进程。
        return update.install(bytes).map_err(describe);
    }
    // 免安装版：普通被动安装（创建快捷方式），完成后由安装程序启动安装版。
    let dir = std::env::temp_dir().join(format!("dianjingmiao-launcher-update-{}", update.version));
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法保存更新包：{e}"))?;
    let setup = dir.join("DJMLauncher-setup.exe");
    std::fs::write(&setup, &bytes).map_err(|e| format!("无法保存更新包：{e}"))?;
    std::process::Command::new(&setup).args(["/P", "/R"]).spawn().map_err(|e| format!("无法运行安装程序：{e}"))?;
    before_exit();
    std::process::exit(0);
}

#[cfg(not(windows))]
fn run_installer(_update: &Update, _bytes: Vec<u8>, _before_exit: impl Fn()) -> Result<(), String> {
    // 启动器只发布 Windows 版；其他平台（开发调试）只验证到下载与签名校验为止。
    Err("当前平台不支持自动安装启动器更新。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_keeps_updater_placeholders() {
        let url = endpoint("http://127.0.0.1:4173/").unwrap();
        // url::Url 会把 {{ }} 编码为 %7B%7B %7D%7D，插件对两种写法都会替换。
        let text = url.as_str().replace("%7B", "{").replace("%7D", "}");
        assert_eq!(text, "http://127.0.0.1:4173/v1/launcher/update/{{target}}/{{arch}}/{{current_version}}");
        assert!(endpoint("not a url").is_err());
    }
}
