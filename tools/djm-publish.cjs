#!/usr/bin/env node
'use strict';

// 电警喵启动器 · 开发者发布工具（单文件，只需要 Node.js 22.15 或更高版本）。
//
//   node djm-publish.cjs init                       在当前目录生成 djm.json 模板
//   node djm-publish.cjs store                      上传商店图文（名称、图片、横幅、公告）
//   node djm-publish.cjs release 1.2.0 [--notes 修复了…] [--dry-run]
//                                                   上传构建目录并发布新版本（只上传有变化的文件和合包）
//   node djm-publish.cjs status                     查看已发布的游戏和版本
//
// 自己的下载源（可选）：djm.json 中的 download，玩家从你的服务器 / CDN 下载，平台只保存文件清单。
//   { "base": "https://cdn.example.com/my-game/", "mode": "packs" }   合包（推荐）：release 把合包和大文件按 sha256
//       命名导出到 exportDir（默认 djm-export/），把其中的文件上传到 base 下再运行一次 release
//   { "base": "https://cdn.example.com/my-game/1.2.0/", "mode": "files" }  按路径：把构建目录原样上传到 base 下
//   "upload": true 时同时上传到平台，你的下载源出问题时启动器改从平台下载。
// 发布密钥：环境变量 DJM_TOKEN，或 djm.json 旁边的 .djm-token 文件（不要提交到代码仓库）。
// 说明文档：docs/开发者接入文档.md
const { createHash } = require('node:crypto');
const { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const zlib = require('node:zlib');
const http = require('node:http');
const https = require('node:https');
const { dirname, join, relative, resolve, sep } = require('node:path');

const CONFIG = resolve('djm.json');
const DEFAULT_SERVER = 'https://djm.pheobe.net:9443';

function die(message) {
  console.error(`错误：${message}`);
  process.exit(1);
}

function loadConfig() {
  if (!existsSync(CONFIG)) die('当前目录没有 djm.json，先运行 node djm-publish.cjs init');
  const config = JSON.parse(readFileSync(CONFIG, 'utf8'));
  if (!config.game) die('djm.json 缺少 game（游戏 ID）');
  const tokenFile = join(dirname(CONFIG), '.djm-token');
  const token = process.env.DJM_TOKEN || (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '');
  if (!token) die('没有发布密钥：设置环境变量 DJM_TOKEN，或把密钥写入 djm.json 旁边的 .djm-token 文件');
  return { ...config, server: (config.server || DEFAULT_SERVER).replace(/\/$/, ''), token };
}

// HTTP 请求。body 可以是对象（JSON）或 { file, size }（流式上传）。
// 复用连接：服务器较远时，每个请求重新握手比传输本身还慢。
const agents = { 'http:': new http.Agent({ keepAlive: true }), 'https:': new https.Agent({ keepAlive: true }) };

function request(config, method, path, body) {
  const url = new URL(config.server + path);
  const lib = url.protocol === 'https:' ? https : http;
  const headers = { Authorization: `Bearer ${config.token}` };
  let payload = null;
  if (body && body.file) {
    headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Length'] = body.size;
  } else if (body) {
    payload = Buffer.from(JSON.stringify(body));
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((done, reject) => {
    const req = lib.request(url, { method, headers, timeout: 120_000, agent: agents[url.protocol] }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = { message: text }; }
        if (res.statusCode >= 400) reject(Object.assign(new Error(data?.message || `HTTP ${res.statusCode}`), { status: res.statusCode }));
        else done(data);
      });
    });
    req.on('timeout', () => req.destroy(new Error('连接超时')));
    req.on('error', reject);
    if (body && body.file) createReadStream(body.file).on('error', reject).pipe(req);
    else req.end(payload);
  });
}

function hashFile(path) {
  return new Promise((done, reject) => {
    const hash = createHash('sha256');
    createReadStream(path).on('data', (c) => hash.update(c)).on('end', () => done(hash.digest('hex'))).on('error', reject);
  });
}

function excluded(rel, patterns) {
  return patterns.some((pattern) => {
    if (pattern.includes('*')) {
      const regex = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
      return regex.test(rel) || regex.test(rel.split('/').pop());
    }
    return rel === pattern || rel.startsWith(`${pattern}/`);
  });
}

function listFiles(root, patterns) {
  const out = [];
  (function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db' || excluded(rel, patterns)) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push({ path: rel, full });
    }
  })(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;

// 上传服务器上还没有的文件（并发 3，每个文件最多重试 3 次）。
async function upload(config, files) {
  const { missing } = await request(config, 'POST', '/v1/dev/missing', { files: files.map(({ sha256, size }) => ({ sha256, size })) });
  const need = new Set(missing);
  const queue = files.filter((f) => need.has(f.sha256)).filter((f, i, all) => all.findIndex((g) => g.sha256 === f.sha256) === i);
  const total = queue.reduce((n, f) => n + f.size, 0);
  console.log(`需要上传 ${queue.length} 个文件（${mb(total)}），其余 ${files.length - queue.length} 个服务器上已有。`);
  let sent = 0;
  let index = 0;
  await Promise.all([0, 1, 2].map(async () => {
    while (index < queue.length) {
      const file = queue[index++];
      for (let attempt = 1; ; attempt++) {
        try {
          await request(config, 'PUT', `/v1/dev/blobs/${file.sha256}`, { file: file.full, size: file.size });
          break;
        } catch (error) {
          if (attempt >= 3 || (error.status && error.status < 500 && error.status !== 408)) die(`上传 ${file.path} 失败：${error.message}`);
          console.log(`  ${file.path} 上传失败（${error.message}），重试…`);
        }
      }
      sent += file.size;
      console.log(`  [${mb(sent)} / ${mb(total)}] ${file.path}`);
    }
  }));
}

// 合包：小文件按路径顺序逐个写进包（文本等可压缩的内容用 zstd 单独压缩），启动器一次下载一整段，
// 不再为每个小文件跑一次网络往返。包的边界主要由路径决定（路径哈希命中且包已够大时切开），
// 所以增删改几个文件只影响它们所在的包，更新时其余的包不用重新下载。
const PACK = {
  fileMax: 1024 ** 2,          // 小于 1 MB 的文件进合包，更大的单独下载
  min: 4 * 1024 ** 2,          // 包内原始内容至少 4 MB 才按路径哈希切开
  max: 16 * 1024 ** 2,         // 最多 16 MB
  level: 10,
  stored: /\.(webp|png|jpe?g|gif|avif|m4a|mp3|ogg|opus|aac|flac|mp4|webm|mkv|avi|woff2?|zip|gz|7z|rar|xz|zst|br|bz2|cab|pak|bk2|bik|usm|awb|acb)$/i,
};

function boundary(path) {
  return createHash('sha256').update(path).digest()[0] % 16 === 0;
}

// 生成合包写入 dir；返回 { packs: [{ sha256, size, full }], entries: Map(sha256 → { pack, offset, length, encoding }) }。
async function buildPacks(files, dir) {
  if (typeof zlib.zstdCompressSync !== 'function') die('生成合包需要 Node.js 22.15 或更高版本');
  const seen = new Set();
  const unique = files.filter((f) => f.size < PACK.fileMax && !seen.has(f.sha256) && seen.add(f.sha256));
  const packs = [];
  const entries = new Map();
  let chunks = [];
  let pending = [];
  let offset = 0;
  let raw = 0;
  const flush = () => {
    if (!chunks.length) return;
    const data = Buffer.concat(chunks);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const full = join(dir, sha256);
    writeFileSync(full, data);
    packs.push({ sha256, size: data.length, full });
    for (const e of pending) entries.set(e.sha256, { pack: sha256, offset: e.offset, length: e.length, ...(e.encoding ? { encoding: e.encoding } : {}) });
    chunks = [];
    pending = [];
    offset = 0;
    raw = 0;
  };
  for (const file of unique) {
    const content = readFileSync(file.full);
    let data = content;
    let encoding;
    if (!PACK.stored.test(file.path) && content.length >= 64) {
      const packed = zlib.zstdCompressSync(content, { params: { [zlib.constants.ZSTD_c_compressionLevel]: PACK.level } });
      if (packed.length < content.length * 0.95) { data = packed; encoding = 'zstd'; }
    }
    chunks.push(data);
    pending.push({ sha256: file.sha256, offset, length: data.length, encoding });
    offset += data.length;
    raw += content.length;
    if (raw >= PACK.max || (raw >= PACK.min && boundary(file.path))) flush();
  }
  flush();
  return { packs, entries };
}

async function hashAll(entries) {
  const out = [];
  for (const entry of entries) {
    out.push({ ...entry, size: statSync(entry.full).size, sha256: await hashFile(entry.full) });
  }
  return out;
}

async function cmdStore() {
  const config = loadConfig();
  const store = config.store;
  if (!store) die('djm.json 缺少 store（商店图文）');
  const base = dirname(CONFIG);
  const images = new Map();
  const imagePath = (value) => {
    if (!value) return undefined;
    const full = resolve(base, value);
    if (!existsSync(full)) die(`找不到图片 ${value}`);
    images.set(full, null);
    return full;
  };
  const entry = {
    ...store,
    artwork: imagePath(store.artwork),
    thumb: imagePath(store.thumb),
    banners: (store.banners ?? []).map((b) => ({ ...b, image: imagePath(b.image) })),
  };
  const hashed = await hashAll([...images.keys()].map((full) => ({ path: relative(base, full), full })));
  await upload(config, hashed);
  const sha = (full) => full && hashed.find((h) => h.full === full).sha256;
  entry.artwork = sha(entry.artwork);
  entry.thumb = sha(entry.thumb);
  entry.banners = entry.banners.map((b) => ({ ...b, image: sha(b.image) }));
  const result = await request(config, 'PUT', `/v1/dev/games/${encodeURIComponent(config.game)}/catalog`, entry);
  console.log(`商店条目已更新：${result.name}（${result.status === 'released' ? '已上架' : '还没有发布版本，显示为「即将推出」'}）`);
  console.log('启动器下次打开时会显示新内容。');
}

async function cmdRelease(version, notes, dryRun) {
  const config = loadConfig();
  if (!/^\d+(\.\d+){0,3}$/.test(version ?? '')) die('用法：node djm-publish.cjs release 1.2.0 [--notes 更新说明]');
  if (!config.exe) die('djm.json 缺少 exe（启动程序，相对构建目录的路径）');
  const root = resolve(dirname(CONFIG), config.build || 'build');
  if (!existsSync(root)) die(`构建目录不存在：${root}`);
  const entries = listFiles(root, config.exclude ?? []);
  if (!entries.some((e) => e.path === config.exe)) die(`构建目录中没有 ${config.exe}`);
  console.log(`正在计算 ${entries.length} 个文件的哈希…`);
  const files = await hashAll(entries);
  console.log(`版本 ${version}：${files.length} 个文件，共 ${mb(files.reduce((n, f) => n + f.size, 0))}，启动 ${config.exe} ${(config.args ?? []).join(' ')}`);
  if (config.saves) {
    const when = config.saves.upload === 'exit' ? '游戏退出后上传' : '游戏请求 DJM_SAVE_API 时上传';
    console.log(`云存档：${config.saves.root}${config.saves.include?.length ? `（包含 ${config.saves.include.join('、')}）` : ''}，${when}`);
  }
  const download = config.download ? { base: String(config.download.base ?? ''), mode: config.download.mode ?? 'packs', upload: config.download.upload === true } : null;
  if (download) {
    if (!/^https?:\/\/[^?#]+$/.test(download.base)) die('download.base 必须是 http(s) 地址（不带 ? 和 #）');
    if (!download.base.endsWith('/')) download.base += '/';
    if (!['files', 'packs'].includes(download.mode)) die('download.mode 只能是 files 或 packs');
    console.log(`下载源：${download.base}（${download.mode === 'files' ? '按路径' : '合包'}${download.upload ? '，同时上传到平台作为备用' : '，不上传到平台'}）`);
  }
  if (download?.mode === 'files') return releaseFiles(config, version, notes, dryRun, files, download);
  // 合包：有自己的下载源时导出到 exportDir 供上传，否则用临时目录。
  const exportDir = download ? resolve(dirname(CONFIG), config.download.exportDir || 'djm-export') : null;
  if (exportDir) {
    rmSync(exportDir, { recursive: true, force: true });
    mkdirSync(exportDir, { recursive: true });
  }
  const dir = exportDir ?? mkdtempSync(join(tmpdir(), 'djm-packs-'));
  try {
    const { packs, entries } = await buildPacks(files, dir);
    const loose = files.filter((f) => !entries.has(f.sha256));
    const packed = files.length - loose.length;
    console.log(`合包：${packed} 个小文件 → ${packs.length} 个包（${mb(packs.reduce((n, p) => n + p.size, 0))}），另有 ${loose.length} 个文件单独下载。`);
    if (dryRun) {
      for (const f of files) console.log(`  ${f.path}  ${f.size}${entries.has(f.sha256) ? `  [包 ${entries.get(f.sha256).pack.slice(0, 8)}]` : ''}`);
      console.log('（--dry-run：没有上传）');
      return;
    }
    const objects = [...new Map(loose.map((f) => [f.sha256, f])).values(), ...packs.map((p) => ({ ...p, path: `合包 ${p.sha256.slice(0, 12)}` }))];
    if (download) {
      for (const f of loose) copyFileSync(f.full, join(dir, f.sha256));
      const missing = await probe(objects.map((o) => ({ ...o, url: download.base + o.sha256 })));
      if (missing.length) {
        const bytes = missing.reduce((n, o) => n + o.size, 0);
        die(`下载源上还缺 ${missing.length} 个文件（${mb(bytes)}），例如 ${missing[0].url}。
已导出到 ${dir}（${objects.length} 个文件，按 sha256 命名）：把其中的文件上传到 ${download.base} 下，然后重新运行 release。`);
      }
      console.log(`下载源上 ${objects.length} 个文件已齐全。`);
    }
    if (!download || download.upload) await upload(config, objects);
    const result = await request(config, 'POST', `/v1/dev/games/${encodeURIComponent(config.game)}/releases`, {
      version, exe: config.exe, args: config.args ?? [], notes,
      ...(config.saves ? { saves: config.saves } : {}),
      ...(download ? { download: { base: download.base, mode: 'packs' } } : {}),
      packs: packs.map(({ sha256, size }) => ({ sha256, size })),
      files: files.map(({ path, size, sha256 }) => ({ path, size, sha256, ...entries.get(sha256) })),
    });
    finishRelease(result);
  } finally {
    if (!exportDir) rmSync(dir, { recursive: true, force: true });
  }
}

// 按路径的下载源：构建目录原样放在 download.base 下。检查启动程序和抽样的文件已上传，然后发布清单。
async function releaseFiles(config, version, notes, dryRun, files, download) {
  const url = (f) => download.base + f.path.split('/').map(encodeURIComponent).join('/');
  if (dryRun) {
    for (const f of files) console.log(`  ${f.path}  ${f.size}  ${url(f)}`);
    console.log('（--dry-run：没有上传）');
    return;
  }
  const sample = [files.find((f) => f.path === config.exe), ...files.filter((f) => f.path !== config.exe).sort(() => Math.random() - 0.5).slice(0, 30)];
  const missing = await probe(sample.map((f) => ({ ...f, url: url(f) })));
  if (missing.length) die(`下载源上取不到 ${missing.length} 个抽查的文件，例如 ${missing[0].url}。请先把构建目录上传到 ${download.base} 下。`);
  if (download.upload) await upload(config, [...new Map(files.map((f) => [f.sha256, f])).values()]);
  const result = await request(config, 'POST', `/v1/dev/games/${encodeURIComponent(config.game)}/releases`, {
    version, exe: config.exe, args: config.args ?? [], notes,
    ...(config.saves ? { saves: config.saves } : {}),
    download: { base: download.base, mode: 'files' },
    files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
  });
  finishRelease(result);
}

// 检查下载源上的文件是否存在且大小一致（请求第一个字节）；返回缺少的。
async function probe(objects) {
  const missing = [];
  let index = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (index < objects.length) {
      const o = objects[index++];
      try {
        const res = await fetch(o.url, { headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(30_000) });
        const total = res.status === 206 ? Number(res.headers.get('content-range')?.split('/')[1]) : Number(res.headers.get('content-length'));
        await res.body?.cancel();
        if (!res.ok || (o.size > 0 && total !== o.size)) missing.push(o);
      } catch {
        missing.push(o);
      }
    }
  }));
  return missing;
}

function finishRelease(result) {
  console.log(`已发布 ${result.gameId} ${result.version}（${result.files} 个文件${result.cloudSave ? '，已开启云存档' : ''}）。玩家打开启动器或点「开始游戏」时会提示更新。`);
  if (result.download) console.log(`玩家从 ${result.download} 下载${result.fallback ? '，失败时改从平台下载' : '（平台上没有备用副本）'}。`);
  if (!result.listed) console.log('提示：还没有商店条目，玩家看不到这个游戏。运行 node djm-publish.cjs store 上传。');
}

async function cmdStatus() {
  const config = loadConfig();
  const me = await request(config, 'GET', '/v1/dev/me');
  console.log(`开发者：${me.developer}`);
  if (!me.games.length) console.log('还没有游戏。');
  for (const g of me.games) {
    console.log(`  ${g.id}  ${g.version ? `v${g.version}（${g.publishedAt.slice(0, 16).replace('T', ' ')} UTC）` : '未发布版本'}  ${g.listed ? '已在商店显示' : '未在商店显示'}${g.cloudSave ? '  云存档' : ''}${g.download ? `  下载源 ${g.download}` : ''}`);
  }
}

function cmdInit() {
  if (existsSync(CONFIG)) die('djm.json 已存在');
  writeFileSync(CONFIG, `${JSON.stringify({
    server: DEFAULT_SERVER,
    game: 'my-game',
    build: 'build',
    exe: 'MyGame.exe',
    args: [],
    exclude: ['*.pdb', 'saves'],
    store: {
      name: '我的游戏',
      nameEn: 'MY GAME',
      slogan: ['一句话标语', '第二句'],
      description: '游戏选择墙里显示的简介。',
      genre: '动作',
      color: '#f0b428',
      artwork: 'store/artwork.webp',
      thumb: 'store/thumb.png',
      banners: [{ title: '1.0 正式上线', caption: '一句说明', image: 'store/banner1.webp', focus: '50% 50%' }],
      news: { 公告: [{ title: '1.0 版本更新', date: '12/06' }], 活动: [], 资讯: [] },
    },
  }, null, 2)}\n`);
  console.log('已生成 djm.json。修改其中的游戏 ID、构建目录、启动程序和商店图文，然后运行 store 和 release。');
}

const [command, ...rest] = process.argv.slice(2);
const notes = rest.flatMap((arg, i) => (rest[i - 1] === '--notes' ? [arg] : []));
const run = {
  init: async () => cmdInit(),
  store: cmdStore,
  release: () => cmdRelease(rest[0], notes, rest.includes('--dry-run')),
  status: cmdStatus,
}[command];
if (!run) {
  console.log(readFileSync(__filename, 'utf8').split("\n").slice(3, 18).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(command ? 1 : 0);
}
run().catch((error) => die(error.message));
