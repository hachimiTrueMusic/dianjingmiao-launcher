'use strict';

// 启动器服务端：组队大厅 API（spec/openapi.yaml）+ 游戏目录 + 游戏安装包下载 + 开发者发布 + 云存档 + 启动器自更新。
// 独立部署，不随客户端分发：npm run server（本机）或 npm run server:lan（局域网）；正式部署见 deploy/。
const { createServer } = require('node:http');
const { createSecureServer } = require('node:http2');
const { readFileSync } = require('node:fs');
const { createHash, randomBytes, randomInt } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { mkdirSync } = require('node:fs');
const { networkInterfaces } = require('node:os');
const { dirname, join } = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: sleep } = require('node:timers/promises');
const { createLobby } = require('./lobby.cjs');
const { createLauncherUpdates } = require('./launcher-update.cjs');
const { createDevStore } = require('./dev-store.cjs');
const { createTickets } = require('./tickets.cjs');
const { createLiveRooms } = require('./live-rooms.cjs');
const { createCloudSaves, LIMITS: SAVE_LIMITS } = require('./cloud-saves.cjs');

const PUBLISH_TOOL = join(__dirname, '..', 'tools', 'djm-publish.cjs');
const PUBLISH_GUIDE = join(__dirname, '..', 'docs', '开发者接入文档.md');

// options：{ catalog, tickets, liveRooms }，见 lobby.cjs。
function openLobby(filename, options) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const database = new DatabaseSync(filename);
  database.exec('CREATE TABLE IF NOT EXISTS lobby (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)');
  database.prepare('INSERT OR IGNORE INTO lobby VALUES (1, ?)').run('{"accounts":[],"posts":[]}');
  const select = database.prepare('SELECT data FROM lobby WHERE id = 1');
  const update = database.prepare('UPDATE lobby SET data = ? WHERE id = 1');
  const lobby = createLobby({
    ...options,
    store: {
      read: () => JSON.parse(select.get().data),
      write: (data) => update.run(JSON.stringify(data)),
    },
    id: (prefix) => `${prefix}-${randomBytes(7).toString('hex')}`,
    playerId: () => String(10_000_000 + randomInt(90_000_000)),
    secret: () => randomBytes(32).toString('base64url'),
    digest: (value) => createHash('sha256').update(value).digest('hex'),
  });
  return { lobby, close: () => database.close() };
}

function respond(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(data === null ? undefined : JSON.stringify(data));
}

async function readBody(req, limit = 16_384) {
  if (req.method !== 'POST' && req.method !== 'PUT') return undefined;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('请求体太大。'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks));
  } catch {
    throw Object.assign(new Error('请求需要有效的 JSON。'), { status: 400 });
  }
}

async function readRaw(req, limit) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw Object.assign(new Error('请求体太大。'), { status: 413 });
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('请求体太大。'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// 云存档：/v1/me/saves…，Authorization: Bearer <登录口令>。见 cloud-saves.cjs 与 docs/开发者接入文档.md「六」。
async function handleSaves(req, res, url, lobby, saves) {
  const path = url.pathname;
  const match = /^\/v1\/me\/saves(?:\/([^/]+)(\/data)?)?$/.exec(path);
  if (!match) { respond(res, 404, { message: '接口不存在。' }); return; }
  const playerId = await lobby.playerFor(req.headers.authorization);
  const gameId = match[1] && decodeURIComponent(match[1]);
  if (!gameId) {
    if (req.method !== 'GET') { respond(res, 405, { message: '不支持的请求方法。' }); return; }
    respond(res, 200, { saves: saves.list(playerId) });
    return;
  }
  if (match[2]) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { respond(res, 405, { message: '不支持的请求方法。' }); return; }
    const file = saves.data(playerId, gameId, url.searchParams.get('sha256') || undefined);
    await sendFile(req, res, file, 0, {
      'Cache-Control': 'no-store',
      'X-DJM-Save-Fingerprint': file.meta.fingerprint,
      'X-DJM-Save-Modified': file.meta.modifiedAt,
    });
    return;
  }
  if (req.method === 'GET') { respond(res, 200, saves.get(playerId, gameId)); return; }
  if (req.method === 'DELETE') { saves.remove(playerId, gameId); respond(res, 204, null); return; }
  if (req.method === 'PUT') {
    const body = await readRaw(req, SAVE_LIMITS.archiveBytes);
    const { status, meta } = saves.put(playerId, gameId, body, {
      base: url.searchParams.get('base'),
      device: url.searchParams.get('device') ?? '',
      label: url.searchParams.get('label') ?? '',
      trigger: url.searchParams.get('trigger') ?? 'game',
    });
    respond(res, status, meta);
    return;
  }
  respond(res, 405, { message: '不支持的请求方法。' });
}

// 按字节速率限制输出，用于模拟真实网络环境下的下载过程（0 表示不限速）。
function throttle(rate) {
  const started = Date.now();
  let sent = 0;
  return new Transform({
    async transform(chunk, _encoding, done) {
      sent += chunk.length;
      const wait = (sent / rate) * 1000 - (Date.now() - started);
      if (wait > 0) await sleep(wait);
      done(null, chunk);
    },
  });
}

function parseRange(header, size) {
  const match = /^bytes=(\d+)-(\d*)$/.exec(header ?? '');
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : 'invalid';
}

// 文件下载（安装包、启动器更新包）：支持 HEAD 与单段 Range。file = { size, open(start, end) }。
const IMMUTABLE = 'public, max-age=31536000, immutable';
const IMAGE_TYPES = { webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg' };

async function sendFile(req, res, file, rate = 0, headers = {}) {
  const { size } = file;
  const range = parseRange(req.headers.range, size);
  if (range === 'invalid') {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    res.end();
    return;
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  res.writeHead(range ? 206 : 200, {
    'Content-Type': 'application/octet-stream',
    ...headers,
    'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes',
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
  });
  if (req.method === 'HEAD') { res.end(); return; }
  const source = file.open(start, end);
  if (rate > 0) await pipeline(source, throttle(rate), res);
  else await pipeline(source, res);
}

// 开发者发布接口：/v1/dev/…，Authorization: Bearer <发布密钥>。见 docs/开发者接入文档.md。
async function handleDev(req, res, path, dev, live) {
  const developer = dev.authenticate(req.headers.authorization);
  const blob = /^\/v1\/dev\/blobs\/([0-9a-f]{64})$/.exec(path);
  if (blob && req.method === 'PUT') {
    respond(res, 200, await dev.putBlob(blob[1], req));
    return;
  }
  const body = await readBody(req, 32 * 1024 ** 2);
  if (path === '/v1/dev/me' && req.method === 'GET') {
    respond(res, 200, { developer: developer.name, games: dev.status(developer) });
    return;
  }
  if (path === '/v1/dev/missing' && req.method === 'POST') {
    respond(res, 200, { missing: dev.missingBlobs(body?.files) });
    return;
  }
  const game = /^\/v1\/dev\/games\/([^/]+)\/(catalog|releases|rooms)$/.exec(path);
  // 游戏服务器上报实时房间（整表替换），见 docs/开发者接入文档.md「四、五」。
  if (game && game[2] === 'rooms' && req.method === 'PUT') {
    const id = decodeURIComponent(game[1]);
    if (!dev.canServe(developer, id)) throw Object.assign(new Error('这个发布密钥不能为该游戏上报房间。'), { status: 403 });
    respond(res, 200, live.report(id, body));
    return;
  }
  if (game && game[2] === 'catalog' && req.method === 'PUT') {
    respond(res, 200, dev.putCatalog(developer, decodeURIComponent(game[1]), body));
    return;
  }
  if (game && game[2] === 'releases' && req.method === 'POST') {
    respond(res, 201, await dev.publish(developer, decodeURIComponent(game[1]), body));
    return;
  }
  respond(res, 404, { message: '接口不存在。' });
}

// 只有启动器会调用的账号接口：低于最低版本的启动器收到 426，界面据此弹出更新（X-DJM-Launcher 为启动器版本，旧版不发送）。
const LAUNCHER_ONLY = /^\/v1\/(accounts$|me($|\/)|rooms\/|games\/[^/]+\/tickets$)/;
const OUTDATED = '启动器版本过旧，请在「设置 → 关于」中更新到最新版本后再试。';

function versionBelow(version, min) {
  const parts = (text) => String(text ?? '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const [a, b] = [parts(version), parts(min)];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

function launcherOutdated(req, path, minVersion) {
  if (!minVersion) return false;
  const launcherOnly = LAUNCHER_ONLY.test(path) || (req.method === 'POST' && /^\/v1\/games\/[^/]+\/rooms$/.test(path));
  return launcherOnly && versionBelow(req.headers['x-djm-launcher'] ?? '0', minVersion);
}

function handleRequests(lobby, { packageRate = 0, launcherUpdates = null, dev, live = null, saves = null, minLauncherVersion = null } = {}) {
  return async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (process.env.LAUNCHER_LOG) res.on('finish', () => console.log(`${req.method} ${req.url} ${res.statusCode}`));
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const { pathname: path } = url;

      if (path === '/v1/catalog' && req.method === 'GET') {
        respond(res, 200, dev.catalogEntries());
        return;
      }

      if (path.startsWith('/v1/dev/')) {
        await handleDev(req, res, path, dev, live);
        return;
      }

      if (path === '/v1/games/versions' && req.method === 'GET') {
        respond(res, 200, { games: dev.versions() });
        return;
      }

      const manifestMatch = /^\/v1\/games\/([^/]+)\/package$/.exec(path);
      if (manifestMatch && req.method === 'GET') {
        const manifest = dev.manifest(decodeURIComponent(manifestMatch[1]));
        if (manifest) respond(res, 200, manifest);
        else respond(res, 404, { message: '该游戏暂未开放下载。' });
        return;
      }

      const updateMatch = /^\/v1\/launcher\/update\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(path);
      if (updateMatch && req.method === 'GET') {
        const [target, arch, currentVersion] = updateMatch.slice(1).map(decodeURIComponent);
        const update = launcherUpdates && await launcherUpdates.check({ target, arch, currentVersion, headers: req.headers });
        if (update) respond(res, 200, update);
        else { res.writeHead(204, { 'Cache-Control': 'no-store' }); res.end(); }
        return;
      }

      if (launcherOutdated(req, path, minLauncherVersion)) {
        respond(res, 426, { message: OUTDATED });
        return;
      }

      if (saves && (path === '/v1/me/saves' || path.startsWith('/v1/me/saves/'))) {
        await handleSaves(req, res, url, lobby, saves);
        return;
      }

      if (path.startsWith('/v1/')) {
        const result = await lobby.call({
          method: req.method,
          path,
          body: await readBody(req),
          authorization: req.headers.authorization,
        });
        respond(res, result.status, result.body);
        return;
      }

      const blobMatch = /^\/blobs\/([0-9a-f]{64})$/.exec(path);
      if (blobMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const file = dev.blobFile(blobMatch[1]);
        if (!file) { respond(res, 404, { message: '安装包文件不存在。' }); return; }
        await sendFile(req, res, file, packageRate, { 'Cache-Control': IMMUTABLE });
        return;
      }

      const assetMatch = /^\/assets\/([^/]+)$/.exec(path);
      if (assetMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const file = dev.assetFile(assetMatch[1]);
        if (!file) { respond(res, 404, { message: '图片不存在。' }); return; }
        await sendFile(req, res, file, 0, { 'Content-Type': IMAGE_TYPES[file.type], 'Cache-Control': IMMUTABLE });
        return;
      }

      if (path === '/tools/djm-publish.cjs' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Content-Disposition': 'attachment; filename="djm-publish.cjs"' });
        res.end(readFileSync(PUBLISH_TOOL));
        return;
      }

      if (path === '/tools/guide.md' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
        res.end(readFileSync(PUBLISH_GUIDE));
        return;
      }

      const launcherMatch = /^\/launcher\/([^/]+)$/.exec(path);
      if (launcherMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        const file = launcherUpdates && await launcherUpdates.file(decodeURIComponent(launcherMatch[1]));
        if (!file) { respond(res, 404, { message: '启动器安装包不存在。' }); return; }
        await sendFile(req, res, file);
        return;
      }

      respond(res, 404, { message: '资源不存在。' });
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      if (error.extra?.retryAfter) res.setHeader('Retry-After', String(error.extra.retryAfter));
      respond(res, error.status ?? 500, { ...error.extra, message: error.status ? error.message : '服务暂时无法处理请求。' });
      if (!error.status) console.error(error);
    }
  };
}

// 启动服务并返回其地址；port 为 0 时由系统分配。
// dataDir：开发者发布的数据（默认 .data/）。tls：{ cert, key } 文件路径，给出时以 HTTPS 提供服务。
// 所有游戏（包括平台自己的）都通过开发者发布上架，见 docs/开发者接入文档.md。
// launcherUpdateDir：启动器更新目录（默认 server/launcher-update/），publicUrl：更新包下载地址使用的公开地址
// （默认取请求的 Host），见 README「发布启动器新版本」。
async function startServer({
  database, host = '127.0.0.1', port = 0, packageRate = 0,
  launcherUpdateDir = join(__dirname, 'launcher-update'), publicUrl,
  dataDir = join(__dirname, '..', '.data'), tls, minLauncherVersion = null, clock = () => Date.now(), blobBase,
} = {}) {
  const dev = createDevStore({ dataDir, blobBase });
  const launcherUpdates = createLauncherUpdates({ dir: launcherUpdateDir, publicUrl });
  const live = createLiveRooms();
  // 登录票据的签名私钥保存在数据目录（内存数据库的测试使用临时密钥）。
  const tickets = createTickets({ file: database === ':memory:' ? undefined : join(dataDir, 'ticket-key.pem') });
  const { lobby, close } = openLobby(database, { catalog: dev.catalogEntries, tickets, liveRooms: live.list });
  const saves = createCloudSaves({ dataDir, now: clock, known: dev.has, canSave: (id) => Boolean(dev.savesOf(id)) });
  const handler = handleRequests(lobby, { packageRate, launcherUpdates, dev, live, saves, minLauncherVersion });
  // HTTPS 同时提供 HTTP/2（启动器并行下载时复用一条连接）与 HTTP/1.1（发布工具、旧客户端）。
  // 流量窗口调大到 8 MB：默认 64 KB 在远距离连接上会把上传速度限制在每个往返 64 KB。
  const server = tls
    ? createSecureServer({ cert: readFileSync(tls.cert), key: readFileSync(tls.key), allowHTTP1: true, settings: { initialWindowSize: 8 * 1024 ** 2 } }, handler)
    : createServer(handler);
  if (tls) server.on('session', (session) => session.setLocalWindowSize?.(8 * 1024 ** 2));
  server.requestTimeout = 0; // 大文件上传 / 下载可能很慢
  server.headersTimeout = 60_000;
  const sockets = new Set();
  server.on('secureConnection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  const gc = setInterval(() => dev.collectGarbage(), 3600_000);
  gc.unref();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return {
    url: `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}`,
    port: server.address().port,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
      clearInterval(gc);
      server.close(() => { close(); resolve(); });
    }),
  };
}

if (require.main === module) {
  const lan = process.argv.includes('--lan');
  startServer({
    database: process.env.LAUNCHER_DB || join(process.env.LAUNCHER_DATA || join(__dirname, '..', '.data'), 'lobby.sqlite'),
    host: lan ? '0.0.0.0' : '127.0.0.1',
    port: Number(process.env.LAUNCHER_PORT ?? 4173),
    packageRate: Number(process.env.LAUNCHER_PACKAGE_RATE || 0),
    launcherUpdateDir: process.env.LAUNCHER_UPDATE_DIR || undefined,
    publicUrl: process.env.LAUNCHER_PUBLIC_URL || undefined,
    dataDir: process.env.LAUNCHER_DATA || undefined,
    minLauncherVersion: process.env.LAUNCHER_MIN_VERSION || null,
    // 安装包文件的下载中转（见 dev-store.cjs 的 blobBase），例如 https://us.pheobe.net:9443
    blobBase: (process.env.LAUNCHER_BLOB_BASE || '').replace(/\/$/, ''),
    tls: process.env.LAUNCHER_TLS_CERT ? { cert: process.env.LAUNCHER_TLS_CERT, key: process.env.LAUNCHER_TLS_KEY } : undefined,
  }).then(({ port }) => {
    console.log(`电警喵启动器服务 http://127.0.0.1:${port}`);
    console.log(`LISTENING ${port}`);
    if (!lan) return;
    for (const [name, addresses] of Object.entries(networkInterfaces())) {
      for (const address of addresses ?? []) {
        if (address.family === 'IPv4' && !address.internal) console.log(`${name}  http://${address.address}:${port}`);
      }
    }
  }, (error) => {
    console.error(error.code === 'EADDRINUSE' ? '端口已被占用。' : error.message);
    process.exitCode = 1;
  });
}

module.exports = { startServer, openLobby, handleRequests };
