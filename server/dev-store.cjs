'use strict';

// 开发者自助发布：发布密钥 → 游戏条目（商店图文）+ 版本（文件清单），文件按 SHA-256 内容寻址存储。
// 平台不审核，只做基本校验：路径安全、哈希与大小一致、版本递增、数量与大小上限、图片格式。
//
// 数据目录 <dataDir>/dev/：
//   developers.json   [{ name, verifier, maxGames, createdAt }]（只存密钥的 SHA-256）
//   games/<id>.json   { id, owner, createdAt, catalog, release }
//   blobs/<aa>/<sha>  文件内容（单独上传的文件，或合包）
//   tmp/              上传中的文件
//
// 合包：发布工具把小文件逐个（可选 zstd 压缩）首尾相接写成「包」，包也按 SHA-256 存储；清单中这些文件带
// pack/offset/length/encoding，启动器按包整段下载后拆开。旧版启动器仍按 /blobs/<文件 sha> 逐个下载，
// 由服务端从包里取出（见 blobFile）。
//
// 开发者下载源（可选，release.download = { base, mode }）：文件放在开发者自己的服务器 / CDN 上，清单中的下载地址指向
// 那里（files：base + 文件路径；packs：base + sha256，含合包），平台只保存清单。开发者同时把文件上传到平台时
// （release.hosted），清单另给出平台地址作为 fallback。发布时服务端抽查开发者地址上的几个文件，哈希必须一致。
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } = require('node:fs');
const { readFile } = require('node:fs/promises');
const { Readable } = require('node:stream');
const { zstdDecompressSync } = require('node:zlib');
const { join } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { validateSaves } = require('./cloud-saves.cjs');

// 清单路径：相对、以 / 分隔、无 . 和 ..，且不能写入启动器的记录目录。
function safePath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 512
    && !path.startsWith('/') && !/[\\:\0]/.test(path)
    && path.split('/').every((part) => part && part !== '.' && part !== '..')
    && path.split('/')[0] !== '.launcher' && path !== 'config.ini';
}

const LIMITS = {
  fileBytes: 4 * 1024 ** 3,
  releaseBytes: 8 * 1024 ** 3,
  releaseFiles: 50_000,
  imageBytes: 5 * 1024 ** 2,
  freeDiskBytes: 2 * 1024 ** 3,
  maxGames: 50,
  blobGraceMs: 48 * 3600_000,
  packBytes: 256 * 1024 ** 2,
  // zstd 压缩的条目解压时整个放进内存，所以限制大小。
  zstdEntryBytes: 16 * 1024 ** 2,
  // 发布时抽查开发者下载源：最多抽这么多个文件，单个不超过这么大。
  remoteSamples: 6,
  remoteSampleBytes: 16 * 1024 ** 2,
};
const ID = /^[a-z0-9][a-z0-9-]{1,31}$/;
const SHA = /^[0-9a-f]{64}$/;
const VERSION = /^\d{1,9}(\.\d{1,9}){0,3}$/;
const NEWS_KINDS = ['活动', '公告', '资讯'];

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

function compareVersions(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

function str(value, label, max, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw fail(400, `${label} 必填。`);
    return undefined;
  }
  if (typeof value !== 'string' || value.length > max || /[\0-\x08\x0b-\x1f]/.test(value)) {
    throw fail(400, `${label} 必须是不超过 ${max} 个字符的文本。`);
  }
  return value;
}

function imageType(path) {
  const fd = readFileSync(path).subarray(0, 12);
  if (fd[0] === 0x89 && fd.subarray(1, 4).toString() === 'PNG') return 'png';
  if (fd[0] === 0xff && fd[1] === 0xd8) return 'jpg';
  if (fd.subarray(0, 4).toString() === 'RIFF' && fd.subarray(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}

// blobBase：下载中转（例如 https://us.pheobe.net:9443，缓存 /blobs/ 的反向代理），清单中的下载地址指向它；
// 不设置时为相对地址（本服务）。
// 开发者下载源中文件的地址。
function externalUrl(download, file) {
  if (download.mode === 'files') return download.base + file.path.split('/').map(encodeURIComponent).join('/');
  return download.base + (file.pack ?? file.sha256);
}

function validateDownload(download) {
  if (download === undefined || download === null) return null;
  if (typeof download !== 'object' || Array.isArray(download)) throw fail(400, 'download 格式错误。');
  const { base, mode = 'packs' } = download;
  let url;
  try { url = new URL(base); } catch { throw fail(400, 'download.base 必须是 http(s) 地址。'); }
  if (!['https:', 'http:'].includes(url.protocol) || base.length > 512 || url.search || url.hash) throw fail(400, 'download.base 必须是 http(s) 地址（不带 ? 和 #）。');
  if (!['files', 'packs'].includes(mode)) throw fail(400, 'download.mode 只能是 files 或 packs。');
  return { base: base.endsWith('/') ? base : `${base}/`, mode };
}

// 下载开发者源上的一段内容（整个文件或 Range），带超时。
async function fetchBytes(url, range) {
  const response = await fetch(url, { headers: range ? { Range: `bytes=${range[0]}-${range[1]}` } : {}, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  // 不支持 Range 的服务器返回整个文件。
  return range && response.status === 200 ? data.subarray(range[0], range[1] + 1) : data;
}

function createDevStore({ dataDir, blobBase = '' }) {
  const root = join(dataDir, 'dev');
  const dirs = { games: join(root, 'games'), blobs: join(root, 'blobs'), tmp: join(root, 'tmp') };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  // 清理上次未完成的上传（只删一天以前的，避免与同一目录上运行的另一个进程冲突）。
  for (const name of readdirSync(dirs.tmp)) {
    const full = join(dirs.tmp, name);
    if (Date.now() - statSync(full).mtimeMs > 24 * 3600_000) rmSync(full, { force: true });
  }
  const developersFile = join(root, 'developers.json');

  const digest = (token) => createHash('sha256').update(token).digest();
  const blobPath = (sha) => join(dirs.blobs, sha.slice(0, 2), sha);
  const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);
  const writeJson = (file, value) => {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value, null, 2));
    renameSync(tmp, file);
  };

  // 游戏记录常驻内存（数量很少），修改时整体写回。
  const games = new Map();
  for (const name of readdirSync(dirs.games)) {
    if (name.endsWith('.json')) {
      const game = readJson(join(dirs.games, name));
      games.set(game.id, game);
    }
  }
  let referencedCache = null;
  const saveGame = (game) => { games.set(game.id, game); referencedCache = null; writeJson(join(dirs.games, `${game.id}.json`), game); };

  // ---------- 开发者 ----------

  function addDeveloper(name, { maxGames = LIMITS.maxGames } = {}) {
    str(name, '开发者名称', 40, { required: true });
    const developers = readJson(developersFile, []);
    if (developers.some((d) => d.name === name)) throw new Error(`已存在开发者 ${name}`);
    const token = `djm_${randomBytes(32).toString('base64url')}`;
    developers.push({ name, verifier: digest(token).toString('hex'), maxGames, createdAt: new Date().toISOString() });
    writeJson(developersFile, developers);
    return token;
  }

  function removeDeveloper(name) {
    const developers = readJson(developersFile, []);
    writeJson(developersFile, developers.filter((d) => d.name !== name));
  }

  function authenticate(authorization) {
    const token = /^Bearer (djm_[A-Za-z0-9_-]{43})$/.exec(authorization ?? '')?.[1];
    if (token) {
      const hash = digest(token);
      const developer = readJson(developersFile, []).find((d) => timingSafeEqual(Buffer.from(d.verifier, 'hex'), hash));
      if (developer) return developer;
    }
    throw fail(401, '发布密钥无效。');
  }

  // 取得开发者自己的游戏；不存在时登记（占用 ID）。
  function ownGame(developer, id, { create = false } = {}) {
    if (!ID.test(id)) throw fail(400, '游戏 ID 只能用小写字母、数字和 -，2–32 个字符。');
    const game = games.get(id);
    if (game) {
      if (game.owner !== developer.name) throw fail(403, '这个游戏 ID 已被其他开发者使用。');
      return game;
    }
    if (!create) throw fail(404, '游戏不存在。');
    const owned = [...games.values()].filter((g) => g.owner === developer.name).length;
    if (owned >= (developer.maxGames ?? LIMITS.maxGames)) throw fail(403, `每位开发者最多发布 ${developer.maxGames ?? LIMITS.maxGames} 个游戏。`);
    return { id, owner: developer.name, createdAt: new Date().toISOString(), catalog: null, release: null };
  }

  // 开发者能否为这个游戏提供联机服务（上报房间）：自己发布的游戏，或平台授权的游戏（admin.cjs grant）。
  function canServe(developer, id) {
    return games.get(id)?.owner === developer.name || (developer.grants ?? []).includes(id);
  }

  function grant(name, id) {
    const developers = readJson(developersFile, []);
    const developer = developers.find((d) => d.name === name);
    if (!developer) throw new Error(`没有开发者 ${name}`);
    developer.grants = [...new Set([...(developer.grants ?? []), id])];
    writeJson(developersFile, developers);
  }

  // ---------- 文件 ----------

  function hasBlob(sha, size) {
    try {
      const info = statSync(blobPath(sha));
      return size === undefined || info.size === size;
    } catch {
      return false;
    }
  }

  async function putBlob(sha, req) {
    if (!SHA.test(sha)) throw fail(400, '文件哈希格式错误。');
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length < 0) throw fail(411, '上传需要 Content-Length。');
    if (length > LIMITS.fileBytes) throw fail(413, '单个文件不能超过 4 GB。');
    if (hasBlob(sha, length)) { req.resume(); return { stored: false }; }
    const disk = statfsSync(root);
    if (disk.bavail * disk.bsize - length < LIMITS.freeDiskBytes) throw fail(507, '服务器空间不足，请联系平台。');
    const tmp = join(dirs.tmp, `${sha}.${randomBytes(4).toString('hex')}`);
    const hash = createHash('sha256');
    let size = 0;
    try {
      await pipeline(req, new Transform({
        transform(chunk, _e, done) {
          size += chunk.length;
          if (size > length) return done(fail(400, '上传内容比 Content-Length 长。'));
          hash.update(chunk);
          done(null, chunk);
        },
      }), createWriteStream(tmp));
      if (size !== length || hash.digest('hex') !== sha) throw fail(400, '上传的文件与哈希不一致，请重试。');
      mkdirSync(join(dirs.blobs, sha.slice(0, 2)), { recursive: true });
      renameSync(tmp, blobPath(sha));
      return { stored: true };
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  function missingBlobs(list) {
    if (!Array.isArray(list) || list.length > LIMITS.releaseFiles) throw fail(400, 'files 必须是数组。');
    return list.filter((f) => !(f && SHA.test(f.sha256) && hasBlob(f.sha256, f.size))).map((f) => f?.sha256);
  }

  // 当前被引用的文件（正在发布的版本：单独的文件和合包 + 商店图片），只有这些可以公开下载；
  // packed：合包里的文件 sha → 它在包中的位置，供旧版启动器逐个下载。
  function index() {
    if (referencedCache) return referencedCache;
    const set = new Set();
    const packed = new Map();
    for (const game of games.values()) {
      for (const file of game.release?.files ?? []) {
        if (file.pack) {
          set.add(file.pack);
          packed.set(file.sha256, file);
        } else {
          set.add(file.sha256);
        }
      }
      for (const image of catalogImages(game.catalog)) set.add(image);
    }
    referencedCache = { set, packed };
    return referencedCache;
  }
  const referenced = () => index().set;

  function blobFile(sha) {
    if (!SHA.test(sha)) return null;
    if (referenced().has(sha)) {
      const path = blobPath(sha);
      try {
        return { size: statSync(path).size, path, open: (start, end) => createReadStream(path, { start, end }) };
      } catch {
        return null;
      }
    }
    const entry = index().packed.get(sha);
    if (!entry || !hasBlob(entry.pack)) return null;
    const path = blobPath(entry.pack);
    if (!entry.encoding) {
      return { size: entry.size, path, open: (start, end) => createReadStream(path, { start: entry.offset + start, end: entry.offset + end }) };
    }
    const data = zstdDecompressSync(readEntry(path, entry));
    return { size: data.length, open: (start, end) => Readable.from([data.subarray(start, end + 1)]) };
  }

  function readEntry(path, entry) {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(entry.length);
      readSync(fd, buf, 0, entry.length, entry.offset);
      return buf;
    } finally {
      closeSync(fd);
    }
  }

  // 清理：不再被引用、且超过 48 小时没有改动的文件（给上传中尚未发布的文件留时间）。
  function collectGarbage(now = Date.now()) {
    const keep = referenced();
    let removed = 0;
    for (const prefix of readdirSync(dirs.blobs)) {
      for (const sha of readdirSync(join(dirs.blobs, prefix))) {
        const path = join(dirs.blobs, prefix, sha);
        if (!keep.has(sha) && now - statSync(path).mtimeMs > LIMITS.blobGraceMs) { rmSync(path, { force: true }); removed++; }
      }
    }
    return removed;
  }

  // ---------- 商店条目 ----------

  function catalogImages(catalog) {
    if (!catalog) return [];
    return [catalog.artwork, catalog.thumb, ...(catalog.banners ?? []).map((b) => b.image)].filter(Boolean).map((i) => i.sha256);
  }

  function image(value, label, { required = false } = {}) {
    if (value === undefined || value === null) {
      if (required) throw fail(400, `${label} 必填。`);
      return undefined;
    }
    if (typeof value !== 'string' || !SHA.test(value)) throw fail(400, `${label} 应为已上传图片的 SHA-256。`);
    if (!hasBlob(value)) throw fail(400, `${label} 的图片还没有上传。`);
    const path = blobPath(value);
    if (statSync(path).size > LIMITS.imageBytes) throw fail(400, `${label} 不能超过 5 MB。`);
    const type = imageType(path);
    if (!type) throw fail(400, `${label} 只支持 webp、png、jpg。`);
    return { sha256: value, type };
  }

  function validateCatalog(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail(400, '游戏条目需要 JSON 对象。');
    const slogan = input.slogan ?? [];
    if (!Array.isArray(slogan) || slogan.length > 2) throw fail(400, 'slogan 最多两段。');
    const banners = input.banners ?? [];
    if (!Array.isArray(banners) || banners.length > 6) throw fail(400, 'banners 最多 6 个。');
    const news = input.news ?? {};
    if (typeof news !== 'object' || Array.isArray(news) || Object.keys(news).some((k) => !NEWS_KINDS.includes(k))) {
      throw fail(400, `news 只能包含 ${NEWS_KINDS.join('、')}。`);
    }
    const color = input.color ?? '#f0b428';
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw fail(400, 'color 格式应为 #rrggbb。');
    return {
      name: str(input.name, 'name', 40, { required: true }),
      nameEn: str(input.nameEn, 'nameEn', 60),
      slogan: slogan.map((s, i) => str(s, `slogan[${i}]`, 30, { required: true })),
      description: str(input.description, 'description', 800),
      genre: str(input.genre, 'genre', 20),
      color,
      artwork: image(input.artwork, 'artwork', { required: true }),
      thumb: image(input.thumb, 'thumb'),
      banners: banners.map((b, i) => {
        if (!b || typeof b !== 'object') throw fail(400, `banners[${i}] 格式错误。`);
        const focus = str(b.focus, `banners[${i}].focus`, 20);
        if (focus && !/^[\d.% a-z]+$/.test(focus)) throw fail(400, `banners[${i}].focus 格式错误。`);
        return { title: str(b.title, `banners[${i}].title`, 40, { required: true }), caption: str(b.caption, `banners[${i}].caption`, 80), image: image(b.image, `banners[${i}].image`), focus };
      }),
      news: Object.fromEntries(Object.entries(news).map(([kind, items]) => {
        if (!Array.isArray(items) || items.length > 10) throw fail(400, `news.${kind} 最多 10 条。`);
        return [kind, items.map((n, i) => ({ title: str(n?.title, `news.${kind}[${i}].title`, 80, { required: true }), date: str(n?.date, `news.${kind}[${i}].date`, 10) }))];
      })),
      hidden: input.hidden === true,
    };
  }

  function putCatalog(developer, id, input) {
    const game = ownGame(developer, id, { create: true });
    const catalog = validateCatalog(input);
    saveGame({ ...game, catalog, updatedAt: new Date().toISOString() });
    return publicEntry(games.get(id));
  }

  const imageUrl = (img) => img && `/assets/${img.sha256}.${img.type}`;

  function publicEntry(game) {
    const c = game.catalog;
    const drop = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
    return drop({
      id: game.id,
      name: c.name, nameEn: c.nameEn, slogan: c.slogan, description: c.description, genre: c.genre,
      artwork: imageUrl(c.artwork), thumb: imageUrl(c.thumb), color: c.color,
      status: game.release ? 'released' : 'upcoming',
      developer: game.owner,
      banners: c.banners.map((b) => drop({ ...b, image: imageUrl(b.image) })),
      news: c.news,
    });
  }

  // 商店里展示的开发者游戏：有条目、未隐藏。
  function catalogEntries() {
    return [...games.values()]
      .filter((g) => g.catalog && !g.catalog.hidden)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(publicEntry);
  }

  function assetFile(name) {
    const match = /^([0-9a-f]{64})\.(webp|png|jpg)$/.exec(name);
    if (!match) return null;
    const used = [...games.values()].some((g) => catalogImages(g.catalog).includes(match[1]));
    if (!used) return null;
    const path = blobPath(match[1]);
    return { size: statSync(path).size, type: match[2], open: (start, end) => createReadStream(path, { start, end }) };
  }

  // ---------- 版本 ----------

  function validateRelease(input, current) {
    if (!input || typeof input !== 'object') throw fail(400, '版本信息需要 JSON 对象。');
    const { version, exe, args = [], notes = [], files, saves, packs = [] } = input;
    const download = validateDownload(input.download);
    if (typeof version !== 'string' || !VERSION.test(version)) throw fail(400, 'version 格式应为 1.2.3。');
    if (current && compareVersions(version, current.version) <= 0) throw fail(409, `新版本号必须大于当前版本 ${current.version}。`);
    if (!safePath(exe)) throw fail(400, 'exe 必须是安装目录内的相对路径。');
    if (!Array.isArray(args) || args.length > 32 || args.some((a) => typeof a !== 'string' || a.length > 1024 || a.includes('\0'))) {
      throw fail(400, 'args 必须是字符串数组（最多 32 个）。');
    }
    if (!Array.isArray(notes) || notes.length > 20) throw fail(400, 'notes 最多 20 条。');
    notes.forEach((n, i) => str(n, `notes[${i}]`, 200, { required: true }));
    if (!Array.isArray(files) || !files.length || files.length > LIMITS.releaseFiles) throw fail(400, `files 需要 1–${LIMITS.releaseFiles} 个文件。`);
    const seen = new Set();
    const dirsUsed = new Set();
    let total = 0;
    for (const file of files) {
      if (!file || !safePath(file.path)) throw fail(400, `文件路径无效：${file?.path}`);
      if (!Number.isSafeInteger(file.size) || file.size < 0 || !SHA.test(file.sha256)) throw fail(400, `文件信息无效：${file.path}`);
      const key = file.path.toLowerCase(); // Windows 文件名不区分大小写
      if (seen.has(key)) throw fail(400, `文件重复：${file.path}`);
      seen.add(key);
      const parts = key.split('/');
      for (let i = 1; i < parts.length; i++) dirsUsed.add(parts.slice(0, i).join('/'));
      total += file.size;
    }
    if (!Array.isArray(packs) || packs.length > LIMITS.releaseFiles) throw fail(400, 'packs 必须是数组。');
    const packSizes = new Map();
    for (const pack of packs) {
      if (!pack || !SHA.test(pack.sha256) || !Number.isSafeInteger(pack.size) || pack.size <= 0 || pack.size > LIMITS.packBytes) throw fail(400, '合包信息无效。');
      packSizes.set(pack.sha256, pack.size);
    }
    const usedPacks = new Set();
    for (const file of files) {
      if (file.pack === undefined) continue;
      const packSize = packSizes.get(file.pack);
      const { offset, length, encoding } = file;
      if (packSize === undefined) throw fail(400, `文件 ${file.path} 引用的合包不在 packs 中。`);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > packSize) throw fail(400, `文件 ${file.path} 在合包中的位置无效。`);
      if (encoding === undefined ? length !== file.size : encoding !== 'zstd' || file.size > LIMITS.zstdEntryBytes) throw fail(400, `文件 ${file.path} 的压缩方式无效。`);
      usedPacks.add(file.pack);
    }
    if (download?.mode === 'files' && usedPacks.size) throw fail(400, 'download.mode 为 files 时不能使用合包。');
    const clash = [...seen].find((path) => dirsUsed.has(path));
    if (clash) throw fail(400, `文件与目录同名：${clash}`);
    if (total > LIMITS.releaseBytes) throw fail(400, '游戏总大小不能超过 8 GB。');
    if (!seen.has(exe.toLowerCase())) throw fail(400, `文件列表中没有 ${exe}。`);
    const missing = missingBlobs([
      ...files.filter((f) => f.pack === undefined),
      ...[...usedPacks].map((sha256) => ({ sha256, size: packSizes.get(sha256) })),
    ]);
    // 有开发者下载源时文件可以不上传到平台；全部上传了则平台作为备用下载地址。
    if (missing.length && !download) throw fail(409, `还有 ${missing.length} 个文件没有上传。`);
    return {
      ...(download ? { download, hosted: missing.length === 0 } : {}),
      packs: [...usedPacks].map((sha256) => ({ sha256, size: packSizes.get(sha256) })),
      version, exe: files.find((f) => f.path.toLowerCase() === exe.toLowerCase()).path, args, notes,
      files: files.map(({ path, size, sha256, pack, offset, length, encoding }) => (pack === undefined
        ? { path, size, sha256 }
        : { path, size, sha256, pack, offset, length, ...(encoding ? { encoding } : {}) })),
      // 云存档位置（可选），见 cloud-saves.cjs。
      ...(saves ? { saves: validateSaves(saves) } : {}),
      publishedAt: new Date().toISOString(),
    };
  }

  // 逐个解开合包里的条目，确认内容与清单的哈希一致，避免发布出玩家装不上的版本。
  async function verifyPacks(files) {
    const byPack = new Map();
    for (const file of files) {
      if (file.pack) byPack.set(file.pack, [...(byPack.get(file.pack) ?? []), file]);
    }
    for (const [sha, entries] of byPack) {
      const data = await readFile(blobPath(sha));
      const checked = new Set();
      for (const file of entries) {
        const key = `${file.offset}:${file.length}:${file.sha256}`;
        if (checked.has(key)) continue;
        checked.add(key);
        let content = data.subarray(file.offset, file.offset + file.length);
        if (file.encoding === 'zstd') {
          try { content = zstdDecompressSync(content, { maxOutputLength: file.size + 1 }); } catch { content = null; }
        }
        if (!content || content.length !== file.size || createHash('sha256').update(content).digest('hex') !== file.sha256) {
          throw fail(400, `合包中的 ${file.path} 与清单不一致，请重新发布。`);
        }
      }
      await new Promise((done) => setImmediate(done));
    }
  }

  // 抽查开发者下载源：启动程序和几个随机文件（合包则抽包中的条目），下载后哈希必须与清单一致。
  async function verifyRemote(release) {
    const { download, files } = release;
    const small = files.filter((f) => f.size <= LIMITS.remoteSampleBytes && (f.pack ? f.length : f.size) <= LIMITS.remoteSampleBytes);
    const exe = small.find((f) => f.path === release.exe);
    const others = small.filter((f) => f !== exe).sort(() => Math.random() - 0.5);
    const samples = [...(exe ? [exe] : []), ...others].slice(0, LIMITS.remoteSamples);
    for (const file of samples) {
      const url = externalUrl(download, file);
      let content;
      try {
        content = file.pack ? await fetchBytes(url, [file.offset, file.offset + file.length - 1]) : await fetchBytes(url);
        if (file.encoding === 'zstd') content = zstdDecompressSync(content, { maxOutputLength: file.size + 1 });
      } catch (error) {
        throw fail(400, `开发者下载源上取不到 ${file.path}（${url}：${error.message}），请先上传。`);
      }
      if (content.length !== file.size || createHash('sha256').update(content).digest('hex') !== file.sha256) {
        throw fail(400, `开发者下载源上的 ${file.path} 与本次发布的文件不一致（${url}）。`);
      }
    }
  }

  async function publish(developer, id, input) {
    const game = ownGame(developer, id, { create: true });
    const release = validateRelease(input, game.release);
    if (!release.download || release.hosted) await verifyPacks(release.files);
    if (release.download) await verifyRemote(release);
    if (games.get(id)?.release?.version !== game.release?.version) throw fail(409, '同时有另一个发布在进行，请重试。');
    saveGame({ ...(games.get(id) ?? game), release, updatedAt: release.publishedAt });
    collectGarbage();
    return {
      gameId: id, version: release.version, files: release.files.length, listed: Boolean(game.catalog && !game.catalog.hidden), cloudSave: Boolean(release.saves),
      ...(release.download ? { download: release.download.base, fallback: release.hosted } : {}),
    };
  }

  function status(developer) {
    return [...games.values()].filter((g) => g.owner === developer.name).map((g) => ({
      id: g.id,
      listed: Boolean(g.catalog && !g.catalog.hidden),
      version: g.release?.version ?? null,
      cloudSave: Boolean(g.release?.saves),
      download: g.release?.download?.base ?? null,
      publishedAt: g.release?.publishedAt ?? null,
    }));
  }

  // 启动器安装清单（spec/openapi.yaml 的 Manifest）。每个文件都能从 /blobs/<sha256> 单独下载；
  // 合包里的文件另有 pack/offset/length/encoding，新版启动器从 packs 中的地址按区间整段下载。
  function manifest(id) {
    const release = games.get(id)?.release;
    if (!release) return null;
    const { download, hosted } = release;
    const platform = (sha) => `${blobBase}/blobs/${sha}`;
    // 有开发者下载源：主地址指向开发者，平台也有文件时平台地址作为 fallback。
    const urls = (primary, sha) => (download ? { url: primary, ...(hosted ? { fallback: platform(sha) } : {}) } : { url: platform(sha) });
    const sizes = new Map((release.packs ?? []).map((p) => [p.sha256, p.size]));
    const packs = [...new Set(release.files.filter((f) => f.pack).map((f) => f.pack))].map((sha256) => ({
      sha256,
      size: sizes.get(sha256) ?? (hasBlob(sha256) ? statSync(blobPath(sha256)).size : 0),
      ...urls(download && download.base + sha256, sha256),
    }));
    return {
      gameId: id, version: release.version, exe: release.exe, args: release.args, notes: release.notes,
      ...(release.saves ? { saves: release.saves } : {}),
      // 合包里的文件：url 仍是单个文件的平台地址（旧版启动器逐个下载用），新版启动器按 packs 下载。
      files: release.files.map((f) => ({ ...f, ...(f.pack ? { url: platform(f.sha256) } : urls(download && externalUrl(download, f), f.sha256)) })),
      ...(packs.length ? { packs } : {}),
    };
  }

  // 各游戏的最新版本（含隐藏的游戏，已安装的玩家仍能更新）：启动器定时检查用，比逐个拉清单小得多。
  function versions() {
    const out = {};
    for (const [id, g] of games) if (g.release) out[id] = g.release.version;
    return out;
  }

  return {
    addDeveloper, removeDeveloper, authenticate, canServe, grant, putBlob, missingBlobs, blobFile, assetFile, putCatalog, publish,
    status, manifest, versions, catalogEntries, collectGarbage, has: (id) => games.has(id),
    savesOf: (id) => games.get(id)?.release?.saves ?? null,
  };
}

module.exports = { createDevStore, compareVersions, safePath, LIMITS };
