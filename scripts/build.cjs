'use strict';

// npm run build：构建 Windows 安装包（tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc）。
// bundle.createUpdaterArtifacts 要求用私钥为安装包签名：环境变量中没有 TAURI_SIGNING_PRIVATE_KEY 时，
// 从 ~/.dianjingmiao/updater.key（及可选的 updater.password）读取。私钥只经环境变量传给 tauri，不会被打印。
const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { delimiter, join } = require('node:path');

const ROOT = join(__dirname, '..');
const KEY_DIR = join(homedir(), '.dianjingmiao');
const TAURI_ARGS = ['build', '--runner', 'cargo-xwin', '--target', 'x86_64-pc-windows-msvc'];

function signingEnv() {
  if (process.env.TAURI_SIGNING_PRIVATE_KEY) return {};
  const keyFile = join(KEY_DIR, 'updater.key');
  if (!existsSync(keyFile)) {
    throw new Error(`找不到更新签名私钥 ${keyFile}，也没有设置 TAURI_SIGNING_PRIVATE_KEY（见 README「发布启动器新版本」）`);
  }
  const passwordFile = join(KEY_DIR, 'updater.password');
  return {
    TAURI_SIGNING_PRIVATE_KEY: readFileSync(keyFile, 'utf8').trim(),
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: existsSync(passwordFile)
      ? readFileSync(passwordFile, 'utf8').replace(/\r?\n$/, '')
      : process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '',
  };
}

// 交叉编译需要的工具链（与 README 的构建说明一致）；已在 PATH 中时不受影响。
function buildEnv() {
  const extra = ['/opt/homebrew/opt/rustup/bin', join(homedir(), '.cargo', 'bin'), '/opt/homebrew/opt/llvm/bin'].filter(existsSync);
  return {
    ...process.env,
    ...signingEnv(),
    PATH: [...extra, process.env.PATH].join(delimiter),
    RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN || 'stable',
  };
}

function build(extraArgs = []) {
  const result = spawnSync('npx', ['tauri', ...TAURI_ARGS, ...extraArgs], { cwd: ROOT, env: buildEnv(), stdio: 'inherit', shell: process.platform === 'win32' });
  return result.status ?? 1;
}

if (require.main === module) {
  try {
    process.exitCode = build(process.argv.slice(2));
  } catch (error) {
    console.error(`✖ ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { build };
