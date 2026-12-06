'use strict';

// 登录票据：启动器启动游戏时向服务端申请，经环境变量 DJM_TICKET 交给游戏；游戏服务器验证后即可确认玩家身份。
//
// 格式：<payload>.<signature>，两段都是 base64url（无填充）。
//   payload   JSON：{ "v": 1, "pid": "玩家 ID", "nick": "昵称", "game": "游戏 ID", "exp": 过期时间（Unix 秒） }
//   signature 平台 Ed25519 私钥对 payload 段的 ASCII 字节的签名
// 游戏服务器可以用公开的平台公钥离线验证（GET /v1/tickets/key），也可以调用 POST /v1/tickets/verify。
const { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');

const TICKET_TTL_SECONDS = 12 * 3600;

function loadKey(file) {
  if (file && existsSync(file)) return createPrivateKey(readFileSync(file));
  const { privateKey } = generateKeyPairSync('ed25519');
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  return privateKey;
}

// file：私钥文件（不存在时生成）；省略时使用临时密钥（测试）。
function createTickets({ file, ttl = TICKET_TTL_SECONDS, now = () => Date.now() } = {}) {
  const privateKey = loadKey(file);
  const publicKey = createPublicKey(privateKey);
  // Ed25519 公钥的 SPKI DER 末尾 32 字节即原始公钥。
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);

  function issue({ playerId, nickname, gameId }) {
    const exp = Math.floor(now() / 1000) + ttl;
    const payload = Buffer.from(JSON.stringify({ v: 1, pid: playerId, nick: nickname, game: gameId, exp })).toString('base64url');
    const signature = sign(null, Buffer.from(payload), privateKey).toString('base64url');
    return { ticket: `${payload}.${signature}`, expiresAt: new Date(exp * 1000).toISOString() };
  }

  // 返回 { playerId, nickname, gameId, expiresAt }；无效、过期或不属于 gameId 时返回 null。
  function check(ticket, gameId) {
    if (typeof ticket !== 'string' || ticket.length > 1024) return null;
    const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(ticket);
    if (!match) return null;
    if (!verify(null, Buffer.from(match[1]), publicKey, Buffer.from(match[2], 'base64url'))) return null;
    let payload;
    try {
      payload = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (payload?.v !== 1 || payload.exp * 1000 < now()) return null;
    if (gameId !== undefined && payload.game !== gameId) return null;
    return { playerId: payload.pid, nickname: payload.nick, gameId: payload.game, expiresAt: new Date(payload.exp * 1000).toISOString() };
  }

  return {
    issue,
    check,
    publicKey: {
      algorithm: 'Ed25519',
      publicKey: raw.toString('base64'),
      pem: publicKey.export({ type: 'spki', format: 'pem' }),
    },
  };
}

module.exports = { createTickets, TICKET_TTL_SECONDS };
