'use strict';

/**
 * @file social.js
 * Ana menü bölümlerinin sunucu tarafı: sıralama, profil, günlük görevler, arkadaşlar.
 * Veritabanına yalnızca `rpc(name, args)` ile dokunur (supabase-social.sql). Kimlik her zaman
 * `socket.data.user` (doğrulanmış token) üzerinden gelir; istemcinin gönderdiği playerId'ye güvenilmez.
 *
 * Olaylar (istemci -> sunucu): get_leaderboard, get_profile, get_quests, claim_quest {questId},
 *   get_friends, friend_request {code}, friend_respond {code, accept}, friend_remove {code}
 * Olaylar (sunucu -> istemci): leaderboard, profile, quests, quest_claimed, friends, friend_result
 */

/** Arkadaş kodu biçimi: 8 karakter (görsel için "XXXX-XXXX" yazılabilir). */
const CODE_RE = /^[A-Za-z0-9-\s]{1,20}$/;
const QUEST_IDS = new Set(['play5', 'win3', 'play15']);

/**
 * Bir tur raporundan oyuncu başına el/galibiyet özeti çıkarır.
 * @param {{reports?: Array<{results?: Array<{playerId:string, hands?: Array<{net:number}>}>}>}} batch
 * @returns {Array<{player_id:string, hands:number, wins:number, best:number}>}
 */
function summarizeBatch(batch) {
  const byPlayer = new Map();
  for (const report of batch?.reports ?? []) {
    for (const r of report.results ?? []) {
      if (!r || typeof r.playerId !== 'string') continue;
      const hands = Array.isArray(r.hands) ? r.hands : [];
      if (!hands.length) continue;
      const cur = byPlayer.get(r.playerId) ?? { player_id: r.playerId, hands: 0, wins: 0, best: 0 };
      for (const h of hands) {
        cur.hands += 1;
        const net = Number(h?.net) || 0;
        if (net > 0) { cur.wins += 1; cur.best = Math.max(cur.best, Math.floor(net)); }
      }
      byPlayer.set(r.playerId, cur);
    }
  }
  return [...byPlayer.values()];
}

/**
 * @param {{
 *   manager: import('events').EventEmitter,
 *   io: import('socket.io').Server,
 *   rpc: (name:string, args:Record<string,unknown>) => Promise<{data:any, error:any}>,
 *   on: Function,                         // server.js'teki `on(socket, event, handler, opts)` sarmalayıcısı
 *   ClientError: new (code:string, message:string) => Error,
 *   activeSessions: Map<string, import('socket.io').Socket>,
 *   sendSession: (socket:any) => Promise<void>,
 * }} deps
 */
function attachSocial({ manager, io, rpc, on, ClientError, activeSessions, sendSession }) {
  async function call(name, args) {
    let res;
    try {
      res = await rpc(name, args);
    } catch (err) {
      console.error(`[social] ${name} çağrısı başarısız:`, err.message);
      throw new ClientError('SOCIAL_UNAVAILABLE', 'Bu bölüm şu an kullanılamıyor, lütfen sonra tekrar deneyin.');
    }
    if (!res || res.error) {
      console.error(`[social] ${name} hatası:`, res?.error?.message);
      throw new ClientError('SOCIAL_UNAVAILABLE', 'Bu bölüm şu an kullanılamıyor, lütfen sonra tekrar deneyin.');
    }
    return res.data;
  }

  // Turlar bittikçe istatistik yaz (sıralama değil; görev ilerlemesi ve profil için). Hata oyunu etkilemez.
  manager.on('payoutBatch', (batch) => {
    const rows = summarizeBatch(batch);
    if (!rows.length) return;
    call('record_round_stats', { p_results: rows }).catch(() => {});
  });

  const cleanCode = (v) => {
    if (typeof v !== 'string' || !CODE_RE.test(v)) throw new ClientError('INVALID_CODE', 'Arkadaş kodu geçersiz.');
    return v.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  };

  /** Çevrimiçi durumu: aktif oturumu olan hesap çevrimiçi; masadaysa masa adı eklenir. */
  function presence(playerId) {
    const s = activeSessions.get(playerId);
    if (!s || s.data.replaced || !s.connected) return { online: false, tableId: null };
    return { online: true, tableId: s.data.tableId ?? null };
  }

  function registerSocket(socket) {
    const user = socket.data.user;
    if (!user) return;
    const ready = (async () => {
      if (socket.data.ready) await socket.data.ready;
      await call('ensure_profile', { p_player_id: user.id, p_name: user.name, p_is_guest: !!user.isGuest });
    })().catch(() => {});
    const h = (event, fn) => on(socket, event, async (ctx) => { await ready; await fn(ctx); }, { requireTable: false });
    const pid = () => socket.data.user.id;

    h('get_leaderboard', async () => {
      socket.emit('leaderboard', { status: 'ok', ...(await call('get_leaderboard', { p_player_id: pid() })) });
    });

    h('get_profile', async () => {
      socket.emit('profile', await call('get_profile', { p_player_id: pid() }));
    });

    h('get_quests', async () => {
      socket.emit('quests', await call('get_quests', { p_player_id: pid() }));
    });

    h('claim_quest', async ({ payload }) => {
      const questId = payload.questId;
      if (typeof questId !== 'string' || !QUEST_IDS.has(questId)) throw new ClientError('UNKNOWN_QUEST', 'Bilinmeyen görev.');
      // Masadaki bakiye bellekte tutulur; ödül yalnızca masa dışındayken cüzdana eklenir.
      if (socket.data.tableId) throw new ClientError('LEAVE_TABLE_FIRST', 'Ödülü almak için önce masadan ayrılın.');
      const result = await call('claim_quest', { p_player_id: pid(), p_quest_id: questId });
      socket.emit('quest_claimed', result);
      if (result.status === 'claimed') await sendSession(socket);
      socket.emit('quests', await call('get_quests', { p_player_id: pid() }));
    });

    const sendFriends = async () => {
      const data = await call('get_friends', { p_player_id: pid() });
      if (data.status !== 'ok') return void socket.emit('friends', data);
      socket.emit('friends', {
        status: 'ok',
        friends: data.friends.map(({ player_id, code, name }) => ({ code, name, ...presence(player_id) })),
        incoming: data.incoming,
        outgoing: data.outgoing,
      });
    };

    h('get_friends', sendFriends);

    h('friend_request', async ({ payload }) => {
      const code = cleanCode(payload.code);
      socket.emit('friend_result', { action: 'request', ...(await call('friend_request', { p_player_id: pid(), p_code: code })) });
      await sendFriends();
    });

    h('friend_respond', async ({ payload }) => {
      const code = cleanCode(payload.code);
      socket.emit('friend_result', { action: 'respond', ...(await call('friend_respond', { p_player_id: pid(), p_code: code, p_accept: payload.accept === true })) });
      await sendFriends();
    });

    h('friend_remove', async ({ payload }) => {
      const code = cleanCode(payload.code);
      socket.emit('friend_result', { action: 'remove', ...(await call('friend_remove', { p_player_id: pid(), p_code: code })) });
      await sendFriends();
    });
  }

  return { registerSocket };
}

module.exports = { attachSocial, summarizeBatch };
