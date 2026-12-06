'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { startServer } = require('../server/lobby-server.cjs');

async function call(server, path, { method = 'GET', body, secret, headers = {} } = {}) {
  return fetch(server.url + path, {
    method,
    headers: {
      ...headers,
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
const json = async (response) => ({ status: response.status, body: response.status === 204 ? null : await response.json() });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'djm-data-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 临时目录：一个 folder 发布目录 + releases.json。
function fixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'djm-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'build', 'data', '地图'), { recursive: true });
  writeFileSync(join(dir, 'build', 'Game.exe'), 'MZ fake');
  writeFileSync(join(dir, 'build', 'data', '地图', 'big.bin'), Buffer.alloc(3_000_000, 7));
  writeFileSync(join(dir, 'build', 'debug.log'), 'excluded');
  const releases = join(dir, 'releases.json');
  writeFileSync(releases, JSON.stringify({
    'test.folder': { source: 'folder', path: 'build', version: '2.1.0', exe: 'Game.exe', args: ['--from-launcher'], exclude: ['debug.log'] },
    ...extra,
  }));
  return releases;
}

test('组队大厅：招募帖以发布者昵称为联系方式，只有发布者能关闭', async (t) => {
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), releases: fixture(t) });
  t.after(() => server.close());

  const created = await json(await call(server, '/v1/accounts', { method: 'POST', body: { nickname: '喵' } }));
  assert.equal(created.status, 201);
  const { loginSecret, playerId } = created.body;
  assert.deepEqual((await json(await call(server, '/v1/me', { secret: loginSecret }))).body, { playerId, nickname: '喵' });
  assert.equal((await call(server, '/v1/me', { secret: 'x'.repeat(43) })).status, 401);

  assert.equal((await call(server, '/v1/games/glorton/rooms', { method: 'POST', body: { title: 'x' } })).status, 401);
  const room = await json(await call(server, '/v1/games/glorton/rooms', { method: 'POST', secret: loginSecret, body: { title: '六人乱斗', note: '晚上九点' } }));
  assert.equal(room.status, 201);
  const listed = (await json(await call(server, '/v1/games/glorton/rooms'))).body;
  assert.deepEqual({ ...listed[0], createdAt: undefined }, {
    kind: 'post', roomId: room.body.roomId, gameId: 'glorton', title: '六人乱斗', note: '晚上九点', createdAt: undefined, owner: { playerId, nickname: '喵' },
  });

  // 改昵称后，招募帖显示新昵称。
  await call(server, '/v1/me', { method: 'PUT', secret: loginSecret, body: { nickname: '大喵' } });
  assert.equal((await json(await call(server, '/v1/games/glorton/rooms'))).body[0].owner.nickname, '大喵');

  const status = (await json(await call(server, '/v1/game-status'))).body;
  assert.deepEqual(status.find((item) => item.gameId === 'glorton'), { gameId: 'glorton', rooms: 1, players: null, online: 0, lastOnlineAt: null });

  const other = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body;
  assert.equal((await call(server, `/v1/rooms/${room.body.roomId}`, { method: 'DELETE', secret: other.loginSecret })).status, 403);
  assert.equal((await call(server, `/v1/rooms/${room.body.roomId}`, { method: 'DELETE', secret: loginSecret })).status, 204);
});

test('在线状态：启动器上报正在玩的游戏，大厅显示在线人数和他人最近上线时间', async (t) => {
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), releases: fixture(t) });
  t.after(() => server.close());
  const a = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body.loginSecret;
  const b = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body.loginSecret;
  const presence = (secret, games) => call(server, '/v1/me/presence', { method: 'PUT', secret, body: { games } });
  const glorton = async (secret) => (await json(await call(server, '/v1/game-status', { secret }))).body.find((g) => g.gameId === 'glorton');

  assert.equal((await presence(undefined, ['glorton'])).status, 401);
  assert.equal((await presence(a, 'glorton')).status, 400);
  assert.equal((await presence(a, ['glorton', 'no.such.game'])).status, 204);
  assert.equal((await glorton()).online, 1);
  assert.equal((await glorton(a)).lastOnlineAt, null, '自己上线不算');
  const seen = (await glorton(b)).lastOnlineAt;
  assert.ok(seen);

  // 心跳不改变上线时间；下线后人数归零。
  await presence(a, ['glorton']);
  assert.equal((await glorton(b)).lastOnlineAt, seen);
  await presence(b, ['glorton']);
  assert.equal((await glorton()).online, 2);
  await presence(a, []);
  await presence(b, []);
  assert.deepEqual(await glorton(), { gameId: 'glorton', rooms: 0, players: null, online: 0, lastOnlineAt: null });

  // 超过 150 秒没有上报视为下线。
  const { createLobby } = require('../server/lobby.cjs');
  let clock = 1_000_000;
  let data = { accounts: [{ playerId: '10000001', nickname: 'x', verifier: 'v' }], posts: [] };
  const lobby = createLobby({
    catalog: () => [{ id: 'g' }], store: { read: () => data, write: (next) => { data = next; } },
    digest: async (value) => (value === 'a'.repeat(43) ? 'v' : value), liveRooms: () => [], now: () => clock,
  });
  await lobby.call({ method: 'PUT', path: '/v1/me/presence', body: { games: ['g'] }, authorization: `Bearer ${'a'.repeat(43)}` });
  const online = async () => (await lobby.call({ method: 'GET', path: '/v1/game-status' })).body[0].online;
  clock += 149_000;
  assert.equal(await online(), 1);
  clock += 2_000;
  assert.equal(await online(), 0);
});

test('最低启动器版本：旧版启动器调用账号接口收到 426，公开接口不受影响', async (t) => {
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), releases: fixture(t), minLauncherVersion: '1.0.5' });
  t.after(() => server.close());
  const old = await json(await call(server, '/v1/accounts', { method: 'POST' }));
  assert.equal(old.status, 426);
  assert.match(old.body.message, /版本过旧/);
  assert.equal((await call(server, '/v1/me/identities/glorton', { method: 'PUT', headers: { 'X-DJM-Launcher': '1.0.4' } })).status, 426);
  assert.equal((await call(server, '/v1/games/glorton/rooms', { method: 'POST', body: { title: 'x' } })).status, 426);
  assert.equal((await call(server, '/v1/games/glorton/rooms')).status, 200);
  assert.equal((await call(server, '/v1/game-status')).status, 200);
  assert.equal((await call(server, '/v1/tickets/key')).status, 200);
  const created = await json(await call(server, '/v1/accounts', { method: 'POST', headers: { 'X-DJM-Launcher': '1.0.10' } }));
  assert.equal(created.status, 201);
});

test('统一身份：玩家 ID、唯一昵称、登录票据（签名可离线验证）', async (t) => {
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), releases: fixture(t) });
  t.after(() => server.close());

  const a = (await json(await call(server, '/v1/accounts', { method: 'POST', body: { nickname: '小喵' } }))).body;
  assert.match(a.playerId, /^\d{8}$/);
  assert.equal(a.nickname, '小喵');
  const b = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body;
  assert.match(b.nickname, /^玩家\d{6}$/);
  assert.notEqual(a.playerId, b.playerId);

  // 昵称全平台唯一（不区分大小写）、最多 12 个字符。
  assert.equal((await call(server, '/v1/me', { method: 'PUT', secret: b.loginSecret, body: { nickname: '小喵' } })).status, 409);
  assert.equal((await call(server, '/v1/me', { method: 'PUT', secret: b.loginSecret, body: { nickname: '一二三四五六七八九十一二三' } })).status, 400);
  assert.equal((await call(server, '/v1/accounts', { method: 'POST', body: { nickname: '小喵' } })).status, 409);
  const renamed = await json(await call(server, '/v1/me', { method: 'PUT', secret: b.loginSecret, body: { nickname: '  Blue   Cat ' } }));
  assert.equal(renamed.body.nickname, 'Blue Cat');
  assert.equal((await call(server, '/v1/me', { method: 'PUT', secret: a.loginSecret, body: { nickname: 'blue cat' } })).status, 409);

  assert.equal((await call(server, '/v1/games/glorton/tickets', { method: 'POST' })).status, 401);
  assert.equal((await call(server, '/v1/games/nope/tickets', { method: 'POST', secret: a.loginSecret })).status, 404);
  const issued = await json(await call(server, '/v1/games/glorton/tickets', { method: 'POST', secret: a.loginSecret }));
  assert.equal(issued.status, 201);
  const { ticket } = issued.body;

  const verify = (body) => call(server, '/v1/tickets/verify', { method: 'POST', body }).then(json);
  const ok = await verify({ ticket, gameId: 'glorton' });
  assert.equal(ok.status, 200);
  assert.deepEqual({ ...ok.body, expiresAt: undefined }, { playerId: a.playerId, nickname: '小喵', gameId: 'glorton', expiresAt: undefined });
  assert.equal((await verify({ ticket, gameId: 'other' })).status, 401);
  assert.equal((await verify({ ticket })).status, 400);
  const [payload, signature] = ticket.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), nick: 'admin' })).toString('base64url');
  assert.equal((await verify({ ticket: `${forged}.${signature}`, gameId: 'glorton' })).status, 401);

  // 游戏服务器离线验证：平台公钥（原始 32 字节）+ Ed25519。
  const key = (await json(await call(server, '/v1/tickets/key'))).body;
  assert.equal(key.algorithm, 'Ed25519');
  const { createPublicKey, verify: edVerify } = require('node:crypto');
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(key.publicKey, 'base64')]);
  const publicKey = createPublicKey({ key: spki, format: 'der', type: 'spki' });
  assert.ok(edVerify(null, Buffer.from(payload), publicKey, Buffer.from(signature, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).pid, a.playerId);
});

test('票据签名密钥保存在数据目录，重启后旧票据仍有效', async (t) => {
  const dataDir = tmp(t);
  const releases = fixture(t);
  const database = join(dataDir, 'lobby.sqlite');
  let server = await startServer({ database, dataDir, releases });
  const account = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body;
  const { ticket } = (await json(await call(server, '/v1/games/glorton/tickets', { method: 'POST', secret: account.loginSecret }))).body;
  await server.close();
  server = await startServer({ database, dataDir, releases });
  t.after(() => server.close());
  assert.equal((await call(server, '/v1/tickets/verify', { method: 'POST', body: { ticket, gameId: 'glorton' } })).status, 200);
  // 玩家 ID 保存在数据库中，重启后不变。
  assert.equal((await json(await call(server, '/v1/me', { secret: account.loginSecret }))).body.playerId, account.playerId);
});

test('实时房间：游戏服务器用发布密钥上报，大厅显示，超时消失', async (t) => {
  const dataDir = tmp(t);
  const { createDevStore } = require('../server/dev-store.cjs');
  const store = createDevStore({ dataDir });
  const owner = store.addDeveloper('小王');
  const platform = store.addDeveloper('平台');
  store.grant('平台', 'glorton');
  const server = await startServer({ database: ':memory:', dataDir, releases: fixture(t) });
  t.after(() => server.close());

  const report = (token, gameId, body) => call(server, `/v1/dev/games/${gameId}/rooms`, { method: 'PUT', secret: token, body }).then(json);
  const rooms = [
    { id: 'AB12', title: '小喵的房间', players: 2, maxPlayers: 6 },
    { id: 'CD34', title: '高手局', players: 4, maxPlayers: 4, status: 'playing', note: '天梯' },
  ];
  // 没有授权的密钥不能为别人的游戏上报。
  assert.equal((await report(owner, 'glorton', { rooms })).status, 403);
  assert.equal((await report('djm_' + 'x'.repeat(43), 'glorton', { rooms })).status, 401);
  assert.equal((await report(platform, 'glorton', { rooms: [{ id: 'a b', title: 'x', players: 0, maxPlayers: 2 }] })).status, 400);
  assert.equal((await report(platform, 'glorton', { rooms: [{ id: 'A', title: 'x', players: 3, maxPlayers: 2 }] })).status, 400);
  const ok = await report(platform, 'glorton', { server: 'cn-121', rooms });
  assert.deepEqual(ok.body, { accepted: 2, ttlSeconds: 90 });

  const listed = (await json(await call(server, '/v1/games/glorton/rooms'))).body;
  assert.deepEqual(listed.map((r) => [r.kind, r.roomId, r.players, r.maxPlayers, r.status, r.joinable, r.note]), [
    ['live', 'AB12', 2, 6, 'waiting', true, ''],
    ['live', 'CD34', 4, 4, 'playing', false, '天梯'],
  ]);
  const status = (await json(await call(server, '/v1/game-status'))).body;
  assert.deepEqual(status.find((g) => g.gameId === 'glorton'), { gameId: 'glorton', rooms: 2, players: 6, online: 0, lastOnlineAt: null });

  // 整表替换：空列表即清空该服务器的房间。
  await report(platform, 'glorton', { server: 'cn-121', rooms: [] });
  assert.deepEqual((await json(await call(server, '/v1/games/glorton/rooms'))).body, []);

  const { createLiveRooms } = require('../server/live-rooms.cjs');
  let clock = 0;
  const live = createLiveRooms({ ttl: 1000, now: () => clock });
  live.report('g', { rooms });
  clock = 999;
  assert.equal(live.list('g').length, 2);
  clock = 1001;
  assert.equal(live.list('g').length, 0);
});

test('folder 发布源：清单、下载与 Range 续传', async (t) => {
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), releases: fixture(t) });
  t.after(() => server.close());

  assert.equal((await call(server, '/v1/games/glorton.unknown/package')).status, 404);
  const manifest = (await json(await call(server, '/v1/games/test.folder/package'))).body;
  assert.equal(manifest.version, '2.1.0');
  assert.equal(manifest.exe, 'Game.exe');
  assert.deepEqual(manifest.args, ['--from-launcher']);
  assert.deepEqual(manifest.files.map((file) => file.path), ['Game.exe', 'data/地图/big.bin']);

  for (const file of manifest.files) {
    const full = Buffer.from(await (await call(server, file.url)).arrayBuffer());
    assert.equal(full.length, file.size, file.path);
    assert.equal(sha256(full), file.sha256, file.path);
  }

  const big = manifest.files.find((file) => file.path.endsWith('big.bin'));
  const offset = 1_000_003;
  const head = Buffer.from(await (await call(server, big.url, { headers: { Range: `bytes=0-${offset - 1}` } })).arrayBuffer());
  const tail = await call(server, big.url, { headers: { Range: `bytes=${offset}-` } });
  assert.equal(tail.status, 206);
  const rest = Buffer.from(await tail.arrayBuffer());
  assert.equal(createHash('sha256').update(head).update(rest).digest('hex'), big.sha256);
  assert.equal((await call(server, big.url, { headers: { Range: `bytes=${big.size + 5}-` } })).status, 416);
  assert.equal((await call(server, '/packages/test.folder/2.1.0/debug.log')).status, 404);
  assert.equal((await call(server, '/packages/test.folder/2.0.0/Game.exe')).status, 404);
});

test('glorton-update 发布源：校验签名后转换清单，文件从游戏站点下载', async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const exe = Buffer.from('MZ glorton');
  const remote = Buffer.from(JSON.stringify({
    build: 18, version: '1.0.15', date: '2026-12-06', notes: ['六人乱斗'],
    platforms: { windows: { files: [{ path: 'glorton-client.exe', sha256: sha256(exe), size: exe.length }] } },
  }));
  let signature = sign(null, remote, privateKey).toString('hex');
  const site = createServer((req, res) => {
    if (req.url === '/glorton/manifest.json') res.end(remote);
    else if (req.url === '/glorton/manifest.sig') res.end(signature);
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const siteUrl = `http://127.0.0.1:${site.address().port}/glorton/`;

  const releases = fixture(t, {
    glorton: { source: 'glorton-update', site: siteUrl, publicKey: raw, exe: 'glorton-client.exe', args: ['--no-update'] },
    forged: { source: 'glorton-update', site: siteUrl, publicKey: 'ab'.repeat(32), exe: 'glorton-client.exe' },
  });
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), releases });
  t.after(() => server.close());

  const manifest = (await json(await call(server, '/v1/games/glorton/package'))).body;
  assert.equal(manifest.version, '1.0.15');
  assert.deepEqual(manifest.args, ['--no-update']);
  assert.deepEqual(manifest.files, [{ path: 'glorton-client.exe', size: exe.length, sha256: sha256(exe), url: `${siteUrl}files/${sha256(exe)}` }]);

  // 公钥不匹配：拒绝提供清单。
  const forged = await json(await call(server, '/v1/games/forged/package'));
  assert.equal(forged.status, 502);
  assert.match(forged.body.message, /暂时无法获取/);

  // 60 秒内的重复请求使用已校验的缓存，不重新访问站点。
  signature = '00'.repeat(64);
  assert.equal((await call(server, '/v1/games/glorton/package')).status, 200);
});

// 启动器更新目录：latest.json + 安装包（release:launcher 的输出格式）。
function launcherUpdateFixture(t, version = '1.0.1') {
  const dir = mkdtempSync(join(tmpdir(), 'djm-launcher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const setup = Buffer.alloc(2_000_000, 9);
  setup.write('MZ setup');
  const file = `电警喵启动器_${version}_x64-setup.exe`;
  writeFileSync(join(dir, file), setup);
  writeFileSync(join(dir, 'secret.txt'), 'not listed');
  writeFileSync(join(dir, 'latest.json'), JSON.stringify({
    version, notes: '修复若干问题', pub_date: '2026-12-06T00:00:00Z',
    platforms: { 'windows-x86_64': { url: file, signature: 'c2lnbmF0dXJl' } },
  }));
  return { dir, setup, file };
}

test('启动器更新：已是最新版本、未知平台返回 204', async (t) => {
  const { dir } = launcherUpdateFixture(t);
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), releases: fixture(t), launcherUpdateDir: dir });
  t.after(() => server.close());

  for (const path of ['/windows/x86_64/1.0.1', '/windows/x86_64/1.0.2', '/windows/x86_64/1.0.1.0', '/linux/x86_64/1.0.0', '/windows/aarch64/1.0.0']) {
    assert.equal((await call(server, `/v1/launcher/update${path}`)).status, 204, path);
  }
  assert.equal((await call(server, '/v1/launcher/update/windows/x86_64/abc')).status, 400);

  // 没有 latest.json 时同样没有更新。
  const empty = await startServer({ database: ':memory:', dataDir: tmp(t), releases: fixture(t), launcherUpdateDir: join(dir, 'missing') });
  t.after(() => empty.close());
  assert.equal((await call(empty, '/v1/launcher/update/windows/x86_64/1.0.0')).status, 204);
});

test('启动器更新：有新版本时返回 Tauri 更新信息，安装包支持 Range', async (t) => {
  const { dir, setup, file } = launcherUpdateFixture(t, '1.10.0');
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), releases: fixture(t), launcherUpdateDir: dir });
  t.after(() => server.close());

  const update = await json(await call(server, '/v1/launcher/update/windows/x86_64/1.9.3'));
  assert.equal(update.status, 200);
  assert.deepEqual(update.body, {
    version: '1.10.0', notes: '修复若干问题', pub_date: '2026-12-06T00:00:00Z',
    url: `${server.url}/launcher/${encodeURIComponent(file)}`, signature: 'c2lnbmF0dXJl',
  });

  const download = new URL(update.body.url).pathname;
  const full = Buffer.from(await (await call(server, download)).arrayBuffer());
  assert.ok(full.equals(setup));
  const part = await call(server, download, { headers: { Range: 'bytes=1000000-' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 1000000-${setup.length - 1}/${setup.length}`);
  assert.ok(Buffer.from(await part.arrayBuffer()).equals(setup.subarray(1_000_000)));
  assert.equal((await call(server, download, { headers: { Range: `bytes=${setup.length}-` } })).status, 416);

  // 只提供 latest.json 中登记的安装包。
  for (const path of ['/launcher/secret.txt', '/launcher/latest.json', '/launcher/..%2Flatest.json', '/launcher/%2E%2E']) {
    assert.equal((await call(server, path)).status, 404, path);
  }

  // 配置了公开地址时，下载地址使用公开地址。
  const pub = await startServer({ database: ':memory:', dataDir: tmp(t), releases: fixture(t), launcherUpdateDir: dir, publicUrl: 'https://djm.example.com/' });
  t.after(() => pub.close());
  const body = (await json(await call(pub, '/v1/launcher/update/windows/x86_64/1.0.0'))).body;
  assert.equal(body.url, `https://djm.example.com/launcher/${encodeURIComponent(file)}`);
});

// 最小的合法 webp（RIFF....WEBP）。
const webp = (seed) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.from(seed)]);

test('开发者发布：上传文件、商店条目、版本校验，启动器目录与清单随之更新', async (t) => {
  const dataDir = tmp(t);
  const { createDevStore } = require('../server/dev-store.cjs');
  const token = createDevStore({ dataDir }).addDeveloper('小王');
  const other = createDevStore({ dataDir }).addDeveloper('小李');
  const server = await startServer({ database: ':memory:', dataDir, releases: fixture(t) });
  t.after(() => server.close());
  const dev = (method, path, body, key = token) => call(server, path, { method, body, secret: key });
  const put = (bytes, key = token) => fetch(`${server.url}/v1/dev/blobs/${sha256(bytes)}`, { method: 'PUT', body: bytes, headers: { Authorization: `Bearer ${key}` } });

  assert.equal((await call(server, '/v1/dev/me', { secret: 'djm_' + 'x'.repeat(43) })).status, 401);
  assert.deepEqual((await json(await dev('GET', '/v1/dev/me'))).body, { developer: '小王', games: [] });

  // 上传：哈希不一致被拒绝；一致的保存，重复上传直接成功。
  const exe = Buffer.from('MZ my game');
  const pak = Buffer.alloc(200_000, 3);
  const art = webp('art');
  const bad = await fetch(`${server.url}/v1/dev/blobs/${sha256(pak)}`, { method: 'PUT', body: exe, headers: { Authorization: `Bearer ${token}` } });
  assert.equal(bad.status, 400);
  const files = [{ path: 'Game.exe', size: exe.length, sha256: sha256(exe) }, { path: 'data/大.pak', size: pak.length, sha256: sha256(pak) }];
  assert.equal((await json(await dev('POST', '/v1/dev/missing', { files }))).body.missing.length, 2);
  for (const bytes of [exe, pak, art]) assert.equal((await put(bytes)).status, 200);
  assert.deepEqual((await json(await put(exe))).body, { stored: false });
  assert.deepEqual((await json(await dev('POST', '/v1/dev/missing', { files }))).body.missing, []);

  // 未引用的文件不能公开下载。
  assert.equal((await call(server, `/blobs/${sha256(exe)}`)).status, 404);

  // ID 不能占用平台游戏；图片必须是真图片。
  assert.equal((await dev('PUT', '/v1/dev/games/glorton/catalog', { name: 'x', artwork: sha256(art) })).status, 403);
  assert.equal((await dev('PUT', '/v1/dev/games/my-game/catalog', { name: '我的游戏', artwork: sha256(exe) })).status, 400);
  const entry = (await json(await dev('PUT', '/v1/dev/games/my-game/catalog', {
    name: '我的游戏', slogan: ['好玩'], artwork: sha256(art), banners: [{ title: '上线', image: sha256(art) }], news: { 公告: [{ title: '开服', date: '12/06' }] },
  }))).body;
  assert.equal(entry.status, 'upcoming');
  assert.equal(entry.artwork, `/assets/${sha256(art)}.webp`);
  const image = await call(server, entry.artwork);
  assert.equal(image.headers.get('content-type'), 'image/webp');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), art);

  // 别的开发者不能改这个游戏。
  assert.equal((await dev('POST', '/v1/dev/games/my-game/releases', { version: '1.0.0', exe: 'Game.exe', files }, other)).status, 403);

  // 版本校验。
  const release = (body) => dev('POST', '/v1/dev/games/my-game/releases', { version: '1.0.0', exe: 'Game.exe', files, ...body });
  assert.equal((await release({ exe: 'Missing.exe' })).status, 400);
  assert.equal((await release({ files: [...files, { path: '../x', size: 1, sha256: sha256(exe) }] })).status, 400);
  assert.equal((await release({ files: [...files, { path: 'game.EXE', size: exe.length, sha256: sha256(exe) }] })).status, 400);
  assert.equal((await release({ files: [...files, { path: 'more.bin', size: 5, sha256: 'ab'.repeat(32) }] })).status, 409);
  assert.equal((await release({ args: ['--launcher'], notes: ['首发'] })).status, 201);
  assert.equal((await release({})).status, 409);

  const catalog = (await json(await call(server, '/v1/catalog'))).body;
  assert.deepEqual(catalog.map((g) => g.id), ['glorton', 'my-game']);
  assert.equal(catalog[1].status, 'released');
  assert.equal((await json(await call(server, '/v1/game-status'))).body.length, 2);
  assert.equal((await call(server, '/v1/games/my-game/rooms')).status, 200);

  const manifest = (await json(await call(server, '/v1/games/my-game/package'))).body;
  assert.equal(manifest.version, '1.0.0');
  assert.deepEqual(manifest.args, ['--launcher']);
  const big = manifest.files.find((f) => f.path === 'data/大.pak');
  assert.equal(big.url, `/blobs/${sha256(pak)}`);
  const part = await call(server, big.url, { headers: { Range: 'bytes=100-' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, pak.length - 100);

  // 隐藏后不在目录中，但已安装的玩家仍能更新。
  await dev('PUT', '/v1/dev/games/my-game/catalog', { name: '我的游戏', artwork: sha256(art), hidden: true });
  assert.deepEqual((await json(await call(server, '/v1/catalog'))).body.map((g) => g.id), ['glorton']);
  assert.equal((await call(server, '/v1/games/my-game/package')).status, 200);
});

test('开发者发布工具：store + release + status', async (t) => {
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const dataDir = tmp(t);
  const token = require('../server/dev-store.cjs').createDevStore({ dataDir }).addDeveloper('小王');
  const server = await startServer({ database: ':memory:', dataDir, releases: fixture(t) });
  t.after(() => server.close());

  const project = tmp(t);
  mkdirSync(join(project, 'build', 'assets'), { recursive: true });
  mkdirSync(join(project, 'store'));
  writeFileSync(join(project, 'build', 'MyGame.exe'), 'MZ v1');
  writeFileSync(join(project, 'build', 'assets', 'a.dat'), Buffer.alloc(50_000, 1));
  writeFileSync(join(project, 'build', 'MyGame.pdb'), 'debug');
  writeFileSync(join(project, 'store', 'art.webp'), webp('cover'));
  const cli = (...args) => promisify(execFile)(process.execPath, [join(__dirname, '..', 'tools', 'djm-publish.cjs'), ...args], { cwd: project, env: { ...process.env, DJM_TOKEN: token } });

  await cli('init');
  const config = JSON.parse(require('node:fs').readFileSync(join(project, 'djm.json'), 'utf8'));
  config.server = server.url;
  config.store = { name: '我的游戏', artwork: 'store/art.webp', banners: [{ title: '上线' }] };
  writeFileSync(join(project, 'djm.json'), JSON.stringify(config));

  assert.match((await cli('store')).stdout, /即将推出/);
  assert.match((await cli('release', '1.0.0', '--notes', '首发')).stdout, /已发布 my-game 1\.0\.0（2 个文件）/);
  writeFileSync(join(project, 'build', 'MyGame.exe'), 'MZ v2');
  const second = (await cli('release', '1.0.1')).stdout;
  assert.match(second, /需要上传 1 个文件/);
  await assert.rejects(cli('release', '1.0.1'), /新版本号必须大于当前版本/);
  assert.match((await cli('status')).stdout, /my-game  v1\.0\.1/);

  const manifest = (await json(await call(server, '/v1/games/my-game/package'))).body;
  assert.deepEqual(manifest.files.map((f) => f.path), ['assets/a.dat', 'MyGame.exe']);
  assert.deepEqual(manifest.notes, []);
});

test('glorton-update 镜像：文件由启动器服务端缓存转发，每个文件只从游戏站点拉一次', async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const exe = Buffer.from('MZ glorton mirrored');
  const remote = Buffer.from(JSON.stringify({ build: 19, version: '1.0.16', platforms: { windows: { files: [{ path: 'glorton-client.exe', sha256: sha256(exe), size: exe.length }] } } }));
  const signature = sign(null, remote, privateKey).toString('hex');
  let fileHits = 0;
  const site = createServer((req, res) => {
    if (req.url === '/g/manifest.json') res.end(remote);
    else if (req.url === '/g/manifest.sig') res.end(signature);
    else if (req.url === `/g/files/${sha256(exe)}`) { fileHits++; res.end(exe); }
    else { res.statusCode = 404; res.end(); }
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  t.after(() => site.close());
  const releases = fixture(t, {
    glorton: { source: 'glorton-update', site: `http://127.0.0.1:${site.address().port}/g/`, publicKey: raw, exe: 'glorton-client.exe', args: ['--no-update'], mirror: true },
  });
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), releases });
  t.after(() => server.close());

  const manifest = (await json(await call(server, '/v1/games/glorton/package'))).body;
  assert.equal(manifest.files[0].url, `/mirror/glorton/${sha256(exe)}`);
  for (let i = 0; i < 3; i++) {
    const body = Buffer.from(await (await call(server, manifest.files[0].url)).arrayBuffer());
    assert.deepEqual(body, exe);
  }
  assert.equal(fileHits, 1);
  assert.equal((await call(server, `/mirror/glorton/${'ab'.repeat(32)}`)).status, 404);
});

test('HTTPS：HTTP/2 与 HTTP/1.1 都可用，HTTP/2 支持 Range', async (t) => {
  const { execFileSync } = require('node:child_process');
  const http2 = require('node:http2');
  const https = require('node:https');
  const dir = tmp(t);
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
  } catch {
    t.skip('没有 openssl');
    return;
  }
  const ca = require('node:fs').readFileSync(join(dir, 'cert.pem'));
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), releases: fixture(t), tls: { cert: join(dir, 'cert.pem'), key: join(dir, 'key.pem') } });
  t.after(() => server.close());
  const origin = `https://localhost:${server.port}`;

  const session = http2.connect(origin, { ca });
  t.after(() => session.close());
  const h2get = (path, headers = {}) => new Promise((resolve, reject) => {
    const req = session.request({ ':path': path, ...headers });
    const chunks = [];
    let status;
    req.on('response', (h) => { status = h[':status']; });
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve({ status, body: Buffer.concat(chunks) }));
    req.on('error', reject);
  });
  const catalog = await h2get('/v1/catalog');
  assert.equal(catalog.status, 200);
  assert.equal(JSON.parse(catalog.body)[0].id, 'glorton');

  const manifest = JSON.parse((await h2get('/v1/games/test.folder/package')).body);
  const big = manifest.files.find((f) => f.path.endsWith('big.bin'));
  // 多个请求同时在一条连接上进行。
  const parts = await Promise.all([0, 1, 2].map((i) => h2get(big.url, { range: `bytes=${i * 1_000_000}-${i * 1_000_000 + 999_999}` })));
  assert.deepEqual(parts.map((p) => p.status), [206, 206, 206]);
  assert.equal(sha256(Buffer.concat(parts.map((p) => p.body))), big.sha256);

  const http1 = await new Promise((resolve, reject) => {
    https.get(`${origin}/v1/catalog`, { ca }, (res) => { res.resume(); resolve(`${res.httpVersion} ${res.statusCode}`); }).on('error', reject);
  });
  assert.equal(http1, '1.1 200');
});
