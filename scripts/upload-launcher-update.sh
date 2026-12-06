#!/bin/sh
# 把 server/launcher-update/ 中最新的启动器版本上传到服务器（release:launcher 之后运行）。
# 先传安装包与签名，最后传 latest.json，保证玩家看到新版本时安装包已经就位。
set -e
cd "$(dirname "$0")/../server/launcher-update"
HOST=${DJM_DEPLOY_HOST:?请设置 DJM_DEPLOY_HOST（服务器的 ssh 主机）}
VERSION=$(node -p 'require("./latest.json").version')
SETUP="DJMLauncher_${VERSION}_x64-setup.exe"
[ -f "$SETUP" ] && [ -f "$SETUP.sig" ] || { echo "缺少 $SETUP 或签名，先运行 npm run release:launcher"; exit 1; }
DEST=/var/lib/djm/launcher-update
scp -q "$SETUP" "$SETUP.sig" "$HOST:$DEST/"
scp -q latest.json "$HOST:$DEST/latest.json.new"
ssh "$HOST" "cd $DEST && chown djm:djm '$SETUP' '$SETUP.sig' latest.json.new && mv latest.json.new latest.json"
curl -s -o /dev/null -w "已发布启动器 ${VERSION}（旧版本检查更新返回 %{http_code}，200 表示有更新）\n" "https://djm.pheobe.net:9443/v1/launcher/update/windows/x86_64/0.0.1"
