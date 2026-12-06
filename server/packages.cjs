'use strict';

// 安装包仓库：按发布配置（server/releases.json）为每个游戏提供安装清单
// （版本、启动程序与参数、每个文件的路径 / 大小 / SHA-256 / 下载地址）。
//
// 发布源：
//   folder          服务器上的一个发布目录（游戏方交付的构建产物）。启动时计算哈希，文件由本服务提供，支持 Range。
//   glorton-update  游戏自带的签名更新站点（manifest.json + manifest.sig，ed25519）。校验签名后转换为启动器清单，
//                   文件直接从游戏站点的内容寻址地址 files/<sha256> 下载。版本始终与游戏自己的发布流水线一致。
//                   mirror: true 时文件由本服务转发：新版本出现后在后台把文件从游戏站点拉到本地缓存（每个文件只拉一次），
//                   启动器从本服务下载。用于游戏站点带宽小、只适合承载联机流量的情况。
const { createHash, createPublicKey, randomBytes, verify } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } = require('node:fs/promises');
const { dirname, join, relative, resolve, sep } = require('node:path');

const MAX_ARGS = 32;
const REFRESH_MS = 60_000;

function fail(status, message) {
  return Object.assign(new Error(message), { status });
}

// 清单路径：相对、以 / 分隔、无 . 和 ..，且不能写入启动器的记录目录。
function safePath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 512
    && !path.startsWith('/') && !/[\\:\0]/.test(path)
    && path.split('/').every((part) => part && part !== '.' && part !== '..')
    && path.split('/')[0] !== '.launcher' && path !== 'config.ini';
}

function launchFields(id, release) {
  const args = release.args ?? [];
  if (!safePath(release.exe)) throw new Error(`${id}: exe 必须是安装目录内的相对路径`);
  if (!Array.isArray(args) || args.length > MAX_ARGS || args.some((a) => typeof a !== 'string' || a.includes('\0'))) {
    throw new Error(`${id}: args 必须是字符串数组`);
  }
  return { exe: release.exe, args };
}

async function listFiles(root, exclude) {
  const out = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join('/');
      if (entry.name === '.DS_Store' || exclude.some((pattern) => rel === pattern || rel.startsWith(`${pattern}/`))) continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out.push(rel);
    }
  }
  await walk(root);
  return out.sort();
}

function hashFile(path) {
  return new Promise((done, reject) => {
    const hash = createHash('sha256');
    createReadStream(path).on('data', (chunk) => hash.update(chunk)).on('end', () => done(hash.digest('hex'))).on('error', reject);
  });
}

async function folderSource(id, release, base) {
  const root = resolve(base, release.path);
  const launch = launchFields(id, release);
  if (typeof release.version !== 'string' || !/^\d+(\.\d+)*$/.test(release.version)) throw new Error(`${id}: version 格式应为 1.2.3`);
  const files = [];
  for (const path of await listFiles(root, release.exclude ?? [])) {
    if (!safePath(path)) throw new Error(`${id}: 文件路径无效 ${path}`);
    const full = join(root, ...path.split('/'));
    files.push({ path, size: (await stat(full)).size, sha256: await hashFile(full) });
  }
  if (!files.some((file) => file.path === launch.exe)) throw new Error(`${id}: 发布目录中没有 ${launch.exe}`);
  const sizes = new Map(files.map((file) => [file.path, file.size]));
  const prefix = `/packages/${encodeURIComponent(id)}/${release.version}/`;
  const manifest = {
    gameId: id, version: release.version, ...launch,
    files: files.map((file) => ({ ...file, url: prefix + file.path.split('/').map(encodeURIComponent).join('/') })),
  };
  return {
    manifest: async () => manifest,
    file(version, path) {
      if (version !== release.version || !sizes.has(path)) return null;
      const full = join(root, ...path.split('/'));
      return { size: sizes.get(path), open: (start, end) => createReadStream(full, { start, end }) };
    },
  };
}

// glorton-update：manifest.json 的签名是对原始字节的 ed25519 签名（十六进制）。
function glortonSource(id, release, { fetch: fetcher = fetch, mirrorDir } = {}) {
  const launch = launchFields(id, release);
  const site = new URL(release.site);
  if (!site.pathname.endsWith('/')) site.pathname += '/';
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(release.publicKey, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  const platform = release.platform ?? 'windows';
  let cached = null;
  let pending = null;
  const mirror = release.mirror ? createMirror(id, site, join(mirrorDir, id), fetcher) : null;

  async function load() {
    const get = async (name) => {
      const response = await fetcher(new URL(name, site), { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    };
    const [body, sig] = await Promise.all([get('manifest.json'), get('manifest.sig')]);
    if (!verify(null, body, key, Buffer.from(sig.toString('utf8').trim(), 'hex'))) throw new Error('签名校验失败');
    const remote = JSON.parse(body);
    const files = remote.platforms?.[platform]?.files ?? [];
    if (!files.length) throw new Error(`没有 ${platform} 平台的文件`);
    if (files.some((file) => !safePath(file.path) || !/^[0-9a-f]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size))) {
      throw new Error('清单包含无效条目');
    }
    if (!files.some((file) => file.path === launch.exe)) throw new Error(`清单中没有 ${launch.exe}`);
    return {
      gameId: id, version: String(remote.version), build: remote.build, notes: remote.notes ?? [], ...launch,
      files: files.map(({ path, size, sha256 }) => ({
        path, size, sha256,
        url: mirror ? `/mirror/${encodeURIComponent(id)}/${sha256}` : new URL(`files/${sha256}`, site).href,
      })),
    };
  }

  return {
    async manifest() {
      if (cached && Date.now() - cached.at < REFRESH_MS) return cached.manifest;
      pending ??= load().then(
        (manifest) => {
          if (mirror && manifest.build !== cached?.manifest.build) mirror.sync(manifest.files);
          cached = { at: Date.now(), manifest };
          return manifest;
        },
        (error) => {
          console.error(`[${id}] 无法获取更新清单：${error.message}`);
          // 站点暂时不可用时继续提供上一次成功校验的清单。
          if (cached) return cached.manifest;
          throw fail(502, '暂时无法获取游戏安装包信息，请稍后重试。');
        },
      ).finally(() => { pending = null; });
      return pending;
    },
    file: () => null,
    mirrorFile: async (sha256) => mirror?.file(sha256) ?? null,
  };
}

// 内容寻址缓存：<dir>/<sha256>。只缓存当前清单里的文件；下载后核对大小与哈希。
function createMirror(id, site, dir, fetcher) {
  let wanted = new Map(); // sha256 → size
  const inflight = new Map();
  const path = (sha) => join(dir, sha);

  async function present(sha, size) {
    try { return (await stat(path(sha))).size === size; } catch { return false; }
  }

  async function download(sha, size) {
    if (await present(sha, size)) return;
    await mkdir(dir, { recursive: true });
    const response = await fetcher(new URL(`files/${sha}`, site), { signal: AbortSignal.timeout(30 * 60_000) });
    if (!response.ok) throw new Error(`files/${sha}: HTTP ${response.status}`);
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length !== size || createHash('sha256').update(body).digest('hex') !== sha) throw new Error(`files/${sha}: 内容与清单不一致`);
    const tmp = `${path(sha)}.${randomBytes(4).toString('hex')}.part`;
    await writeFile(tmp, body);
    await rename(tmp, path(sha));
  }

  function fetchOnce(sha, size) {
    let job = inflight.get(sha);
    if (!job) {
      job = download(sha, size).finally(() => inflight.delete(sha));
      inflight.set(sha, job);
    }
    return job;
  }

  // 新清单：后台依次拉取缺少的文件（并发 2），完成后删除一天以上未被清单引用的旧文件。
  let syncing = null;
  function sync(files) {
    wanted = new Map(files.map((f) => [f.sha256, f.size]));
    if (syncing) return;
    syncing = (async () => {
      const queue = [...wanted];
      let failed = 0;
      await Promise.all([0, 1].map(async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          try { await fetchOnce(...next); } catch (error) { failed++; console.error(`[${id}] 镜像失败：${error.message}`); }
        }
      }));
      console.log(`[${id}] 镜像完成：${wanted.size - failed}/${wanted.size} 个文件`);
      const cutoff = Date.now() - 24 * 3600_000;
      for (const name of await readdir(dir).catch(() => [])) {
        const full = join(dir, name);
        if (wanted.has(name)) { await utimes(full, new Date(), new Date()).catch(() => {}); continue; }
        if (name.endsWith('.part') || (await stat(full)).mtimeMs < cutoff) await rm(full, { force: true });
      }
    })().finally(() => { syncing = null; });
  }

  return {
    sync,
    async file(sha) {
      if (!/^[0-9a-f]{64}$/.test(sha)) return null;
      const size = wanted.get(sha);
      if (size === undefined && !(await stat(path(sha)).catch(() => null))) return null;
      if (size !== undefined) await fetchOnce(sha, size);
      const info = await stat(path(sha));
      return { size: info.size, open: (start, end) => createReadStream(path(sha), { start, end }) };
    },
  };
}

async function createPackageStore(releases, { base = __dirname, fetch, mirrorDir = join(base, '.mirror'), dev = null } = {}) {
  const sources = new Map();
  for (const [id, release] of Object.entries(releases)) {
    if (id.startsWith('$')) continue;
    if (release.source === 'folder') sources.set(id, await folderSource(id, release, base));
    else if (release.source === 'glorton-update') sources.set(id, glortonSource(id, release, { fetch, mirrorDir }));
    else throw new Error(`${id}: 未知的发布源 ${release.source}`);
  }
  return {
    ids: () => [...sources.keys()],
    async manifest(id) {
      const source = sources.get(id);
      if (source) return source.manifest();
      const published = dev?.manifest(id);
      if (published) return published;
      throw fail(404, '该游戏暂未开放下载。');
    },
    file(id, version, path) {
      return sources.get(id)?.file(version, path) ?? null;
    },
    async mirrorFile(id, sha256) {
      return (await sources.get(id)?.mirrorFile?.(sha256)) ?? null;
    },
    // 启动时预热：让镜像源立即拉取清单并开始缓存文件。
    warm() {
      for (const source of sources.values()) if (source.mirrorFile) source.manifest().catch(() => {});
    },
  };
}

async function loadReleases(file) {
  const releases = JSON.parse(await readFile(file, 'utf8'));
  return { releases, base: dirname(file) };
}

module.exports = { createPackageStore, loadReleases, safePath };
