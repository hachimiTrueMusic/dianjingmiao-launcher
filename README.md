# 电警喵启动器

桌面游戏启动器：游戏库、下载 / 更新 / 校验修复 / 卸载、启动游戏、统一账号（游戏通过登录票据使用）、组队大厅（游戏服务器上报房间，一键加入）。
启动器不内置任何游戏：所有游戏（包括平台自己的）都由开发者用发布密钥和 `djm-publish` 工具上架、发版，账号与组队大厅的接入方式也相同，见 [`docs/开发者接入文档.md`](docs/开发者接入文档.md)。

**正式服务端**：`https://djm.pheobe.net:9443`（客户端默认连接它）。游戏、商店图片、启动器更新都由它提供下载；游戏的联机流量走各游戏自己的服务器。
**仅支持 Windows 10/11 x64。** 客户端基于 Tauri 2（Rust 后台 + 系统自带的 WebView2），exe 约 6.6 MB，安装包约 2.8 MB。
界面布局对齐主流游戏启动器：窄侧栏 + 全幅主视觉 + 活动横幅与资讯 + 右下角「开始游戏」+ 游戏选择墙 + 分栏设置弹窗。

## 环境

- 运行：Windows 10/11 x64，WebView2（系统自带；安装包会在缺失时自动下载），服务端需要 Node 24+
- 构建：可在 Windows 本机（Rust + MSVC Build Tools）或在 macOS 上交叉编译：
  `brew install rustup nsis llvm`，`rustup target add x86_64-pc-windows-msvc`，`cargo install --locked cargo-xwin`，
  然后在 PATH 中加入 `/opt/homebrew/opt/rustup/bin`、`~/.cargo/bin`、`/opt/homebrew/opt/llvm/bin` 再执行 `npm run build`
- 开发机上的 `npm run dev` / `npm test` 仅用于开发调试，不是受支持的发布平台

## 运行

```bash
npm install
npm run dev        # 启动本机服务端（127.0.0.1:4173）+ 客户端
npm test           # 服务端测试 + Rust 测试（安装、续传、修复、卸载、设置）
npm run build      # 构建 Windows exe 与安装包（src-tauri/target/x86_64-pc-windows-msvc/release/），并用 ~/.dianjingmiao/updater.key 生成更新签名 .sig
npm run server     # 只运行服务端；npm run server:lan 供局域网共用
npm run version:launcher -- 1.0.1   # 统一修改启动器版本号
npm run release:launcher -- --notes "…"   # 构建、签名并发布启动器新版本（见下文）
```

客户端连接的服务地址写在 `config/app.json`（`server.url`，编译进程序），也可用环境变量 `DJM_SERVER` 覆盖。
深度链接参数：`--game=<游戏ID>`、`dianjingmiao://game/<游戏ID>`（已运行时由单实例转交给现有窗口）。

## 目录

| 路径 | 作用 |
|---|---|
| `src-tauri/src/lib.rs` | 客户端主体：单实例、无边框窗口、托盘、关闭行为、启动游戏、大厅代理、登录口令、命令接口 |
| `src-tauri/src/installer.rs` | 安装管理：断点续传、限速、逐文件 SHA-256、增量更新、校验修复、卸载 |
| `src-tauri/src/settings.rs` | 分发配置 `config/app.json` + 用户设置 `settings.json` |
| `src-tauri/src/cloud_save.rs` | 云存档：存档范围、指纹、DJMSAVE1 归档、用云端存档替换本地（先备份）、北京时间、`/v1/me/saves` 接口 |
| `src-tauri/src/save_api.rs` | 游戏存档接口：本机 `127.0.0.1` 上的 HTTP 接口（`DJM_SAVE_API` + 每次启动的 `DJM_SAVE_TOKEN`），游戏写完存档后请求上传 |
| `src-tauri/src/launcher_update.rs` | 启动器自更新（`tauri-plugin-updater`），更新地址由服务地址在运行时拼出 |
| `src-tauri/capabilities/` | 权限：主窗口只开放自定义命令与拖动；游戏窗口没有任何权限 |
| `ui/` | 启动器界面；`ui/bridge.js` 是界面调用后台的唯一入口 |
| `server/` | 服务端（不随客户端分发）：统一账号与登录票据（`lobby.cjs`、`tickets.cjs`）、组队大厅与实时房间（`live-rooms.cjs`）、云存档（`cloud-saves.cjs`）、开发者发布与游戏目录、安装包清单与下载（`dev-store.cjs`，支持 Range）、管理命令（`admin.cjs`）、启动器更新 |
| `tools/djm-publish.cjs` | 开发者发布工具（单文件，线上地址 `/tools/djm-publish.cjs`） |
| `deploy/` | 服务端的 systemd 单元 |
| `server/launcher-update/` | 启动器更新目录：`latest.json` + 签名的安装包，由 `npm run release:launcher` 写入 |
| `scripts/` | `dev.cjs`、`release-launcher.cjs`（发布启动器）、`set-launcher-version.cjs`（改版本号）、`minisign-verify.cjs`（校验更新签名） |
| `docs/` | 开发者接入文档（对外，线上 /tools/guide.md）、玩家使用说明 |
| `spec/` | 服务端接口规范 `openapi.yaml` |
| `docs/使用说明.md` | 给玩家的安装与更新说明 |

## 架构要点

| 功能 | 实现 |
|---|---|
| 单实例 | `tauri-plugin-single-instance`，第二个实例把参数转交给已运行实例 |
| 配置 | `config/app.json` 校验必需字段；每个游戏目录写入 `config.ini`（版本、程序名、参数） |
| 安装清单 | `GET /v1/games/{id}/package` 驱动安装、更新、校验；清单来自开发者发布的版本，文件按 SHA-256 内容寻址 |
| 下载 | 逐文件下载 + SHA-256 比对，只下载变化文件；`.part` 断点续传、限速 |
| 路径安全 | 安装、卸载、启动、读取游戏文件前均校验路径在安装目录内；只处理带 `.launcher` 记录的目录，卸载时保留游戏自己生成的文件 |
| 云存档（进阶） | 版本声明 `saves` → 安装时写入 `.launcher/saves.json`；游戏通过本机存档接口请求上传（或声明 `upload: exit` 在退出后上传），启动器合并请求并遵守冷却；启动前比对指纹，云端被其他设备更新过时让玩家按北京时间选择；上传带 `base` 指纹，多设备冲突时服务端 409；上限 32 MB、60 秒一次、每天 60 次（429）；服务端 `server/cloud-saves.cjs` 存于 `<数据目录>/saves/<玩家ID>/<游戏ID>/`，保留 3 份 |
| 启动游戏 | 原生程序用 `Command::spawn`（附带清单中的 `args`）；网页游戏在独立窗口经 `djm-game://` 协议只读本游戏目录；游戏退出后按设置弹回启动器 |

## 开发调试

- 调试版本支持 `DJM_DATA_DIR=<目录>` 使用独立数据目录。
- `DJM_SCRIPT=<js 文件>`：界面加载后执行脚本，脚本可调用 `window.__TAURI__.core.invoke('debug_log', { message })` 输出到终端，用于自动化走查界面流程（仅调试版本）。
- 服务端 `LAUNCHER_DATA=<目录>` 指定数据目录（默认 `.data/`，本机测试游戏用 `node server/admin.cjs add-developer` 建密钥后用发布工具发布）；`LAUNCHER_UPDATE_DIR=<目录>` 指定启动器更新目录；`LAUNCHER_PUBLIC_URL=<地址>` 指定更新包下载地址使用的公开地址（默认取请求的 Host，经反向代理时需要设置）；`LAUNCHER_LOG=1` 打印每个请求；`LAUNCHER_PACKAGE_RATE=<字节/秒>` 限制安装包下载速度（`npm run dev` 默认 6 MB/s，便于观察下载过程）。

## 服务端部署

```bash
DJM_DEPLOY_HOST=<ssh 主机> sh scripts/deploy-server.sh   # 跑服务端测试 → 上传 server/ tools/ deploy/ 到 /opt/djm → 重启 djm-server
```

服务器上以 systemd 运行（`deploy/djm-server.service`，系统用户 `djm`，Node 24 在 `/opt/node`）。数据目录 `/var/lib/djm`：
`lobby.sqlite`（账号与招募）、`ticket-key.pem`（登录票据签名私钥，丢失后已发出的票据失效、游戏服务器需更新公钥）、`dev/`（开发者、游戏、文件）、`launcher-update/`、`tls/`（证书与私钥）。

开发者管理（在服务器上，以 `djm` 用户、`LAUNCHER_DATA=/var/lib/djm` 运行）：

```bash
node server/admin.cjs add-developer <名称>      # 生成发布密钥（只显示一次，服务器只存哈希）
node server/admin.cjs list
node server/admin.cjs remove-developer <名称>   # 吊销密钥
```

游戏目录：客户端不内置游戏，启动后从 `GET /v1/catalog` 取目录（开发者发布的游戏），连同图片缓存在
`%APPDATA%\com.dianjingmiao.launcher\catalog\`，离线时用缓存。目录内容来自第三方，客户端只保留界面用到的字段并逐项校验（`src-tauri/src/catalog.rs`）。

## 启动器自更新

启动器启动约 4 秒后在后台检查一次更新，也可以在「设置 → 关于」中点「检查启动器更新」。
有新版本时右上角弹出提示（「立即更新」/「稍后」）；游戏正在下载或运行时不弹出，只在标题栏显示「有新版本」标记。
「立即更新」下载安装包并用内置公钥校验签名，然后运行 NSIS 安装程序（被动模式，只显示进度条），安装完成后自动重新启动。
自动检查失败（离线、服务不可用）时不提示；手动检查时显示简短的错误信息。

- 检查地址：`<server.url>/v1/launcher/update/{target}/{arch}/{current_version}`，`server.url` 来自 `config/app.json`，`DJM_SERVER` 同样生效。
- **服务地址必须是 HTTPS**：`tauri-plugin-updater` 在正式版本中拒绝 `http://` 更新地址（手动检查会提示「启动器更新服务需要 HTTPS 地址」）。
  如果服务端只能用 HTTP，可以在 `src-tauri/tauri.conf.json` 的 `plugins.updater` 中加入 `"dangerousInsecureTransportProtocol": true`：
  安装包仍有签名校验（`requireSignedVersion` 还会拒绝用旧版本冒充新版本），但更新说明与是否有更新的信息可被网络中间人篡改或拦截。这一项需要你自行决定。
- 安装位置：安装版在 `%LOCALAPPDATA%\电警喵启动器\`。数据目录（设置、安装记录、游戏默认安装位置）在 `%APPDATA%\com.dianjingmiao.launcher\`，
  登录口令在 Windows 凭据管理器中，三者都只与 identifier 有关，安装版与免安装版共用。
- **免安装版**（直接运行 `DJMLauncher.exe`，所在目录没有 `uninstall.exe`）：更新时以普通被动安装运行同一个安装包，
  安装到上面的安装目录并创建桌面与开始菜单快捷方式，随后启动安装版。原来的 `DJMLauncher.exe` 不会被修改，之后请删除它、改用快捷方式；
  否则再次运行旧的免安装版时还会提示更新。推荐一开始就用安装包（`DJMLauncher_<版本>_x64-setup.exe`）安装。

## 发布启动器新版本

签名私钥在 `~/.dianjingmiao/updater.key`（权限 600，密码为空；如设置了密码，写在 `~/.dianjingmiao/updater.password`，权限 600），
公钥在 `~/.dianjingmiao/updater.key.pub`，并已写入 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。私钥不在仓库中，请自行备份。
**私钥丢失后，已经安装的启动器将无法再自动更新**（只能让玩家手动下载安装新版本，新版本中换成新公钥）。

```bash
# 1. 统一修改版本号（tauri.conf.json、package.json、Cargo.toml）
npm run version:launcher -- 1.0.1

# 2. 构建、签名并写入 server/launcher-update/（版本号不高于已发布版本时会拒绝）
npm run release:launcher -- --notes "修复了……"
#    或：npm run release:launcher -- --notes-file notes.md
#    输出到其他目录：--out <目录>（默认 LAUNCHER_UPDATE_DIR 或 server/launcher-update/）

# 3. 让服务端提供新版本
#    上传到服务器（先传安装包，最后换 latest.json），无需重启服务：
DJM_DEPLOY_HOST=<ssh 主机> sh scripts/upload-launcher-update.sh
```

发布脚本会用 `tauri.conf.json` 中的公钥校验生成的签名，确认私钥与公钥匹配后才写入 `latest.json`。
也可以手动校验：`node scripts/minisign-verify.cjs <安装包> <安装包.sig>`。旧版本的安装包不会自动删除，可按需清理。

## 说明

- 不再有占位游戏和演示数据；没有真实在线人数时显示「—」。
- 尚未包含：代码签名（Windows Authenticode；与上面的更新签名无关）。

## 许可证

[MIT](LICENSE)
