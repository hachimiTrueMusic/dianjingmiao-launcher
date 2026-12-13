'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { Readable } = require('node:stream');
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

// 测试用游戏：开发者在服务端启动前发布商店条目（游戏目录里出现 id），files 给出时同时发布 1.0.0（第一个文件为启动程序）。
async function seedGame(dataDir, { id = 'demo', files, saves } = {}) {
  const { createDevStore } = require('../server/dev-store.cjs');
  const store = createDevStore({ dataDir });
  const developer = store.authenticate(`Bearer ${store.addDeveloper(`游戏方 ${id}`)}`);
  const put = (bytes) => store.putBlob(sha256(bytes), Object.assign(Readable.from([bytes]), { headers: { 'content-length': String(bytes.length) } }));
  const art = webp(id);
  await put(art);
  store.putCatalog(developer, id, { name: id, artwork: sha256(art) });
  if (files) {
    for (const bytes of Object.values(files)) await put(bytes);
    await store.publish(developer, id, {
      version: '1.0.0', exe: Object.keys(files)[0], saves,
      files: Object.entries(files).map(([path, bytes]) => ({ path, size: bytes.length, sha256: sha256(bytes) })),
    });
  }
  return dataDir;
}

// 最小的合法 webp（RIFF....WEBP）。
const webp = (seed) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.from(seed)]);

test('组队大厅：招募帖以发布者昵称为联系方式，只有发布者能关闭', async (t) => {
  const server = await startServer({ database: ':memory:', dataDir: await seedGame(tmp(t)) });
  t.after(() => server.close());

  const created = await json(await call(server, '/v1/accounts', { method: 'POST', body: { nickname: '喵' } }));
  assert.equal(created.status, 201);
  const { loginSecret, playerId } = created.body;
  assert.deepEqual((await json(await call(server, '/v1/me', { secret: loginSecret }))).body, { playerId, nickname: '喵' });
  assert.equal((await call(server, '/v1/me', { secret: 'x'.repeat(43) })).status, 401);

  assert.equal((await call(server, '/v1/games/demo/rooms', { method: 'POST', body: { title: 'x' } })).status, 401);
  const room = await json(await call(server, '/v1/games/demo/rooms', { method: 'POST', secret: loginSecret, body: { title: '六人乱斗', note: '晚上九点' } }));
  assert.equal(room.status, 201);
  const listed = (await json(await call(server, '/v1/games/demo/rooms'))).body;
  assert.deepEqual({ ...listed[0], createdAt: undefined }, {
    kind: 'post', roomId: room.body.roomId, gameId: 'demo', title: '六人乱斗', note: '晚上九点', createdAt: undefined, owner: { playerId, nickname: '喵' },
  });

  // 改昵称后，招募帖显示新昵称。
  await call(server, '/v1/me', { method: 'PUT', secret: loginSecret, body: { nickname: '大喵' } });
  assert.equal((await json(await call(server, '/v1/games/demo/rooms'))).body[0].owner.nickname, '大喵');

  const status = (await json(await call(server, '/v1/game-status'))).body;
  assert.deepEqual(status.find((item) => item.gameId === 'demo'), { gameId: 'demo', rooms: 1, players: null, online: 0, lastOnlineAt: null });

  const other = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body;
  assert.equal((await call(server, `/v1/rooms/${room.body.roomId}`, { method: 'DELETE', secret: other.loginSecret })).status, 403);
  assert.equal((await call(server, `/v1/rooms/${room.body.roomId}`, { method: 'DELETE', secret: loginSecret })).status, 204);
});

test('在线状态：启动器上报正在玩的游戏，大厅显示在线人数和他人最近上线时间', async (t) => {
  const server = await startServer({ database: ':memory:', dataDir: await seedGame(tmp(t)) });
  t.after(() => server.close());
  const a = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body.loginSecret;
  const b = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body.loginSecret;
  const presence = (secret, games) => call(server, '/v1/me/presence', { method: 'PUT', secret, body: { games } });
  const demo = async (secret) => (await json(await call(server, '/v1/game-status', { secret }))).body.find((g) => g.gameId === 'demo');

  assert.equal((await presence(undefined, ['demo'])).status, 401);
  assert.equal((await presence(a, 'demo')).status, 400);
  assert.equal((await presence(a, ['demo', 'no.such.game'])).status, 204);
  assert.equal((await demo()).online, 1);
  assert.equal((await demo(a)).lastOnlineAt, null, '自己上线不算');
  const seen = (await demo(b)).lastOnlineAt;
  assert.ok(seen);

  // 心跳不改变上线时间；下线后人数归零。
  await presence(a, ['demo']);
  assert.equal((await demo(b)).lastOnlineAt, seen);
  await presence(b, ['demo']);
  assert.equal((await demo()).online, 2);
  await presence(a, []);
  await presence(b, []);
  assert.deepEqual(await demo(), { gameId: 'demo', rooms: 0, players: null, online: 0, lastOnlineAt: null });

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
  const server = await startServer({ database: ':memory:', dataDir: await seedGame(tmp(t)), minLauncherVersion: '1.0.5' });
  t.after(() => server.close());
  const old = await json(await call(server, '/v1/accounts', { method: 'POST' }));
  assert.equal(old.status, 426);
  assert.match(old.body.message, /版本过旧/);
  assert.equal((await call(server, '/v1/me/identities/demo', { method: 'PUT', headers: { 'X-DJM-Launcher': '1.0.4' } })).status, 426);
  assert.equal((await call(server, '/v1/games/demo/rooms', { method: 'POST', body: { title: 'x' } })).status, 426);
  assert.equal((await call(server, '/v1/games/demo/rooms')).status, 200);
  assert.equal((await call(server, '/v1/game-status')).status, 200);
  assert.equal((await call(server, '/v1/tickets/key')).status, 200);
  const created = await json(await call(server, '/v1/accounts', { method: 'POST', headers: { 'X-DJM-Launcher': '1.0.10' } }));
  assert.equal(created.status, 201);
});

test('统一身份：玩家 ID、唯一昵称、登录票据（签名可离线验证）', async (t) => {
  const server = await startServer({ database: ':memory:', dataDir: await seedGame(tmp(t)) });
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

  assert.equal((await call(server, '/v1/games/demo/tickets', { method: 'POST' })).status, 401);
  assert.equal((await call(server, '/v1/games/nope/tickets', { method: 'POST', secret: a.loginSecret })).status, 404);
  const issued = await json(await call(server, '/v1/games/demo/tickets', { method: 'POST', secret: a.loginSecret }));
  assert.equal(issued.status, 201);
  const { ticket } = issued.body;

  const verify = (body) => call(server, '/v1/tickets/verify', { method: 'POST', body }).then(json);
  const ok = await verify({ ticket, gameId: 'demo' });
  assert.equal(ok.status, 200);
  assert.deepEqual({ ...ok.body, expiresAt: undefined }, { playerId: a.playerId, nickname: '小喵', gameId: 'demo', expiresAt: undefined });
  assert.equal((await verify({ ticket, gameId: 'other' })).status, 401);
  assert.equal((await verify({ ticket })).status, 400);
  const [payload, signature] = ticket.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), nick: 'admin' })).toString('base64url');
  assert.equal((await verify({ ticket: `${forged}.${signature}`, gameId: 'demo' })).status, 401);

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
  const dataDir = await seedGame(tmp(t));
  const database = join(dataDir, 'lobby.sqlite');
  let server = await startServer({ database, dataDir });
  const account = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body;
  const { ticket } = (await json(await call(server, '/v1/games/demo/tickets', { method: 'POST', secret: account.loginSecret }))).body;
  await server.close();
  server = await startServer({ database, dataDir });
  t.after(() => server.close());
  assert.equal((await call(server, '/v1/tickets/verify', { method: 'POST', body: { ticket, gameId: 'demo' } })).status, 200);
  // 玩家 ID 保存在数据库中，重启后不变。
  assert.equal((await json(await call(server, '/v1/me', { secret: account.loginSecret }))).body.playerId, account.playerId);
});

test('实时房间：游戏服务器用发布密钥上报，大厅显示，超时消失', async (t) => {
  const dataDir = tmp(t);
  const { createDevStore } = require('../server/dev-store.cjs');
  const store = createDevStore({ dataDir });
  const owner = store.addDeveloper('小王');
  const platform = store.addDeveloper('平台');
  store.grant('平台', 'demo');
  await seedGame(dataDir, { id: 'demo' });
  const server = await startServer({ database: ':memory:', dataDir });
  t.after(() => server.close());

  const report = (token, gameId, body) => call(server, `/v1/dev/games/${gameId}/rooms`, { method: 'PUT', secret: token, body }).then(json);
  const rooms = [
    { id: 'AB12', title: '小喵的房间', players: 2, maxPlayers: 6 },
    { id: 'CD34', title: '高手局', players: 4, maxPlayers: 4, status: 'playing', note: '天梯' },
  ];
  // 没有授权的密钥不能为别人的游戏上报。
  assert.equal((await report(owner, 'demo', { rooms })).status, 403);
  assert.equal((await report('djm_' + 'x'.repeat(43), 'demo', { rooms })).status, 401);
  assert.equal((await report(platform, 'demo', { rooms: [{ id: 'a b', title: 'x', players: 0, maxPlayers: 2 }] })).status, 400);
  assert.equal((await report(platform, 'demo', { rooms: [{ id: 'A', title: 'x', players: 3, maxPlayers: 2 }] })).status, 400);
  const ok = await report(platform, 'demo', { server: 'cn-121', rooms });
  assert.deepEqual(ok.body, { accepted: 2, ttlSeconds: 90 });

  const listed = (await json(await call(server, '/v1/games/demo/rooms'))).body;
  assert.deepEqual(listed.map((r) => [r.kind, r.roomId, r.players, r.maxPlayers, r.status, r.joinable, r.note]), [
    ['live', 'AB12', 2, 6, 'waiting', true, ''],
    ['live', 'CD34', 4, 4, 'playing', false, '天梯'],
  ]);
  const status = (await json(await call(server, '/v1/game-status'))).body;
  assert.deepEqual(status.find((g) => g.gameId === 'demo'), { gameId: 'demo', rooms: 2, players: 6, online: 0, lastOnlineAt: null });

  // 整表替换：空列表即清空该服务器的房间。
  await report(platform, 'demo', { server: 'cn-121', rooms: [] });
  assert.deepEqual((await json(await call(server, '/v1/games/demo/rooms'))).body, []);

  const { createLiveRooms } = require('../server/live-rooms.cjs');
  let clock = 0;
  const live = createLiveRooms({ ttl: 1000, now: () => clock });
  live.report('g', { rooms });
  clock = 999;
  assert.equal(live.list('g').length, 2);
  clock = 1001;
  assert.equal(live.list('g').length, 0);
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
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), launcherUpdateDir: dir });
  t.after(() => server.close());

  for (const path of ['/windows/x86_64/1.0.1', '/windows/x86_64/1.0.2', '/windows/x86_64/1.0.1.0', '/linux/x86_64/1.0.0', '/windows/aarch64/1.0.0']) {
    assert.equal((await call(server, `/v1/launcher/update${path}`)).status, 204, path);
  }
  assert.equal((await call(server, '/v1/launcher/update/windows/x86_64/abc')).status, 400);

  // 没有 latest.json 时同样没有更新。
  const empty = await startServer({ database: ':memory:', dataDir: tmp(t), launcherUpdateDir: join(dir, 'missing') });
  t.after(() => empty.close());
  assert.equal((await call(empty, '/v1/launcher/update/windows/x86_64/1.0.0')).status, 204);
});

test('启动器更新：有新版本时返回 Tauri 更新信息，安装包支持 Range', async (t) => {
  const { dir, setup, file } = launcherUpdateFixture(t, '1.10.0');
  const server = await startServer({ database: ':memory:', dataDir: tmp(t), launcherUpdateDir: dir });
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
  const pub = await startServer({ database: ':memory:', dataDir: tmp(t), launcherUpdateDir: dir, publicUrl: 'https://djm.example.com/' });
  t.after(() => pub.close());
  const body = (await json(await call(pub, '/v1/launcher/update/windows/x86_64/1.0.0'))).body;
  assert.equal(body.url, `https://djm.example.com/launcher/${encodeURIComponent(file)}`);
});

test('开发者发布：上传文件、商店条目、版本校验，启动器目录与清单随之更新', async (t) => {
  const dataDir = tmp(t);
  const { createDevStore } = require('../server/dev-store.cjs');
  const token = createDevStore({ dataDir }).addDeveloper('小王');
  const other = createDevStore({ dataDir }).addDeveloper('小李');
  const server = await startServer({ database: ':memory:', dataDir });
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

  // ID 格式；图片必须是真图片。
  assert.equal((await dev('PUT', '/v1/dev/games/Bad.ID/catalog', { name: 'x', artwork: sha256(art) })).status, 400);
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
  assert.deepEqual(catalog.map((g) => g.id), ['my-game']);
  assert.equal(catalog[0].status, 'released');
  assert.equal((await json(await call(server, '/v1/game-status'))).body.length, 1);
  assert.equal((await call(server, '/v1/games/no-such-game/package')).status, 404);
  assert.equal((await call(server, '/v1/games/my-game/rooms')).status, 200);

  const manifest = (await json(await call(server, '/v1/games/my-game/package'))).body;
  assert.equal(manifest.version, '1.0.0');
  assert.deepEqual((await json(await call(server, '/v1/games/versions'))).body, { games: { 'my-game': '1.0.0' } });
  assert.deepEqual(manifest.args, ['--launcher']);
  const big = manifest.files.find((f) => f.path === 'data/大.pak');
  assert.equal(big.url, `/blobs/${sha256(pak)}`);
  const part = await call(server, big.url, { headers: { Range: 'bytes=100-' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, pak.length - 100);

  // 隐藏后不在目录中，但已安装的玩家仍能更新。
  await dev('PUT', '/v1/dev/games/my-game/catalog', { name: '我的游戏', artwork: sha256(art), hidden: true });
  assert.deepEqual((await json(await call(server, '/v1/catalog'))).body, []);
  assert.equal((await call(server, '/v1/games/my-game/package')).status, 200);
  assert.deepEqual((await json(await call(server, '/v1/games/versions'))).body.games, { 'my-game': '1.0.0' });
});

test('开发者发布工具：store + release + status', async (t) => {
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const dataDir = tmp(t);
  const token = require('../server/dev-store.cjs').createDevStore({ dataDir }).addDeveloper('小王');
  const server = await startServer({ database: ':memory:', dataDir });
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

test('合包：小文件合成包，清单带包内位置；旧版启动器仍可逐个下载；内容不符的版本被拒绝', async (t) => {
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const { zstdCompressSync } = require('node:zlib');
  const dataDir = tmp(t);
  const store = require('../server/dev-store.cjs').createDevStore({ dataDir });
  const token = store.addDeveloper('合包');
  const server = await startServer({ database: ':memory:', dataDir });
  t.after(() => server.close());

  const project = tmp(t);
  mkdirSync(join(project, 'build', 'img'), { recursive: true });
  const text = Buffer.from('{"tiles":[' + '1,0,0,1,'.repeat(4000) + '1]}');
  const big = Buffer.alloc(2 * 1024 ** 2, 7);
  writeFileSync(join(project, 'build', 'Game.exe'), 'MZ');
  writeFileSync(join(project, 'build', 'map.json'), text);
  writeFileSync(join(project, 'build', 'img', 'a.webp'), webp('aaaa'.repeat(100)));
  writeFileSync(join(project, 'build', 'img', 'same.webp'), webp('aaaa'.repeat(100)));
  writeFileSync(join(project, 'build', 'big.bin'), big);
  writeFileSync(join(project, 'djm.json'), JSON.stringify({ server: server.url, game: 'packed', build: 'build', exe: 'Game.exe' }));
  const cli = (...args) => promisify(execFile)(process.execPath, [join(__dirname, '..', 'tools', 'djm-publish.cjs'), ...args], { cwd: project, env: { ...process.env, DJM_TOKEN: token } });
  assert.match((await cli('release', '1.0.0')).stdout, /合包：4 个小文件 → 1 个包.*另有 1 个文件单独下载/s);

  const manifest = (await json(await call(server, '/v1/games/packed/package'))).body;
  const byPath = Object.fromEntries(manifest.files.map((f) => [f.path, f]));
  assert.equal(manifest.packs.length, 1);
  const [pack] = manifest.packs;
  assert.equal(byPath['big.bin'].pack, undefined);
  assert.equal(byPath['map.json'].pack, pack.sha256);
  assert.equal(byPath['map.json'].encoding, 'zstd');
  assert.ok(byPath['map.json'].length < text.length / 10);
  assert.equal(byPath['img/a.webp'].encoding, undefined);
  assert.equal(byPath['img/a.webp'].offset, byPath['img/same.webp'].offset);

  // 新版启动器：按区间下载合包。
  const packed = byPath['img/a.webp'];
  const range = await call(server, pack.url, { headers: { Range: `bytes=${packed.offset}-${packed.offset + packed.length - 1}` } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), webp('aaaa'.repeat(100)));
  // 旧版启动器：逐个文件下载（服务端从包里取出、解压），也支持续传。
  for (const [path, bytes] of [['map.json', text], ['img/a.webp', webp('aaaa'.repeat(100))], ['big.bin', big]]) {
    const whole = await call(server, byPath[path].url);
    assert.equal(whole.status, 200);
    assert.deepEqual(Buffer.from(await whole.arrayBuffer()), bytes, path);
  }
  const tail = await call(server, byPath['map.json'].url, { headers: { Range: 'bytes=10-' } });
  assert.equal(tail.status, 206);
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), text.subarray(10));

  // 清单中的位置与包的内容不符：拒绝发布。
  const developer = store.authenticate(`Bearer ${token}`);
  const bogus = zstdCompressSync(Buffer.from('not the map'));
  const put = (bytes) => store.putBlob(sha256(bytes), Object.assign(Readable.from([bytes]), { headers: { 'content-length': String(bytes.length) } }));
  const exe = Buffer.from('MZ');
  const bogusPack = Buffer.concat([exe, bogus]);
  await put(bogusPack);
  const release = (files) => store.publish(developer, 'packed', { version: '1.0.1', exe: 'Game.exe', packs: [{ sha256: sha256(bogusPack), size: bogusPack.length }], files });
  const exeEntry = { path: 'Game.exe', size: 2, sha256: sha256(exe), pack: sha256(bogusPack), offset: 0, length: 2 };
  await assert.rejects(release([exeEntry, { path: 'map.json', size: text.length, sha256: sha256(text), pack: sha256(bogusPack), offset: 2, length: bogus.length, encoding: 'zstd' }]), /与清单不一致/);
  await assert.rejects(release([exeEntry, { path: 'map.json', size: text.length, sha256: sha256(text), pack: sha256(bogusPack), offset: 2, length: bogusPack.length }]), /位置无效/);
  await assert.rejects(release([{ ...exeEntry, pack: sha256('other') }]), /不在 packs 中/);
});

test('下载中转：设置 blobBase 后清单中的下载地址指向中转，本服务仍可直接下载', async (t) => {
  const exe = Buffer.from('MZ mirror');
  const dataDir = await seedGame(tmp(t), { id: 'mirrored', files: { 'Game.exe': exe } });
  const server = await startServer({ database: ':memory:', dataDir, blobBase: 'https://mirror.example:9443' });
  t.after(() => server.close());
  const manifest = (await json(await call(server, '/v1/games/mirrored/package'))).body;
  assert.equal(manifest.files[0].url, `https://mirror.example:9443/blobs/${sha256(exe)}`);
  assert.equal((await call(server, `/blobs/${sha256(exe)}`)).status, 200);
});

// 模拟开发者自己的下载源：静态文件服务器（支持 Range）。
async function staticServer(t, root) {
  const http = require('node:http');
  const { readFileSync, existsSync, statSync } = require('node:fs');
  const server = http.createServer((req, res) => {
    const path = join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!existsSync(path) || !statSync(path).isFile()) { res.writeHead(404); res.end(); return; }
    const data = readFileSync(path);
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    if (m) {
      const end = m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
      res.writeHead(206, { 'Content-Range': `bytes ${m[1]}-${end}/${data.length}`, 'Content-Length': end - Number(m[1]) + 1 });
      res.end(data.subarray(Number(m[1]), end + 1));
    } else {
      res.writeHead(200, { 'Content-Length': data.length });
      res.end(data);
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('开发者下载源：合包导出后上传到自己的服务器、按路径下载；可选平台备用；内容不符时拒绝', async (t) => {
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const { cpSync, readdirSync } = require('node:fs');
  const dataDir = tmp(t);
  const store = require('../server/dev-store.cjs').createDevStore({ dataDir });
  const token = store.addDeveloper('自建下载源');
  const server = await startServer({ database: ':memory:', dataDir, blobBase: 'https://mirror.example:9443' });
  t.after(() => server.close());
  const cdnRoot = tmp(t);
  const cdn = await staticServer(t, cdnRoot);

  const project = tmp(t);
  mkdirSync(join(project, 'build', 'data'), { recursive: true });
  const text = Buffer.from('{"map":[' + '0,1,'.repeat(3000) + '0]}');
  const big = Buffer.alloc(2 * 1024 ** 2, 3);
  writeFileSync(join(project, 'build', 'Game.exe'), 'MZ cdn');
  writeFileSync(join(project, 'build', 'data', 'map 1.json'), text);
  writeFileSync(join(project, 'build', 'data', 'big.bin'), big);
  const cli = (...args) => promisify(execFile)(process.execPath, [join(__dirname, '..', 'tools', 'djm-publish.cjs'), ...args], { cwd: project, env: { ...process.env, DJM_TOKEN: token } });
  const config = (download) => writeFileSync(join(project, 'djm.json'), JSON.stringify({ server: server.url, game: 'self-hosted', build: 'build', exe: 'Game.exe', download }));

  // 合包，不上传到平台：下载源上还没有文件时导出并停下。
  mkdirSync(join(cdnRoot, 'packs'));
  config({ base: `${cdn}/packs`, mode: 'packs' });
  await assert.rejects(cli('release', '1.0.0'), /下载源上还缺 2 个文件.*已导出到/s);
  assert.equal(readdirSync(join(project, 'djm-export')).length, 2);
  cpSync(join(project, 'djm-export'), join(cdnRoot, 'packs'), { recursive: true });
  assert.match((await cli('release', '1.0.0')).stdout, /下载源上 2 个文件已齐全.*玩家从 http:\/\/127\.0\.0\.1:\d+\/packs\/ 下载（平台上没有备用副本）/s);
  let manifest = (await json(await call(server, '/v1/games/self-hosted/package'))).body;
  const [pack] = manifest.packs;
  assert.ok(pack.url.startsWith(`${cdn}/packs/`) && pack.fallback === undefined);
  const map = manifest.files.find((f) => f.path === 'data/map 1.json');
  assert.equal(map.pack, pack.sha256);
  assert.equal(manifest.files.find((f) => f.path === 'data/big.bin').url, `${cdn}/packs/${sha256(big)}`);
  assert.equal(store.missingBlobs([{ sha256: pack.sha256, size: pack.size }]).length, 1, '平台上没有合包');

  // 按路径，同时上传到平台：平台地址作为备用。
  cpSync(join(project, 'build'), join(cdnRoot, 'v2'), { recursive: true });
  config({ base: `${cdn}/v2/`, mode: 'files', upload: true });
  assert.match((await cli('release', '1.0.1')).stdout, /失败时改从平台下载/);
  manifest = (await json(await call(server, '/v1/games/self-hosted/package'))).body;
  const map2 = manifest.files.find((f) => f.path === 'data/map 1.json');
  assert.equal(map2.url, `${cdn}/v2/data/map%201.json`);
  assert.equal(map2.fallback, `https://mirror.example:9443/blobs/${sha256(text)}`);
  assert.equal(manifest.packs, undefined);

  // 下载源上的文件与清单不符：拒绝发布。
  writeFileSync(join(cdnRoot, 'v2', 'Game.exe'), 'MZ tampered');
  const developer = store.authenticate(`Bearer ${token}`);
  const exe = Buffer.from('MZ cdn');
  await assert.rejects(store.publish(developer, 'self-hosted', {
    version: '1.0.2', exe: 'Game.exe', download: { base: `${cdn}/v2/`, mode: 'files' },
    files: [{ path: 'Game.exe', size: exe.length, sha256: sha256(exe) }],
  }), /不一致/);
  await assert.rejects(store.publish(developer, 'self-hosted', {
    version: '1.0.2', exe: 'Game.exe', download: { base: 'ftp://x/', mode: 'files' },
    files: [{ path: 'Game.exe', size: exe.length, sha256: sha256(exe) }],
  }), /download\.base/);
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
  const dataDir = await seedGame(tmp(t), { files: { 'Game.exe': Buffer.from('MZ'), 'data/big.bin': Buffer.alloc(3_000_000, 7) } });
  const server = await startServer({ database: ':memory:', dataDir, tls: { cert: join(dir, 'cert.pem'), key: join(dir, 'key.pem') } });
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
  assert.equal(JSON.parse(catalog.body)[0].id, 'demo');

  const manifest = JSON.parse((await h2get('/v1/games/demo/package')).body);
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

// ---------- 云存档 ----------

// DJMSAVE1 归档（与启动器 src-tauri/src/cloud_save.rs 相同的格式）。
function saveArchive(files, modifiedAt = '2026-12-01T20:31:05+08:00') {
  const entries = Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
  const header = { v: 1, modifiedAt, files: entries.map(({ path, bytes }) => ({ path, size: bytes.length, sha256: sha256(bytes), modifiedAt })) };
  return Buffer.concat([Buffer.from('DJMSAVE1\n'), Buffer.from(JSON.stringify(header)), Buffer.from('\n'), ...entries.map((e) => e.bytes)]);
}

test('云存档：版本声明存档位置，校验占位符与 include', async (t) => {
  const dataDir = tmp(t);
  const { createDevStore } = require('../server/dev-store.cjs');
  const token = createDevStore({ dataDir }).addDeveloper('小王');
  const server = await startServer({ database: ':memory:', dataDir });
  t.after(() => server.close());
  const exe = Buffer.from('MZ');
  await fetch(`${server.url}/v1/dev/blobs/${sha256(exe)}`, { method: 'PUT', body: exe, headers: { Authorization: `Bearer ${token}` } });
  const release = (version, saves) => call(server, '/v1/dev/games/save-game/releases', {
    method: 'POST', secret: token, body: { version, exe: 'G.exe', files: [{ path: 'G.exe', size: 2, sha256: sha256(exe) }], saves },
  });
  for (const bad of [{ root: 'C:/Users/x' }, { root: '{appdata}/../x' }, { root: '{temp}/x' }, { root: '{install}' }, { root: '{appdata}/G', include: ['../x'] }]) {
    assert.equal((await release('1.0.0', bad)).status, 400, JSON.stringify(bad));
  }
  const ok = await json(await release('1.0.0', { root: '{appdata}/我的游戏', include: ['saves', '*.cfg'], exclude: ['logs'] }));
  assert.equal(ok.status, 201);
  assert.equal(ok.body.cloudSave, true);
  const manifest = (await json(await call(server, '/v1/games/save-game/package'))).body;
  assert.deepEqual(manifest.saves, { root: '{appdata}/我的游戏', include: ['saves', '*.cfg'], exclude: ['logs'], upload: 'game' });
  assert.equal((await release('1.0.1', { root: '{appdata}/G', upload: 'sometimes' })).status, 400);
  assert.equal((await release('1.0.1', { root: '{install}', include: ['saves'], upload: 'exit' })).status, 201);
  assert.equal((await json(await call(server, '/v1/games/save-game/package'))).body.saves.upload, 'exit');
  // 新版本不再声明时，清单里也没有。
  assert.equal((await release('1.0.2')).status, 201);
  assert.equal((await json(await call(server, '/v1/games/save-game/package'))).body.saves, undefined);
});

test('云存档：上传、北京时间、多设备冲突、历史、下载与删除', async (t) => {
  const files = { 'Game.exe': Buffer.from('MZ') };
  const dataDir = await seedGame(tmp(t), { id: 'demo', files, saves: { root: '{appdata}/Demo' } });
  await seedGame(dataDir, { id: 'plain', files });
  // 假时钟：每次上传前前进 61 秒，避开两次上传的最短间隔（频率限制另有测试）。
  let clock = Date.now();
  const server = await startServer({ database: ':memory:', dataDir, clock: () => clock });
  t.after(() => server.close());
  const { loginSecret: secret } = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body;
  const { loginSecret: otherSecret } = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body;
  const empty = (body) => assert.deepEqual({ current: body.current, history: body.history }, { current: null, history: [] });
  const upload = (archive, base, key = secret, game = 'demo') => (clock += 61_000) && fetch(`${server.url}/v1/me/saves/${game}?base=${base}&device=${encodeURIComponent('客厅电脑')}`, {
    method: 'PUT', body: archive, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/octet-stream' },
  });

  assert.equal((await call(server, '/v1/me/saves')).status, 401);
  assert.deepEqual((await json(await call(server, '/v1/me/saves', { secret }))).body, { saves: [] });
  const fresh = (await json(await call(server, '/v1/me/saves/demo', { secret }))).body;
  empty(fresh);
  assert.deepEqual(fresh.limits, { maxBytes: 32 * 1024 ** 2, maxFiles: 2000, history: 3, minIntervalSeconds: 60, dailyUploads: 60 });
  assert.equal(fresh.nextAllowedAt, null);
  assert.equal((await call(server, '/v1/me/saves/nope', { secret })).status, 404);

  // 没有声明存档的游戏不能上传；格式错误、缺少 base 被拒绝。
  const first = saveArchive({ 'slot1.sav': 'level 1', 'cfg/options.ini': 'vol=3' });
  assert.equal((await upload(first, 'none', secret, 'plain')).status, 403);
  assert.equal((await upload(Buffer.from('garbage'), 'none')).status, 400);
  assert.equal((await upload(first, '')).status, 400);
  const tampered = Buffer.from(first);
  tampered[tampered.length - 1] ^= 1;
  assert.equal((await upload(tampered, 'none')).status, 400);
  assert.equal((await upload(saveArchive({ '../evil': 'x' }), 'none')).status, 400);

  const created = await json(await upload(first, 'none'));
  assert.equal(created.status, 201);
  const meta = created.body;
  assert.equal(meta.files, 2);
  assert.equal(meta.device, '客厅电脑');
  assert.equal(meta.modifiedAt, '2026-12-01T20:31:05+08:00');
  assert.match(meta.uploadedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
  // 北京时间 = UTC + 8 小时。
  assert.ok(Math.abs(Date.parse(meta.uploadedAt) - clock) < 1000);
  assert.equal(meta.trigger, 'game');
  assert.equal(meta.label, '');
  assert.equal(new Date(Date.parse(meta.uploadedAt) + 8 * 3600_000).toISOString().slice(11, 19), meta.uploadedAt.slice(11, 19));
  // 指纹只取决于路径和内容（顺序无关）。
  const { fingerprint } = require('../server/cloud-saves.cjs');
  assert.equal(meta.fingerprint, fingerprint([{ path: 'cfg/options.ini', sha256: sha256('vol=3') }, { path: 'slot1.sav', sha256: sha256('level 1') }]));

  // 别的玩家看不到。
  empty((await json(await call(server, '/v1/me/saves/demo', { secret: otherSecret }))).body);

  // 另一台设备以过时的 base 上传：409，并告诉它云端现在的存档。
  const stale = await json(await upload(saveArchive({ 'slot1.sav': 'level 9' }), 'none'));
  assert.equal(stale.status, 409);
  assert.equal(stale.body.current.fingerprint, meta.fingerprint);
  // 内容没变：200，不产生新历史。
  assert.equal((await upload(saveArchive({ 'cfg/options.ini': 'vol=3', 'slot1.sav': 'level 1' }), meta.fingerprint)).status, 200);

  // 连续上传，只保留 3 份。
  let base = meta.fingerprint;
  for (const level of [2, 3, 4]) {
    const next = await json(await upload(saveArchive({ 'slot1.sav': `level ${level}` }, `2026-12-0${level}T08:00:00+08:00`), base));
    assert.equal(next.status, 201);
    base = next.body.fingerprint;
  }
  const state = (await json(await call(server, '/v1/me/saves/demo', { secret }))).body;
  assert.equal(state.current.fingerprint, base);
  assert.equal(state.current.modifiedAt, '2026-12-04T08:00:00+08:00');
  assert.equal(state.history.length, 2);
  assert.deepEqual((await json(await call(server, '/v1/me/saves', { secret }))).body.saves.map((s) => s.gameId), ['demo']);

  // 下载当前存档与历史存档；电脑时钟超前时，修改时间不晚于上传时间。
  const data = await call(server, '/v1/me/saves/demo/data', { secret });
  assert.equal(data.status, 200);
  assert.equal(data.headers.get('x-djm-save-fingerprint'), base);
  assert.deepEqual(Buffer.from(await data.arrayBuffer()), saveArchive({ 'slot1.sav': 'level 4' }, '2026-12-04T08:00:00+08:00'));
  const old = await call(server, `/v1/me/saves/demo/data?sha256=${state.history[1].sha256}`, { secret });
  assert.equal(old.status, 200);
  assert.equal((await call(server, `/v1/me/saves/demo/data?sha256=${meta.sha256}`, { secret })).status, 404);
  const future = await json(await upload(saveArchive({ 'slot1.sav': 'level 5' }, '2099-01-01T00:00:00+08:00'), base));
  assert.equal(future.body.modifiedAt, future.body.uploadedAt);

  assert.equal((await call(server, '/v1/me/saves/demo', { method: 'DELETE', secret })).status, 204);
  empty((await json(await call(server, '/v1/me/saves/demo', { secret }))).body);
  assert.deepEqual((await json(await call(server, '/v1/me/saves', { secret }))).body, { saves: [] });
  assert.equal((await call(server, '/v1/me/saves/demo/data', { secret })).status, 404);
});

test('云存档：存档点名称、两次上传的最短间隔与每天次数上限（北京时间）', async (t) => {
  const files = { 'Game.exe': Buffer.from('MZ') };
  const dataDir = await seedGame(tmp(t), { id: 'demo', files, saves: { root: '{appdata}/Demo' } });
  // 北京时间 2026-12-02 08:00。
  let clock = Date.parse('2026-12-02T08:00:00+08:00');
  const server = await startServer({ database: ':memory:', dataDir, clock: () => clock });
  t.after(() => server.close());
  const { loginSecret: secret } = (await json(await call(server, '/v1/accounts', { method: 'POST' }))).body;
  let base = 'none';
  let n = 0;
  const upload = async (query = '') => {
    n += 1;
    const res = await fetch(`${server.url}/v1/me/saves/demo?base=${base}${query}`, {
      method: 'PUT', body: saveArchive({ 'slot.sav': `save ${n}` }, '2026-12-01T00:00:00+08:00'), headers: { Authorization: `Bearer ${secret}` },
    });
    const out = { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json() };
    if (out.status === 201) base = out.body.fingerprint;
    return out;
  };

  const first = await upload(`&label=${encodeURIComponent('第 3 关 Boss 前')}&trigger=exit`);
  assert.equal(first.status, 201);
  assert.equal(first.body.label, '第 3 关 Boss 前');
  assert.equal(first.body.trigger, 'exit');
  // 60 秒内再次上传：429，告诉启动器什么时候可以再传（北京时间）。
  clock += 30_000;
  const soon = await upload();
  assert.equal(soon.status, 429);
  assert.equal(soon.retryAfter, '30');
  assert.equal(soon.body.retryAfter, 30);
  assert.equal(soon.body.nextAllowedAt, '2026-12-02T08:01:00+08:00');
  assert.match(soon.body.message, /太频繁/);
  assert.equal((await json(await call(server, '/v1/me/saves/demo', { secret }))).body.nextAllowedAt, '2026-12-02T08:01:00+08:00');
  // 内容没变的上传不受限制，也不计次。
  const same = await fetch(`${server.url}/v1/me/saves/demo?base=${base}`, {
    method: 'PUT', body: saveArchive({ 'slot.sav': 'save 1' }), headers: { Authorization: `Bearer ${secret}` },
  });
  assert.equal(same.status, 200);
  clock += 31_000;
  assert.equal((await upload()).status, 201);

  // 当天用完 60 次后 429；删除云存档不会重置次数；北京时间零点后恢复。
  for (let i = 2; i < 60; i += 1) {
    clock += 60_000;
    assert.equal((await upload()).status, 201, `第 ${i + 1} 次`);
  }
  clock += 60_000;
  const over = await upload();
  assert.equal(over.status, 429);
  assert.match(over.body.message, /今天/);
  assert.equal(over.body.nextAllowedAt, '2026-12-03T00:00:00+08:00');
  assert.equal((await call(server, '/v1/me/saves/demo', { method: 'DELETE', secret })).status, 204);
  base = 'none';
  assert.equal((await upload()).status, 429);
  clock = Date.parse('2026-12-03T00:00:00+08:00');
  assert.equal((await upload()).status, 201);
});

test('云存档：旧版启动器收到 426', async (t) => {
  const server = await startServer({ database: ':memory:', dataDir: await seedGame(tmp(t)), minLauncherVersion: '1.0.7' });
  t.after(() => server.close());
  assert.equal((await call(server, '/v1/me/saves', { headers: { 'X-DJM-Launcher': '1.0.6' } })).status, 426);
  assert.equal((await call(server, '/v1/me/saves', { headers: { 'X-DJM-Launcher': '1.0.7' } })).status, 401);
});
