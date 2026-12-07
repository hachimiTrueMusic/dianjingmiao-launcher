'use strict';

// 开发者自助发布：发布密钥 → 游戏条目（商店图文）+ 版本（文件清单），文件按 SHA-256 内容寻址存储。
// 平台不审核，只做基本校验：路径安全、哈希与大小一致、版本递增、数量与大小上限、图片格式。
//
// 数据目录 <dataDir>/dev/：
//   developers.json   [{ name, verifier, maxGames, createdAt }]（只存密钥的 SHA-256）
//   games/<id>.json   { id, owner, createdAt, catalog, release }
//   blobs/<aa>/<sha>  文件内容
//   tmp/              上传中的文件
const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } = require('node:fs');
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

function createDevStore({ dataDir }) {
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

  // 当前被引用的文件（正在发布的版本 + 商店图片），只有这些可以公开下载。
  function referenced() {
    if (referencedCache) return referencedCache;
    const set = new Set();
    for (const game of games.values()) {
      for (const file of game.release?.files ?? []) set.add(file.sha256);
      for (const image of catalogImages(game.catalog)) set.add(image);
    }
    referencedCache = set;
    return set;
  }

  function blobFile(sha) {
    if (!SHA.test(sha) || !referenced().has(sha)) return null;
    const path = blobPath(sha);
    try {
      return { size: statSync(path).size, path, open: (start, end) => createReadStream(path, { start, end }) };
    } catch {
      return null;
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
    const { version, exe, args = [], notes = [], files, saves } = input;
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
    const clash = [...seen].find((path) => dirsUsed.has(path));
    if (clash) throw fail(400, `文件与目录同名：${clash}`);
    if (total > LIMITS.releaseBytes) throw fail(400, '游戏总大小不能超过 8 GB。');
    if (!seen.has(exe.toLowerCase())) throw fail(400, `文件列表中没有 ${exe}。`);
    const missing = missingBlobs(files);
    if (missing.length) throw fail(409, `还有 ${missing.length} 个文件没有上传。`);
    return {
      version, exe: files.find((f) => f.path.toLowerCase() === exe.toLowerCase()).path, args, notes,
      files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
      // 云存档位置（可选），见 cloud-saves.cjs。
      ...(saves ? { saves: validateSaves(saves) } : {}),
      publishedAt: new Date().toISOString(),
    };
  }

  function publish(developer, id, input) {
    const game = ownGame(developer, id, { create: true });
    const release = validateRelease(input, game.release);
    saveGame({ ...game, release, updatedAt: release.publishedAt });
    collectGarbage();
    return { gameId: id, version: release.version, files: release.files.length, listed: Boolean(game.catalog && !game.catalog.hidden), cloudSave: Boolean(release.saves) };
  }

  function status(developer) {
    return [...games.values()].filter((g) => g.owner === developer.name).map((g) => ({
      id: g.id,
      listed: Boolean(g.catalog && !g.catalog.hidden),
      version: g.release?.version ?? null,
      cloudSave: Boolean(g.release?.saves),
      publishedAt: g.release?.publishedAt ?? null,
    }));
  }

  // 启动器安装清单（spec/openapi.yaml 的 Manifest），文件从 /blobs/<sha256> 下载。
  function manifest(id) {
    const release = games.get(id)?.release;
    if (!release) return null;
    return {
      gameId: id, version: release.version, exe: release.exe, args: release.args, notes: release.notes,
      ...(release.saves ? { saves: release.saves } : {}),
      files: release.files.map((f) => ({ ...f, url: `/blobs/${f.sha256}` })),
    };
  }

  return {
    addDeveloper, removeDeveloper, authenticate, canServe, grant, putBlob, missingBlobs, blobFile, assetFile, putCatalog, publish,
    status, manifest, catalogEntries, collectGarbage, has: (id) => games.has(id),
    savesOf: (id) => games.get(id)?.release?.saves ?? null,
  };
}

module.exports = { createDevStore, compareVersions, safePath, LIMITS };
