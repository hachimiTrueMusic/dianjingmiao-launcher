'use strict';

// 服务器管理命令（在服务器上以服务用户运行）：
//   node server/admin.cjs add-developer <名称> [--max-games 50]   生成发布密钥（只显示这一次）
//   node server/admin.cjs remove-developer <名称>                吊销发布密钥（已发布的游戏保留）
//   node server/admin.cjs grant <名称> <游戏ID>                    允许该密钥为平台游戏上报房间（例如 glorton 的联机服务器）
//   node server/admin.cjs list                                   列出开发者与游戏
// 数据目录取 LAUNCHER_DATA（默认 .data/），与服务端一致。
const { existsSync, readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createDevStore } = require('./dev-store.cjs');

const dataDir = process.env.LAUNCHER_DATA || join(__dirname, '..', '.data');
const [command, name] = process.argv.slice(2);
const option = (flag) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : undefined; };
const store = createDevStore({ dataDir });

if (command === 'add-developer' && name) {
  const token = store.addDeveloper(name, { maxGames: Number(option('--max-games') ?? 50) });
  console.log(`开发者：${name}\n发布密钥：${token}\n（密钥只显示这一次，服务器只保存它的哈希）`);
} else if (command === 'remove-developer' && name) {
  store.removeDeveloper(name);
  console.log(`已吊销 ${name} 的发布密钥。`);
} else if (command === 'grant' && name && process.argv[4]) {
  store.grant(name, process.argv[4]);
  console.log(`已允许 ${name} 为 ${process.argv[4]} 上报房间。`);
} else if (command === 'list') {
  const file = join(dataDir, 'dev', 'developers.json');
  const developers = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  const gamesDir = join(dataDir, 'dev', 'games');
  const games = readdirSync(gamesDir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(gamesDir, f), 'utf8')));
  for (const d of developers) {
    console.log(`${d.name}（最多 ${d.maxGames} 个游戏，${d.createdAt.slice(0, 10)} 创建${d.grants?.length ? `，可上报房间：${d.grants.join('、')}` : ''}）`);
    for (const g of games.filter((g) => g.owner === d.name)) {
      console.log(`  ${g.id}  ${g.catalog?.name ?? '(无条目)'}  ${g.release ? `v${g.release.version}，${g.release.files.length} 个文件` : '未发布版本'}${g.catalog?.hidden ? '  [隐藏]' : ''}`);
    }
  }
} else {
  console.log('用法：node server/admin.cjs add-developer <名称> [--max-games 50] | remove-developer <名称> | grant <名称> <游戏ID> | list');
  process.exitCode = 1;
}
