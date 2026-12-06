'use strict';

// 启动器自更新（tauri-plugin-updater 的动态更新接口）。
//
// 更新目录（默认 server/launcher-update/，或 LAUNCHER_UPDATE_DIR）由 npm run release:launcher 写入：
//   latest.json                 { version, notes, pub_date, platforms: { "windows-x86_64": { url: "<文件名>", signature } } }
//   <安装包>-setup.exe          NSIS 安装包，由本服务在 /launcher/<文件名> 提供（支持 Range）
//
// latest.json 每次请求都会重新读取，发布新版本后无需重启服务。
const { createReadStream } = require('node:fs');
const { readFile, stat } = require('node:fs/promises');
const { join, resolve, sep } = require('node:path');

const VERSION = /^\d+(\.\d+)*$/;

// 数字逐段比较：1.10.0 > 1.9.3，1.0 == 1.0.0。
function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return Math.sign(diff);
  }
  return 0;
}

// 安装包文件名：只能是更新目录下的单个文件名（与 packages.cjs 的 safePath 同样拒绝 / \ : 与 . ..）。
function safeFileName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255
    && !/[/\\:\0]/.test(name) && !name.startsWith('.') && name !== 'latest.json';
}

function createLauncherUpdates({ dir, publicUrl } = {}) {
  const root = resolve(dir);

  async function latest() {
    let text;
    try {
      text = await readFile(join(root, 'latest.json'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const release = JSON.parse(text);
    if (typeof release.version !== 'string' || !VERSION.test(release.version)) {
      console.error('[launcher-update] latest.json 的 version 无效');
      return null;
    }
    return release;
  }

  // 请求方可以访问到本服务的地址：优先使用配置的公开地址，否则取请求的 Host。
  function baseUrl(headers) {
    if (publicUrl) return publicUrl.replace(/\/+$/, '');
    const host = headers.host ?? headers[':authority'] ?? '';
    if (!/^[A-Za-z0-9.\-]+(:\d+)?$|^\[[0-9A-Fa-f:.]+\](:\d+)?$/.test(host)) return null;
    return `http://${host}`;
  }

  return {
    compareVersions,

    // 返回 null 表示没有更新（204）。
    async check({ target, arch, currentVersion, headers }) {
      if (!VERSION.test(currentVersion)) throw Object.assign(new Error('版本号格式无效。'), { status: 400 });
      const release = await latest();
      if (!release || compareVersions(release.version, currentVersion) <= 0) return null;
      const platform = release.platforms?.[`${target}-${arch}`];
      if (!platform || !safeFileName(platform.url) || typeof platform.signature !== 'string') return null;
      const base = baseUrl(headers);
      if (!base) throw Object.assign(new Error('无效的 Host。'), { status: 400 });
      return {
        version: release.version,
        notes: release.notes ?? '',
        pub_date: release.pub_date,
        url: `${base}/launcher/${encodeURIComponent(platform.url)}`,
        signature: platform.signature,
      };
    },

    // 只提供 latest.json 中登记的安装包。
    async file(name) {
      if (!safeFileName(name)) return null;
      const release = await latest().catch(() => null);
      const listed = Object.values(release?.platforms ?? {}).some((platform) => platform?.url === name);
      if (!listed) return null;
      const full = join(root, name);
      if (!full.startsWith(root + sep)) return null;
      const info = await stat(full).catch(() => null);
      if (!info?.isFile()) return null;
      return { size: info.size, open: (start, end) => createReadStream(full, { start, end }) };
    },
  };
}

module.exports = { createLauncherUpdates, compareVersions };
