'use strict';

// 账号与组队大厅（spec/openapi.yaml）。
//
// 账号：玩家 ID（8 位数字，系统分配）+ 昵称（全平台唯一），游戏直接使用这套身份（登录票据，见 tickets.cjs）。
// 在线状态：启动器在游戏运行期间每分钟上报一次（PUT /v1/me/presence），只存在内存中，超过 PRESENCE_TTL 未上报视为下线。
// 大厅里有两种房间：
//   live  游戏服务器上报的实时房间（live-rooms.cjs），可一键加入
//   post  玩家发布的招募帖，联系方式就是发布者的昵称
class LobbyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const NICKNAME_MAX = 12;
const PRESENCE_TTL = 150_000;
const PRESENCE_MAX_GAMES = 8;

function text(value, label, max, required = false) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if ((required && !normalized) || [...normalized].length > max) {
    throw new LobbyError(400, `${label}需填写 ${required ? '1–' : '不超过 '}${max} 个字符。`);
  }
  return normalized;
}

// 昵称：1–12 个字符，连续空白合并为一个空格，去掉控制字符。
function cleanNickname(value) {
  const name = typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().replace(/\s+/g, ' ') : '';
  if (!name || [...name].length > NICKNAME_MAX) throw new LobbyError(400, `昵称需为 1–${NICKNAME_MAX} 个字符。`);
  return name;
}

// catalog()：当前游戏目录。store：{ read, write } 持久化 { accounts, posts }。
// tickets：登录票据（tickets.cjs）。liveRooms(gameId)：实时房间（live-rooms.cjs）。
function createLobby({ catalog, store, id, secret, digest, playerId: newPlayerId, tickets, liveRooms, now = () => Date.now() }) {
  // playerId → { at, games: Map(gameId → 上线时间) }
  const presence = new Map();

  function onlineNow() {
    const cutoff = now() - PRESENCE_TTL;
    for (const [pid, entry] of presence) if (entry.at < cutoff) presence.delete(pid);
    return presence;
  }

  // 某个游戏的在线人数，以及除 self 以外最近一位玩家的上线时间（启动器据此提醒「有玩家上线」）。
  function onlineIn(gameId, self) {
    let count = 0;
    let latest = 0;
    for (const [pid, entry] of onlineNow()) {
      const since = entry.games.get(gameId);
      if (since === undefined) continue;
      count += 1;
      if (pid !== self) latest = Math.max(latest, since);
    }
    return { online: count, lastOnlineAt: latest ? new Date(latest).toISOString() : null };
  }

  function gameFor(gameId) {
    const game = catalog().find((entry) => entry.id === gameId);
    if (!game) throw new LobbyError(404, '游戏不存在。');
    return game;
  }

  const nicknameTaken = (data, name, except) =>
    data.accounts.some((a) => a !== except && a.nickname.toLowerCase() === name.toLowerCase());

  function accountFor(data, verifier) {
    const account = verifier && data.accounts.find((entry) => entry.verifier === verifier);
    if (!account) throw new LobbyError(401, '登录已失效，请重新登录。');
    return account;
  }

  const profile = (account) => ({ playerId: account.playerId, nickname: account.nickname });

  function rooms(data, gameId) {
    const byId = new Map(data.accounts.map((a) => [a.playerId, a]));
    const posts = data.posts.filter((post) => post.gameId === gameId).reverse().map((post) => ({
      kind: 'post',
      roomId: post.roomId,
      gameId,
      title: post.title,
      note: post.note,
      createdAt: post.createdAt,
      owner: profile(byId.get(post.ownerId)),
    }));
    return [...liveRooms(gameId), ...posts];
  }

  function bodyObject(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new LobbyError(400, '请求需要 JSON 对象。');
    }
    return input;
  }

  async function call({ method, path, body, authorization }) {
    try {
      const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{40,100})$/i)?.[1];
      const verifier = token ? await digest(token) : null;
      const data = store.read();
      const segments = path.split('/').slice(1);

      if (path === '/v1/accounts' && method === 'POST') {
        const requested = body?.nickname ? cleanNickname(body.nickname) : null;
        if (requested && nicknameTaken(data, requested)) throw new LobbyError(409, '这个昵称已被使用。');
        let pid;
        do pid = newPlayerId(); while (data.accounts.some((a) => a.playerId === pid));
        let nickname = requested ?? `玩家${pid.slice(-6)}`;
        while (nicknameTaken(data, nickname)) nickname = `玩家${newPlayerId().slice(-6)}`;
        const loginSecret = secret();
        const account = { playerId: pid, nickname, verifier: await digest(loginSecret), createdAt: new Date().toISOString() };
        data.accounts.push(account);
        store.write(data);
        return { status: 201, body: { ...profile(account), loginSecret } };
      }

      if (path === '/v1/me' && method === 'GET') {
        return { status: 200, body: profile(accountFor(data, verifier)) };
      }

      if (path === '/v1/me' && method === 'PUT') {
        const account = accountFor(data, verifier);
        const nickname = cleanNickname(bodyObject(body).nickname);
        if (nicknameTaken(data, nickname, account)) throw new LobbyError(409, '这个昵称已被使用。');
        account.nickname = nickname;
        store.write(data);
        return { status: 200, body: profile(account) };
      }

      // 登录票据：启动器启动游戏前申请，交给游戏（docs/开发者接入文档.md「四、五」）。
      if (segments.length === 4 && segments[1] === 'games' && segments[3] === 'tickets' && method === 'POST') {
        const account = accountFor(data, verifier);
        const game = gameFor(segments[2]);
        return { status: 201, body: { ...tickets.issue({ ...profile(account), gameId: game.id }), ...profile(account) } };
      }

      if (path === '/v1/tickets/key' && method === 'GET') {
        return { status: 200, body: tickets.publicKey };
      }

      if (path === '/v1/tickets/verify' && method === 'POST') {
        const input = bodyObject(body);
        if (typeof input.gameId !== 'string') throw new LobbyError(400, '需要 gameId。');
        const result = tickets.check(input.ticket, input.gameId);
        if (!result) throw new LobbyError(401, '票据无效或已过期。');
        return { status: 200, body: result };
      }

      // 启动器上报自己正在运行的游戏（完整列表，空列表表示下线）。
      if (path === '/v1/me/presence' && method === 'PUT') {
        const account = accountFor(data, verifier);
        const input = bodyObject(body);
        if (!Array.isArray(input.games) || input.games.length > PRESENCE_MAX_GAMES) {
          throw new LobbyError(400, `games 需为不超过 ${PRESENCE_MAX_GAMES} 个游戏 ID 的数组。`);
        }
        const known = new Set(catalog().map((game) => game.id));
        const previous = onlineNow().get(account.playerId)?.games ?? new Map();
        const games = new Map(input.games.filter((gameId) => known.has(gameId)).map((gameId) => [gameId, previous.get(gameId) ?? now()]));
        if (games.size) presence.set(account.playerId, { at: now(), games });
        else presence.delete(account.playerId);
        return { status: 204, body: null };
      }

      if (path === '/v1/game-status' && method === 'GET') {
        const self = verifier ? data.accounts.find((entry) => entry.verifier === verifier)?.playerId : undefined;
        return {
          status: 200,
          body: catalog().map((game) => {
            const list = rooms(data, game.id);
            const live = list.filter((room) => room.kind === 'live');
            return {
              gameId: game.id,
              rooms: list.length,
              players: live.length ? live.reduce((sum, room) => sum + room.players, 0) : null,
              ...onlineIn(game.id, self),
            };
          }),
        };
      }

      if (segments.length === 4 && segments[1] === 'games' && segments[3] === 'rooms') {
        const game = gameFor(segments[2]);
        if (method === 'GET') return { status: 200, body: rooms(data, game.id) };
        if (method === 'POST') {
          const account = accountFor(data, verifier);
          const input = bodyObject(body);
          const post = {
            roomId: id('r'),
            gameId: game.id,
            ownerId: account.playerId,
            createdAt: new Date().toISOString(),
            title: text(input.title, '标题', 40, true),
            note: text(input.note, '说明', 120),
          };
          data.posts.push(post);
          store.write(data);
          return { status: 201, body: rooms(data, game.id).find((room) => room.roomId === post.roomId) };
        }
      }

      if (segments.length === 3 && segments[1] === 'rooms' && method === 'DELETE') {
        const account = accountFor(data, verifier);
        const index = data.posts.findIndex((post) => post.roomId === segments[2]);
        if (index < 0) throw new LobbyError(404, '招募已不存在。');
        if (data.posts[index].ownerId !== account.playerId) throw new LobbyError(403, '只有发布者可以关闭招募。');
        data.posts.splice(index, 1);
        store.write(data);
        return { status: 204, body: null };
      }

      throw new LobbyError(404, '接口不存在。');
    } catch (error) {
      if (!(error instanceof LobbyError)) throw error;
      return { status: error.status, body: { message: error.message } };
    }
  }

  // 由登录口令得到玩家 ID（云存档等不经 call 的接口使用），无效时抛出 401。
  async function playerFor(authorization) {
    const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{40,100})$/i)?.[1];
    const verifier = token ? await digest(token) : null;
    try {
      return accountFor(store.read(), verifier).playerId;
    } catch (error) {
      throw Object.assign(new Error(error.message), { status: 401 });
    }
  }

  return { call, playerFor };
}

module.exports = { createLobby, cleanNickname, NICKNAME_MAX };
