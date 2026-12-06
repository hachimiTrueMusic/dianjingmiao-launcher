#!/bin/sh
# 把启动器服务端部署到服务器（ssh 主机由 DJM_DEPLOY_HOST 指定）并重启。数据（/var/lib/djm）不受影响。
#   sh scripts/deploy-server.sh
set -e
cd "$(dirname "$0")/.."
HOST=${DJM_DEPLOY_HOST:?请设置 DJM_DEPLOY_HOST（服务器的 ssh 主机）}
node --test test/server.test.cjs >/dev/null
# 服务器上没有 rsync：打包上传到新目录后整体替换。
COPYFILE_DISABLE=1 tar -c --exclude='server/launcher-update' --exclude='.DS_Store' server shared tools deploy docs/开发者接入文档.md \
  | ssh "$HOST" 'set -e; rm -rf /opt/djm.new; mkdir /opt/djm.new; tar -x --no-same-owner -C /opt/djm.new; rm -rf /opt/djm.old; [ -d /opt/djm ] && mv /opt/djm /opt/djm.old; mv /opt/djm.new /opt/djm'
ssh "$HOST" 'set -e
install -m 644 /opt/djm/deploy/djm-server.service /etc/systemd/system/djm-server.service
install -d -o djm -g djm -m 750 /var/lib/djm/launcher-update
systemctl daemon-reload
systemctl enable --quiet djm-server
systemctl restart djm-server
sleep 2
systemctl is-active djm-server
curl -sf -o /dev/null -w "catalog %{http_code}\n" https://djm.pheobe.net:9443/v1/catalog'
