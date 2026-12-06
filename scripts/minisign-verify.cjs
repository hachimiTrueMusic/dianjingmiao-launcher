'use strict';

// 校验 Tauri 更新签名（minisign 格式，与 tauri-plugin-updater 的校验一致）：
//   公钥：base64( "untrusted comment: ...\n" + base64("Ed" + keyId[8] + publicKey[32]) )
//   签名：base64( "untrusted comment: ...\n" + base64(alg[2] + keyId[8] + sig[64]) + "\n"
//                + "trusted comment: ...\n" + base64(globalSig[64]) )
//   alg 为 "ED" 时签名对象是文件的 BLAKE2b-512 摘要，为 "Ed" 时是文件本身；
//   globalSig 是对 sig + 可信注释的签名（可信注释中记录了 version）。
//
// 用法：node scripts/minisign-verify.cjs <文件> <文件.sig>   （公钥取自 src-tauri/tauri.conf.json）
const { createHash, createPublicKey, verify } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const lines = (base64) => Buffer.from(base64.trim(), 'base64').toString('utf8').split(/\r?\n/).filter(Boolean);

function parsePublicKey(pubkey) {
  const raw = Buffer.from(lines(pubkey)[1], 'base64');
  if (raw.length !== 42 || raw.subarray(0, 2).toString() !== 'Ed') throw new Error('公钥格式无效');
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw.subarray(10)]),
    format: 'der',
    type: 'spki',
  });
  return { keyId: raw.subarray(2, 10), key };
}

// 返回 { trustedComment, version }；校验失败时抛出错误。
function verifyFile(bytes, signature, pubkey) {
  const { keyId, key } = parsePublicKey(pubkey);
  const [, sigLine, trusted, globalLine] = lines(signature);
  const sig = Buffer.from(sigLine ?? '', 'base64');
  if (sig.length !== 74 || !trusted?.startsWith('trusted comment: ')) throw new Error('签名格式无效');
  const alg = sig.subarray(0, 2).toString();
  if (!sig.subarray(2, 10).equals(keyId)) throw new Error('签名与公钥不匹配（密钥 ID 不同）');
  const message = alg === 'ED' ? createHash('blake2b512').update(bytes).digest() : alg === 'Ed' ? bytes : null;
  if (!message) throw new Error('未知的签名算法');
  if (!verify(null, message, key, sig.subarray(10))) throw new Error('文件签名校验失败');
  const trustedComment = trusted.slice('trusted comment: '.length);
  const globalSig = Buffer.from(globalLine ?? '', 'base64');
  if (!verify(null, Buffer.concat([sig.subarray(10), Buffer.from(trustedComment)]), key, globalSig)) {
    throw new Error('可信注释签名校验失败');
  }
  const version = trustedComment.split('\t').find((field) => field.startsWith('version:'))?.slice('version:'.length) ?? null;
  return { trustedComment, version };
}

function configPublicKey(root = join(__dirname, '..')) {
  return JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')).plugins.updater.pubkey;
}

if (require.main === module) {
  const [file, sigFile] = process.argv.slice(2);
  if (!file || !sigFile) {
    console.error('用法：node scripts/minisign-verify.cjs <文件> <文件.sig>');
    process.exit(2);
  }
  try {
    const result = verifyFile(readFileSync(file), readFileSync(sigFile, 'utf8'), configPublicKey());
    console.log(`签名有效  version=${result.version ?? '(未记录)'}  ${result.trustedComment}`);
  } catch (error) {
    console.error(`签名无效：${error.message}`);
    process.exit(1);
  }
}

module.exports = { verifyFile, configPublicKey };
