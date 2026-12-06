'use strict';

// 开发：先启动本机服务端（安装包限速 6 MB/s 以便观察下载过程），再启动 Tauri 客户端。
const { spawn } = require('node:child_process');
const { join } = require('node:path');

const root = join(__dirname, '..');
const server = spawn(process.execPath, [join(root, 'server', 'lobby-server.cjs')], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'inherit'],
  env: { LAUNCHER_PACKAGE_RATE: String(6 * 1024 * 1024), ...process.env },
});

let client = null;
server.stdout.on('data', (chunk) => {
  process.stdout.write(chunk);
  if (client || !String(chunk).includes('LISTENING')) return;
  client = spawn('npx', ['tauri', 'dev'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  client.on('exit', (code) => { server.kill(); process.exit(code ?? 0); });
});
server.on('exit', (code) => {
  if (!client) { console.error('服务端启动失败（端口 4173 可能已被占用）。'); process.exit(code ?? 1); }
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { client?.kill(signal); server.kill(signal); });
