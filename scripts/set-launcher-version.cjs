'use strict';

// 统一修改启动器版本号：src-tauri/tauri.conf.json、package.json（及 package-lock.json）、
// src-tauri/Cargo.toml（及 Cargo.lock）。
//
//   npm run version:launcher -- 1.0.1
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const ROOT = join(__dirname, '..');
const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  console.error('用法：npm run version:launcher -- <主版本.次版本.修订号>，例如 1.0.1');
  process.exit(2);
}

function editJson(file, change) {
  const path = join(ROOT, file);
  if (!existsSync(path)) return;
  const data = JSON.parse(readFileSync(path, 'utf8'));
  change(data);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

function editText(file, pattern, label) {
  const path = join(ROOT, file);
  if (!existsSync(path)) return;
  const text = readFileSync(path, 'utf8');
  if (!pattern.test(text)) {
    console.error(`${file}：找不到${label}`);
    process.exit(1);
  }
  writeFileSync(path, text.replace(pattern, (_, before) => `${before}${version}"`));
}

const previous = JSON.parse(readFileSync(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8')).version;
editJson('src-tauri/tauri.conf.json', (data) => { data.version = version; });
editJson('package.json', (data) => { data.version = version; });
editJson('package-lock.json', (data) => {
  data.version = version;
  if (data.packages?.['']) data.packages[''].version = version;
});
editText('src-tauri/Cargo.toml', /^(\[package\][^[]*?^version\s*=\s*")[^"]*"/m, ' [package] 的 version');
editText('src-tauri/Cargo.lock', /(\[\[package\]\]\nname = "dianjingmiao-launcher"\nversion = ")[^"]*"/, ' dianjingmiao-launcher 的版本');
console.log(`启动器版本 ${previous} → ${version}（tauri.conf.json、package.json、Cargo.toml）`);
