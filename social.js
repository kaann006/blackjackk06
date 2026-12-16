'use strict';

/**
 * @file social.js
 * Ana menü bölümlerinin sunucu tarafı: sıralama, profil, günlük görevler, arkadaşlar.
 * Veritabanına yalnızca `rpc(name, args)` ile dokunur (supabase-social.sql). Kimlik her zaman
 * `socket.data.user` (doğrulanmış token) üzerinden gelir; istemcinin gönderdiği playerId'ye güvenilmez.
 *
 * Olaylar (istemci -> sunucu): get_leaderboard, get_profile, get_quests, claim_quest {questId},
 *   get_friends, friend_request {code}, friend_respond {code, accept}, friend_remove {code}
 *   get_badges, dm_open {code}, dm_send {code, text}, dm_read {code}
 * Olaylar (sunucu -> istemci): leaderboard, profile, quests, quest_claimed, friends, friend_result,
 *   badges {requests, unread}, friends_changed, dm_history {code, name, messages, blocked, firstNotice}, dm_message
 * Engelleme, şikâyet, mesaj silme ve gizlilik olayları moderation.js'tedir.
 */

/** Arkadaş kodu biçimi: 8 karakter (görsel için "XXXX-XXXX" yazılabilir). */
const CODE_RE = /^[A-Za-z0-9-\s]{1,20}$/;
const QUEST_IDS = new Set(['play5', 'win3', 'play15']);
const { checkContent } = require('./moderation');
const DM_MIN_INTERVAL_MS = 400;

/** Özel mesaj metni: kontrol karakterleri atılır, boşluklar toparlanır, en çok 300 karakter. */
function sanitizeDm(v) {
  if (typeof v !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
}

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
 *   moderation?: ReturnType<import('./moderation').createModeration>,  // verilmezse eski davranış aynen sürer
 * }} deps
 */
function attachSocial({ manager, io, rpc, on, ClientError, activeSessions, sendSession, moderation = null }) {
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
    call('record_round_stats', { p_results: rows })
      .then(() => { for (const r of rows) void notifyQuests(r.player_id); })
      .catch(() => {});
  });

  // Görev tamamlanınca (masada olsa bile) bildirim: aynı görev için gün başına yalnızca bir kez.
  const notified = new Map(); // playerId -> Set("<reset_at>:<questId>")
  const readyOf = (q) => (q && q.status === 'ok' ? q.quests.filter((t) => t.progress >= t.target && !t.claimed).map((t) => ({ ...t, key: `${q.reset_at}:${t.id}` })) : []);
  async function notifyQuests(playerId, { seedOnly = false } = {}) {
    const s = socketOf(playerId);
    if (!s || s.data.user?.isGuest) return;
    try {
      const ready = readyOf(await call('get_quests', { p_player_id: playerId }));
      let seen = notified.get(playerId);
      if (!seen) { seen = new Set(); notified.set(playerId, seen); }
      const fresh = ready.filter((t) => !seen.has(t.key));
      for (const t of ready) seen.add(t.key);
      if (seedOnly) return;
      for (const t of fresh) s.emit('quest_ready', { id: t.id, reward: t.reward, target: t.target });
      if (fresh.length) await pushBadges(playerId);
    } catch { /* bildirim hatası oyunu etkilemez */ }
  }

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

  /** Hesabın aktif soketi (varsa). */
  const socketOf = (playerId) => {
    const s = activeSessions.get(playerId);
    return s && s.connected && !s.data.replaced ? s : null;
  };

  /** Hesabın rozetlerini (istek + okunmamış mesaj) yeniden hesaplayıp aktif soketine yollar. */
  async function pushBadges(playerId, extra) {
    const s = socketOf(playerId);
    if (!s) return;
    try {
      const b = await call('get_badges', { p_player_id: playerId });
      if (extra) s.emit(extra);
      s.emit('badges', b);
    } catch { /* rozet hatası oyunu etkilemez */ }
  }

  function registerSocket(socket) {
    const user = socket.data.user;
    if (!user) return;
    const ready = (async () => {
      if (socket.data.ready) await socket.data.ready;
      const prof = await call('ensure_profile', { p_player_id: user.id, p_name: user.name, p_is_guest: !!user.isGuest });
      // Oyuncunun seçtiği takma ad, giriş sağlayıcısındaki addan önce gelir.
      if (prof && typeof prof.name === 'string' && prof.name && prof.name !== user.name) {
        user.name = prof.name; socket.data.name = prof.name;
        await sendSession(socket);
      }
    })().catch(() => {});
    ready.then(() => { pushBadges(user.id); void notifyQuests(user.id, { seedOnly: true }); });
    const h = (event, fn) => on(socket, event, async (ctx) => { await ready; await fn(ctx); }, { requireTable: false });
    const pid = () => socket.data.user.id;

    h('get_leaderboard', async () => {
      socket.emit('leaderboard', { status: 'ok', ...(await call('get_leaderboard', { p_player_id: pid() })) });
    });

    h('get_profile', async () => {
      socket.emit('profile', await call('get_profile', { p_player_id: pid() }));
    });

    // Takma ad: masadayken değiştirilemez (masadaki ad bellekte tutulur). Uygunsuz içerik moderasyon süzgecinden geçer.
    h('set_nickname', async ({ payload }) => {
      if (typeof payload.name !== 'string') throw new ClientError('INVALID_PAYLOAD', 'Geçersiz istek.');
      if (socket.data.tableId) throw new ClientError('LEAVE_TABLE_FIRST', 'Takma adı değiştirmek için önce masadan ayrılın.');
      const name = payload.name.replace(/\s+/g, ' ').trim().slice(0, 40);
      if (!checkContent(name).ok) { socket.emit('nickname_result', { status: 'rejected' }); return; }
      const out = await call('set_nickname', { p_player_id: pid(), p_name: name });
      if (out.status === 'ok') {
        socket.data.user.name = out.name;
        socket.data.name = out.name;
        await sendSession(socket);
        socket.emit('profile', await call('get_profile', { p_player_id: pid() }));
      }
      socket.emit('nickname_result', out);
    });

    h('get_quests', async () => {
      socket.emit('quests', await call('get_quests', { p_player_id: pid() }));
    });

    h('claim_quest', async ({ payload }) => {
      const questId = payload.questId;
      if (typeof questId !== 'string' || !QUEST_IDS.has(questId)) throw new ClientError('UNKNOWN_QUEST', 'Bilinmeyen görev.');
      // Masadaki bakiye bellekte tutulur; ödül yalnızca masa dışındayken cüzdana eklenir.
      if (socket.data.tableId) throw new ClientError('LEAVE_TABLE_FIRST', 'Ödülü almak için önce masadan ayrılın.');
      const out = await call('claim_quest_full', { p_player_id: pid(), p_quest_id: questId });
      socket.emit('quest_claimed', out.result);
      socket.emit('quests', out.quests);
      void pushBadges(pid());
    });

    // Çevrimiçi durumu: arkadaş gizlilik ayarını kapattıysa ya da seni engellediyse çevrimdışı görünür (moderation.js).
    const shapeFriends = async (data) => {
      if (data.status !== 'ok') return data;
      if (moderation) await moderation.warmPrivacy(data.friends.map((f) => f.player_id));
      const seen = (player_id) => (moderation ? moderation.presenceFor(pid(), player_id, presence(player_id)) : presence(player_id));
      return {
        status: 'ok',
        friends: data.friends.map(({ player_id, code, name, unread }) => ({ code, name, unread: Number(unread) || 0, ...seen(player_id) })),
        incoming: data.incoming,
        outgoing: data.outgoing,
      };
    };
    const sendFriends = async () => { socket.emit('friends', await shapeFriends(await call('get_friends', { p_player_id: pid() }))); };

    h('get_friends', sendFriends);

    const friendAct = (action, extra = {}) => async ({ payload }) => {
      const code = cleanCode(payload.code);
      const out = await call('friends_act', { p_player_id: pid(), p_action: action, p_code: code, p_accept: payload.accept === true, ...extra });
      socket.emit('friend_result', { action, ...out.result });
      socket.emit('friends', await shapeFriends(out.list));
      // Karşı taraf çevrimiçiyse rozet ve listesi hemen güncellensin.
      if (out.target_id && ['sent', 'accepted', 'removed', 'declined'].includes(out.result.status)) void pushBadges(out.target_id, 'friends_changed');
      void pushBadges(pid());
    };
    h('friend_request', friendAct('request'));
    h('friend_respond', friendAct('respond'));
    h('friend_remove', friendAct('remove'));

    h('get_badges', async () => { socket.emit('badges', await call('get_badges', { p_player_id: pid() })); });

    // ---- Özel sohbet ----
    h('dm_open', async ({ payload }) => {
      const code = cleanCode(payload.code);
      const out = await call('get_friend_messages', { p_player_id: pid(), p_code: code, p_limit: 60 });
      if (out.status !== 'ok') throw new ClientError('NOT_FRIENDS', 'Bu kişiyle arkadaş değilsiniz.');
      // Silinen mesajlar ve engellediğim kişinin mesajları süzülür; "ilk özel mesaj" uyarısı bilgisi eklenir.
      const view = moderation ? await moderation.prepareDmHistory(socket, code, out) : { messages: out.messages, blocked: null, firstNotice: false };
      socket.emit('dm_history', { code, name: out.name, messages: view.messages, blocked: view.blocked, firstNotice: view.firstNotice });
      void pushBadges(pid());
    });

    h('dm_read', async ({ payload }) => {
      await call('mark_friend_read', { p_player_id: pid(), p_code: cleanCode(payload.code) });
      void pushBadges(pid());
    });

    h('dm_send', async ({ payload }) => {
      const code = cleanCode(payload.code);
      const text = sanitizeDm(payload.text);
      if (!text) throw new ClientError('EMPTY_MESSAGE', 'Boş mesaj gönderilemez.');
      const now = Date.now();
      if (now - (socket.data.lastDmAt ?? 0) < DM_MIN_INTERVAL_MS) throw new ClientError('RATE_LIMITED', 'Çok hızlı mesaj yazıyorsunuz, lütfen yavaşlayın.');
      socket.data.lastDmAt = now;
      // Sunucu tarafı denetim: içerik/spam, tekrar, gönderim sıklığı ve engelleme (arayüzden bağımsız).
      if (moderation) await moderation.guardDmSend(socket, code, text);
      const r = await call('send_friend_message', { p_player_id: pid(), p_code: code, p_body: text });
      if (r.status !== 'sent') throw new ClientError('NOT_FRIENDS', 'Bu kişiyle arkadaş değilsiniz.');
      socket.emit('dm_message', { code, id: r.id, mine: true, text: r.text, at: r.at });
      const target = socketOf(r.to_id);
      if (target) {
        target.emit('dm_message', { code: r.from_code, name: r.from_name, id: r.id, mine: false, text: r.text, at: r.at });
        void pushBadges(r.to_id);
      }
    });
  }

  return { registerSocket };
}

module.exports = { attachSocial, summarizeBatch, sanitizeDm };
