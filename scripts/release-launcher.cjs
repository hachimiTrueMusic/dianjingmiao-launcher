'use strict';

// 发布启动器新版本：构建并签名 NSIS 安装包，放入服务端的启动器更新目录并写入 latest.json。
//
//   npm run version:launcher -- 1.0.1
//   npm run release:launcher -- --notes "修复了……"
//   npm run release:launcher -- --notes-file notes.md
//
// 选项：
//   --notes <文本> / --notes-file <文件>   更新说明（必填其一），显示在启动器的更新提示中
//   --out <目录>                          输出目录，默认 LAUNCHER_UPDATE_DIR 或 server/launcher-update/
//   --skip-build                          不重新构建，直接发布 target 中已有的同版本安装包
//
// 签名私钥：~/.dianjingmiao/updater.key（密码可选：~/.dianjingmiao/updater.password）。
// 私钥只通过环境变量交给 tauri build，不会被打印或复制到仓库。
const { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { compareVersions } = require('../server/launcher-update.cjs');
const { verifyFile, configPublicKey } = require('./minisign-verify.cjs');
const { build } = require('./build.cjs');

const ROOT = join(__dirname, '..');
const TARGET = 'x86_64-pc-windows-msvc';
const PLATFORM = 'windows-x86_64';

function fail(message) {
  console.error(`✖ ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { out: process.env.LAUNCHER_UPDATE_DIR || join(ROOT, 'server', 'launcher-update') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => argv[++i] ?? fail(`${arg} 需要一个值`);
    if (arg === '--notes') options.notes = options.notes ? `${options.notes}；${value()}` : value(); // 多个 --notes 合成一行
    else if (arg === '--notes-file') options.notes = readFileSync(value(), 'utf8');
    else if (arg === '--out') options.out = value();
    else if (arg === '--skip-build') options.skipBuild = true;
    else fail(`未知参数：${arg}`);
  }
  options.out = resolve(options.out);
  options.notes = options.notes?.trim();
  if (!options.notes) fail('请用 --notes "<更新说明>" 或 --notes-file <文件> 提供更新说明');
  return options;
}

function readVersions() {
  const tauri = JSON.parse(readFileSync(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8')).version;
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
  const cargo = /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/m.exec(readFileSync(join(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8'))?.[1];
  if (!/^\d+\.\d+\.\d+$/.test(tauri ?? '')) fail(`tauri.conf.json 的 version 无效：${tauri}`);
  if (pkg !== tauri || cargo !== tauri) {
    fail(`版本号不一致：tauri.conf.json ${tauri}，package.json ${pkg}，Cargo.toml ${cargo}。请用 npm run version:launcher -- <版本> 统一`);
  }
  return tauri;
}

function findInstaller(version) {
  const dir = join(ROOT, 'src-tauri', 'target', TARGET, 'release', 'bundle', 'nsis');
  const name = existsSync(dir) && readdirSync(dir).find((file) => file.endsWith(`_${version}_x64-setup.exe`));
  if (!name) fail(`没有找到 ${version} 的安装包（${dir}）`);
  const exe = join(dir, name);
  if (!existsSync(`${exe}.sig`)) fail(`没有找到签名文件 ${exe}.sig（tauri.conf.json 需要 bundle.createUpdaterArtifacts）`);
  return exe;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const version = readVersions();

  const latestFile = join(options.out, 'latest.json');
  if (existsSync(latestFile)) {
    const published = JSON.parse(readFileSync(latestFile, 'utf8')).version;
    if (compareVersions(version, published) <= 0) {
      fail(`当前版本 ${version} 不高于已发布的 ${published}。请先运行 npm run version:launcher -- <新版本>`);
    }
  }

  if (options.skipBuild) {
    console.log(`跳过构建，使用已有的 ${version} 安装包`);
  } else {
    console.log(`构建电警喵启动器 ${version}（已签名）…`);
    let status;
    try {
      status = build();
    } catch (error) {
      fail(error.message);
    }
    if (status !== 0) fail('构建失败');
  }

  const exe = findInstaller(version);
  const signature = readFileSync(`${exe}.sig`, 'utf8').trim();
  try {
    const signed = verifyFile(readFileSync(exe), signature, configPublicKey(ROOT));
    if (signed.version && signed.version !== version) fail(`签名中记录的版本 ${signed.version} 与 ${version} 不一致`);
  } catch (error) {
    fail(`安装包签名无法用 tauri.conf.json 中的公钥校验：${error.message}`);
  }

  // 用 ASCII 文件名对外提供，避免下载地址中出现编码后的中文。
  const file = `DJMLauncher_${version}_x64-setup.exe`;
  mkdirSync(options.out, { recursive: true });
  copyFileSync(exe, join(options.out, file));
  writeFileSync(join(options.out, `${file}.sig`), `${signature}\n`);
  const latest = {
    version,
    notes: options.notes,
    pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    platforms: { [PLATFORM]: { url: file, signature } },
  };
  const temp = `${latestFile}.tmp`;
  writeFileSync(temp, `${JSON.stringify(latest, null, 2)}\n`);
  renameSync(temp, latestFile);

  console.log(`✔ 已发布启动器 ${version}`);
  console.log(`  ${join(options.out, file)}`);
  console.log(`  ${latestFile}`);
  console.log('  服务端每次请求都会读取 latest.json；如果更新目录在另一台服务器上，请把以上文件同步过去。');
}

main();
