# 启动器更新目录

`npm run release:launcher` 把签名后的安装包与 `latest.json` 写到这里，服务端据此响应
`GET /v1/launcher/update/{target}/{arch}/{current_version}`，并在 `/launcher/<文件名>` 提供安装包下载。

- `latest.json`：`{ version, notes, pub_date, platforms: { "windows-x86_64": { url: "<文件名>", signature } } }`
- `DJMLauncher_<版本>_x64-setup.exe` 与 `.sig`

没有 `latest.json` 时所有客户端都视为已是最新版本。也可以用 `LAUNCHER_UPDATE_DIR` 指定其他目录。
详见仓库 README「发布启动器新版本」。
