'use strict';

// 云存档（进阶功能）：玩家的游戏存档备份。存档时机由游戏决定：游戏写完存档后通过启动器的本机接口请求上传，
// 启动器在启动游戏前比对本地与云端，见 docs/开发者接入文档.md「六」。
//
// 一份存档是一个 DJMSAVE1 归档（格式见 parseArchive），所有时间以北京时间（+08:00）记录。
// 每个玩家、每个游戏保留当前存档和之前的 history - 1 份。
// 上限（LIMITS）：单份大小与文件数、两次上传的最短间隔、每个北京时间自然日的上传次数，超出时返回 413 / 429。
//
// 数据目录 <dataDir>/saves/<playerId>/<gameId>/：
//   index.json     [meta, …]（最新在前），meta 见 publicMeta
//   usage.json     { day, count, lastAt }：当天（北京时间）的上传次数与上次上传时间
//   <sha256>.bin   归档内容
const { createHash, randomBytes } = require('node:crypto');
const { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const MAGIC = 'DJMSAVE1\n';
const LIMITS = {
  // 单份存档（归档）大小与文件数
  archiveBytes: 32 * 1024 ** 2,
  headerBytes: 1024 ** 2,
  files: 2000,
  // 云端保留的份数（当前 + 历史）
  history: 3,
  // 同一玩家、同一游戏两次上传的最短间隔
  minIntervalMs: 60_000,
  // 同一玩家、同一游戏每个北京时间自然日最多上传的次数
  dailyUploads: 60,
  freeDiskBytes: 2 * 1024 ** 3,
};
const TRIGGERS = ['game', 'exit', 'manual'];

// 公开给启动器和开发者的上限。
const publicLimits = () => ({
  maxBytes: LIMITS.archiveBytes, maxFiles: LIMITS.files, history: LIMITS.history,
  minIntervalSeconds: LIMITS.minIntervalMs / 1000, dailyUploads: LIMITS.dailyUploads,
});
const SHA = /^[0-9a-f]{64}$/;
const BEIJING = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/;
const SAVE_ROOTS = ['appdata', 'localappdata', 'userprofile', 'documents', 'savedgames', 'install'];

const clean = (value, max) => (typeof value === 'string' ? [...value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()].slice(0, max).join('') : '');

function fail(status, message, extra) {
  return Object.assign(new Error(message), { status, extra });
}

// 北京时间（UTC+8，无夏令时）：2026-12-07T20:31:05+08:00。
function beijingTime(ms) {
  return `${new Date(Math.floor(ms / 1000) * 1000 + 8 * 3600_000).toISOString().slice(0, 19)}+08:00`;
}

// 归档内的路径：相对存档根目录、以 / 分隔、不含 . 和 .. 段，也不能含 Windows 不允许的字符。
function safeSavePath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 260
    && !/[\\:*?"<>|\0-\x1f]/.test(path)
    && path.split('/').every((part) => part && part !== '.' && part !== '..' && !/[. ]$/.test(part));
}

// 存档指纹：与文件时间无关，只取决于路径与内容。按路径的 UTF-8 字节排序后，
// 对每个文件的 "<path>\t<sha256>\n" 求 SHA-256。启动器以它判断本地与云端是否一致。
function fingerprint(files) {
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const hash = createHash('sha256');
  for (const file of sorted) hash.update(`${file.path}\t${file.sha256}\n`);
  return hash.digest('hex');
}

// DJMSAVE1 归档：
//   "DJMSAVE1\n" + 头部 JSON（一行，UTF-8）+ "\n" + 各文件内容按头部顺序首尾相接
// 头部：{ "v": 1, "modifiedAt": "<北京时间>", "files": [{ "path", "size", "sha256", "modifiedAt" }] }
// modifiedAt 为存档文件的最后修改时间（整份存档取最新的一个文件）。
function parseArchive(buffer) {
  if (buffer.length < MAGIC.length || buffer.subarray(0, MAGIC.length).toString('latin1') !== MAGIC) {
    throw fail(400, '存档格式错误。');
  }
  const end = buffer.indexOf(0x0a, MAGIC.length);
  if (end < 0 || end - MAGIC.length > LIMITS.headerBytes) throw fail(400, '存档格式错误。');
  let header;
  try {
    header = JSON.parse(buffer.subarray(MAGIC.length, end).toString('utf8'));
  } catch {
    throw fail(400, '存档格式错误。');
  }
  if (header?.v !== 1 || !Array.isArray(header.files) || header.files.length > LIMITS.files) {
    throw fail(400, `存档格式错误（最多 ${LIMITS.files} 个文件）。`);
  }
  if (typeof header.modifiedAt !== 'string' || !BEIJING.test(header.modifiedAt)) throw fail(400, '存档时间格式应为北京时间 YYYY-MM-DDTHH:mm:ss+08:00。');
  let offset = end + 1;
  const seen = new Set();
  for (const file of header.files) {
    if (!file || !safeSavePath(file.path) || !Number.isSafeInteger(file.size) || file.size < 0 || !SHA.test(file.sha256)) {
      throw fail(400, `存档文件信息无效：${file?.path}`);
    }
    const key = file.path.toLowerCase(); // Windows 文件名不区分大小写
    if (seen.has(key)) throw fail(400, `存档文件重复：${file.path}`);
    seen.add(key);
    if (offset + file.size > buffer.length) throw fail(400, '存档内容不完整。');
    if (createHash('sha256').update(buffer.subarray(offset, offset + file.size)).digest('hex') !== file.sha256) {
      throw fail(400, `存档文件校验失败：${file.path}`);
    }
    offset += file.size;
  }
  if (offset !== buffer.length) throw fail(400, '存档内容长度不一致。');
  return {
    modifiedAt: header.modifiedAt,
    files: header.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
  };
}

// 开发者在版本里声明的存档位置（djm.json 的 saves），见 docs/开发者接入文档.md「六」。
function validateSaves(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) throw fail(400, 'saves 需要 JSON 对象。');
  const { root, include = [], exclude = [], upload = 'game' } = input;
  const match = typeof root === 'string' && /^\{([a-z]+)\}((?:\/[^/]+)*)$/.exec(root);
  if (!match || !SAVE_ROOTS.includes(match[1]) || root.length > 200 || (match[2] && !safeSavePath(match[2].slice(1)))) {
    throw fail(400, `saves.root 需以 ${SAVE_ROOTS.map((r) => `{${r}}`).join('、')} 之一开头，后接 / 分隔的目录，例如 {appdata}/MyGame。`);
  }
  const patterns = (list, label) => {
    if (!Array.isArray(list) || list.length > 32 || list.some((p) => typeof p !== 'string' || !p || p.length > 200 || /[\\:\0]/.test(p) || p.split('/').includes('..'))) {
      throw fail(400, `${label} 必须是最多 32 个路径规则的数组（以 / 分隔，* 为通配符）。`);
    }
    return list;
  };
  // 存档放在安装目录下时必须指定 include：否则会把整个游戏当作存档。
  if (match[1] === 'install' && !match[2] && !include.length) throw fail(400, 'saves.root 为 {install} 时必须用 saves.include 指定存档文件。');
  // 上传时机：game = 游戏调用启动器的存档接口时（推荐）；exit = 游戏退出后（无法调用接口的游戏）。
  if (upload !== 'game' && upload !== 'exit') throw fail(400, 'saves.upload 只能是 game 或 exit。');
  return { root, include: patterns(include, 'saves.include'), exclude: patterns(exclude, 'saves.exclude'), upload };
}

// canSave(gameId)：游戏当前版本是否声明了存档位置（只有声明了的游戏可以上传）。
// known(gameId)：游戏是否存在。
function createCloudSaves({ dataDir, canSave, known, now = () => Date.now() }) {
  const root = join(dataDir, 'saves');
  mkdirSync(root, { recursive: true });
  const dirFor = (playerId, gameId) => join(root, playerId, gameId);
  const readIndex = (dir) => {
    try {
      return JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
    } catch {
      return [];
    }
  };
  const writeIndex = (dir, index) => {
    const tmp = join(dir, `index.json.${randomBytes(4).toString('hex')}.tmp`);
    writeFileSync(tmp, JSON.stringify(index, null, 2));
    renameSync(tmp, join(dir, 'index.json'));
  };

  function checkGame(gameId) {
    if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(gameId) || !known(gameId)) throw fail(404, '游戏不存在。');
  }

  const publicMeta = (meta) => meta && {
    gameId: meta.gameId, sha256: meta.sha256, fingerprint: meta.fingerprint, size: meta.size, files: meta.files,
    modifiedAt: meta.modifiedAt, uploadedAt: meta.uploadedAt, device: meta.device,
    label: meta.label ?? '', trigger: meta.trigger ?? 'game',
  };

  // 频率限制：两次上传的最短间隔、每天（北京时间）的次数。返回 null 表示允许，否则为需要等待的毫秒数。
  function readUsage(dir) {
    try {
      return JSON.parse(readFileSync(join(dir, 'usage.json'), 'utf8'));
    } catch {
      return { day: '', count: 0, lastAt: 0 };
    }
  }

  function waitFor(usage) {
    const t = now();
    const today = beijingTime(t).slice(0, 10);
    const interval = usage.lastAt + LIMITS.minIntervalMs - t;
    if (usage.day === today && usage.count >= LIMITS.dailyUploads) {
      // 下一个北京时间零点。
      const midnight = Date.parse(`${today}T00:00:00+08:00`) + 86_400_000;
      return { wait: midnight - t, reason: `今天的云存档次数已用完（每天 ${LIMITS.dailyUploads} 次），北京时间明天 0 点后恢复。` };
    }
    if (interval > 0) return { wait: interval, reason: `存档上传太频繁（每 ${LIMITS.minIntervalMs / 1000} 秒最多一次）。` };
    return null;
  }

  function throttled(limit) {
    const retryAfter = Math.max(1, Math.ceil(limit.wait / 1000));
    return fail(429, limit.reason, { retryAfter, nextAllowedAt: beijingTime(now() + limit.wait), limits: publicLimits() });
  }

  // 玩家所有游戏的当前云存档。
  function list(playerId) {
    const out = [];
    let games = [];
    try {
      games = readdirSync(join(root, playerId));
    } catch {
      return out;
    }
    for (const gameId of games.sort()) {
      const current = readIndex(dirFor(playerId, gameId))[0];
      if (current) out.push(publicMeta(current));
    }
    return out;
  }

  function get(playerId, gameId) {
    checkGame(gameId);
    const index = readIndex(dirFor(playerId, gameId));
    const limit = waitFor(readUsage(dirFor(playerId, gameId)));
    return {
      current: publicMeta(index[0]) ?? null,
      history: index.slice(1).map(publicMeta),
      limits: publicLimits(),
      nextAllowedAt: limit ? beijingTime(now() + limit.wait) : null,
    };
  }

  // 上传。base：上传方认为云端当前存档的指纹（没有云存档时为 "none"），与云端不一致时拒绝（409），
  // 避免两台电脑互相覆盖；上传方应让玩家重新选择。
  // label：游戏给这次存档起的名字（如「第 3 关」），trigger：game | exit | manual。
  function put(playerId, gameId, buffer, { base, device, label, trigger } = {}) {
    checkGame(gameId);
    if (!canSave(gameId)) throw fail(403, '这个游戏没有开启云存档。');
    if (typeof base !== 'string' || !(base === 'none' || SHA.test(base))) throw fail(400, '需要 base（云端当前存档的指纹，没有时为 none）。');
    const dir = dirFor(playerId, gameId);
    const parsed = parseArchive(buffer);
    const index = readIndex(dir);
    const current = index[0];
    if ((current?.fingerprint ?? 'none') !== base) {
      throw fail(409, '云端存档已被其他设备更新。', { current: publicMeta(current) ?? null });
    }
    const print = fingerprint(parsed.files);
    // 内容没变与冲突不计次，也不受频率限制。
    if (current && current.fingerprint === print) return { status: 200, meta: publicMeta(current) };
    const usage = readUsage(dir);
    const limit = waitFor(usage);
    if (limit) throw throttled(limit);
    const disk = statfsSync(root);
    if (disk.bavail * disk.bsize - buffer.length < LIMITS.freeDiskBytes) throw fail(507, '服务器空间不足，请稍后再试。');
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const uploadedAt = beijingTime(now());
    // 客户端报告的修改时间不能晚于上传时间（电脑时钟可能不准）。
    const modifiedAt = Date.parse(parsed.modifiedAt) > now() + 300_000 ? uploadedAt : parsed.modifiedAt;
    const meta = {
      gameId, sha256, fingerprint: print, size: buffer.length, files: parsed.files.length,
      modifiedAt, uploadedAt, device: clean(device, 40),
      label: clean(label, 40), trigger: TRIGGERS.includes(trigger) ? trigger : 'game',
    };
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${sha256}.bin`);
    if (!existsSync(file)) {
      const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmp, buffer);
      renameSync(tmp, file);
    }
    const next = [meta, ...index.filter((m) => m.sha256 !== sha256)].slice(0, LIMITS.history);
    writeIndex(dir, next);
    const today = uploadedAt.slice(0, 10);
    const counted = { day: today, count: (usage.day === today ? usage.count : 0) + 1, lastAt: now() };
    writeFileSync(join(dir, 'usage.json'), JSON.stringify(counted));
    for (const old of index) {
      if (!next.some((m) => m.sha256 === old.sha256)) rmSync(join(dir, `${old.sha256}.bin`), { force: true });
    }
    return { status: 201, meta: publicMeta(meta) };
  }

  // 下载归档：默认当前存档，sha256 指定历史中的某一份。
  function data(playerId, gameId, sha256) {
    checkGame(gameId);
    const index = readIndex(dirFor(playerId, gameId));
    const meta = sha256 ? index.find((m) => m.sha256 === sha256) : index[0];
    if (!meta) throw fail(404, '没有云存档。');
    const path = join(dirFor(playerId, gameId), `${meta.sha256}.bin`);
    return { size: statSync(path).size, open: (start, end) => createReadStream(path, { start, end }), meta: publicMeta(meta) };
  }

  // 删除全部云存档。保留 usage.json：删除后重新上传仍计入当天次数。
  function remove(playerId, gameId) {
    checkGame(gameId);
    const dir = dirFor(playerId, gameId);
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) if (name !== 'usage.json') rmSync(join(dir, name), { recursive: true, force: true });
  }

  return { list, get, put, data, remove };
}

module.exports = { createCloudSaves, parseArchive, fingerprint, beijingTime, validateSaves, safeSavePath, LIMITS, MAGIC, publicLimits };
