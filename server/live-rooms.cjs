'use strict';

// 实时房间：游戏服务器定时上报自己当前的房间（整表替换），组队大厅直接显示，玩家可一键加入。
// 只存在内存中；某台游戏服务器超过 ttl 没有上报，它的房间就从大厅消失。
const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SERVER_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_ROOMS = 200;
const STATUS = ['waiting', 'playing'];

function fail(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function text(value, label, max, required) {
  if (value === undefined || value === null || value === '') {
    if (required) throw fail(`${label} 必填。`);
    return '';
  }
  if (typeof value !== 'string' || [...value].length > max || /[\p{Cc}\p{Cf}]/u.test(value)) throw fail(`${label} 必须是不超过 ${max} 个字符的文本。`);
  return value.trim();
}

function count(value, label, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw fail(`${label} 必须是 ${min}–${max} 的整数。`);
  return value;
}

function validate(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.rooms)) throw fail('请求需要 { "rooms": [...] }。');
  const server = input.server === undefined ? 'default' : input.server;
  if (typeof server !== 'string' || !SERVER_ID.test(server)) throw fail('server 只能用字母、数字和 _ . : -，最多 64 个字符。');
  if (input.rooms.length > MAX_ROOMS) throw fail(`一次最多上报 ${MAX_ROOMS} 个房间。`);
  const seen = new Set();
  const rooms = input.rooms.map((room, i) => {
    const at = `rooms[${i}]`;
    if (!room || typeof room !== 'object') throw fail(`${at} 必须是对象。`);
    if (typeof room.id !== 'string' || !ROOM_ID.test(room.id)) throw fail(`${at}.id 只能用字母、数字、_ 和 -，最多 64 个字符。`);
    if (seen.has(room.id)) throw fail(`房间 ${room.id} 重复。`);
    seen.add(room.id);
    const maxPlayers = count(room.maxPlayers, `${at}.maxPlayers`, 1, 1000);
    const status = room.status ?? 'waiting';
    if (!STATUS.includes(status)) throw fail(`${at}.status 只能是 ${STATUS.join(' 或 ')}。`);
    return {
      id: room.id,
      title: text(room.title, `${at}.title`, 40, true),
      players: count(room.players, `${at}.players`, 0, maxPlayers),
      maxPlayers,
      status,
      joinable: room.joinable === undefined ? status === 'waiting' : room.joinable === true,
      note: text(room.note, `${at}.note`, 80, false),
    };
  });
  return { server, rooms };
}

function createLiveRooms({ ttl = 90_000, now = () => Date.now() } = {}) {
  // `${gameId}\0${server}` → { gameId, at, rooms }
  const reports = new Map();

  function report(gameId, input) {
    const { server, rooms } = validate(input);
    const key = `${gameId}\0${server}`;
    if (rooms.length) reports.set(key, { gameId, at: now(), rooms });
    else reports.delete(key);
    return { accepted: rooms.length, ttlSeconds: Math.round(ttl / 1000) };
  }

  // 大厅里的实时房间（lobby.cjs 与玩家发布的招募合并返回）。
  function list(gameId) {
    const cutoff = now() - ttl;
    const out = [];
    for (const [key, entry] of reports) {
      if (entry.at < cutoff) { reports.delete(key); continue; }
      if (entry.gameId !== gameId) continue;
      const createdAt = new Date(entry.at).toISOString();
      for (const room of entry.rooms) {
        out.push({
          kind: 'live',
          roomId: room.id,
          gameId,
          title: room.title,
          note: room.note,
          createdAt,
          players: room.players,
          maxPlayers: room.maxPlayers,
          status: room.status,
          joinable: room.joinable,
        });
      }
    }
    // 可加入的在前，其次人多的。
    return out.sort((a, b) => Number(b.joinable) - Number(a.joinable) || b.players - a.players);
  }

  return { report, list };
}

module.exports = { createLiveRooms, ROOM_ID };
