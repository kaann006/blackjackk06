'use strict';

/**
 * @file achievements.js
 * Başarımlar, rozetler, XP/seviye ve profil kişiselleştirme (sunucu tarafı). Veritabanı: supabase-achievements.sql.
 *
 * Güvenlik ilkesi: İLERLEME İSTEMCİDEN GELMEZ. Sayaçlar yalnızca şu sunucu doğrulamalı kaynaklardan beslenir:
 *   - motorun ürettiği, veritabanına başarıyla yazılmış tur ödeme raporları (`payoutBatch`),
 *   - doğrulanmış token ile bağlanma (günlük giriş),
 *   - mevcut arkadaşlık sisteminin (get_friends) döndürdüğü arkadaş sayısı.
 * İstemcinin yollayabildiği tek şey profil tercihleridir (unvan, çerçeve, öne çıkan rozet, gizlilik) ve bunlar
 * veritabanında seviye/kazanım kurallarına göre yeniden doğrulanır.
 *
 * Olaylar (istemci -> sunucu): get_achievements, set_profile {title?, frame?, featured?, visibility?, allow_invites?},
 *   get_player_profile {code}
 * Olaylar (sunucu -> istemci): achievements {…}, profile_saved {status}, ach_notify {unlocked, xp_gain, level, level_before},
 *   player_profile {code, name, …}
 * Veritabanı kurulu değilse (SQL çalıştırılmadıysa) bu bölüm "kullanılamıyor" der; oyun ve diğer sosyal özellikler etkilenmez.
 */

const CODE_RE = /^[A-Za-z0-9-\s]{1,20}$/;
const MIN_INTERVAL_MS = 400;
const SESSION_MAP_MAX = 5000;

/** profile patch alanları (yalnızca bunlar kabul edilir) */
const PATCH_KEYS = ['title', 'frame', 'featured', 'visibility', 'allow_invites'];
const VISIBILITY = ['everyone', 'friends', 'private'];

/**
 * Bir ödeme paketinden oyuncu başına el sonuç dizisi çıkarır.
 *   B = blackjack (kazanç), W = kazanç, P = beraberlik, L = kayıp/bust.
 * @param {{reports?: Array<{results?: Array<{playerId:string, hands?: Array<{result?:string, net?:number}>}>}>}} batch
 * @param {(playerId:string) => string|null} [sessionOf]
 * @returns {Array<{player_id:string, seq:string, best:number, session:string|null}>}
 */
function summarizeForAchievements(batch, sessionOf = () => null) {
  const by = new Map();
  for (const report of batch?.reports ?? []) {
    for (const r of report.results ?? []) {
      if (!r || typeof r.playerId !== 'string' || !Array.isArray(r.hands)) continue;
      const cur = by.get(r.playerId) ?? { player_id: r.playerId, seq: '', best: 0, session: sessionOf(r.playerId) ?? null };
      for (const h of r.hands) {
        const net = Number(h?.net) || 0;
        const res = String(h?.result ?? '').toUpperCase();
        let c;
        if (res === 'BLACKJACK') c = 'B';
        else if (res === 'WIN' || net > 0) c = 'W';
        else if (res === 'PUSH' || net === 0) c = 'P';
        else c = 'L';
        cur.seq += c;
        if (net > 0) cur.best = Math.max(cur.best, Math.floor(net));
      }
      if (cur.seq) by.set(r.playerId, cur);
    }
  }
  // SQL tek satırda en çok 200 el kabul eder; çok uzun dizi parçalanır (sıra korunur, en iyi kazanç ilk parçada).
  const rows = [];
  for (const row of by.values()) {
    for (let i = 0; i < row.seq.length; i += 200) {
      rows.push({ ...row, seq: row.seq.slice(i, i + 200), best: i === 0 ? row.best : 0 });
    }
  }
  return rows;
}

/**
 * @param {{
 *   manager: import('events').EventEmitter,
 *   rpc: (name:string, args:Record<string,unknown>) => Promise<{data:any, error:any}>,
 *   on: Function,
 *   ClientError: new (code:string, message:string) => Error,
 *   activeSessions: Map<string, any>,
 *   moderation?: any,
 *   tablePlayers?: (tableId:string) => Array<{playerId:string, name:string}>, // aynı masadaki oyuncular (sunucu odasından)
 * }} deps
 */
function createAchievements({ manager, rpc, on, ClientError, activeSessions, moderation = null, tablePlayers = () => [] }) {
  const levelCache = new Map(); // playerId -> {level, frame, at}
  const LEVEL_TTL_MS = 60_000;
  const sessions = new Map(); // playerId -> son masa oturumu kimliği (join_table'da güncellenir)
  let sessionSeq = 0;

  async function call(name, args) {
    let res;
    try {
      res = await rpc(name, args);
    } catch (err) {
      console.error(`[achievements] ${name} çağrısı başarısız:`, err.message);
      throw new ClientError('ACHIEVEMENTS_UNAVAILABLE', 'Başarımlar şu an kullanılamıyor, lütfen sonra tekrar deneyin.');
    }
    if (!res || res.error) {
      console.error(`[achievements] ${name} hatası:`, res?.error?.message);
      throw new ClientError('ACHIEVEMENTS_UNAVAILABLE', 'Başarımlar şu an kullanılamıyor, lütfen sonra tekrar deneyin.');
    }
    return res.data;
  }

  const socketOf = (playerId) => {
    const s = activeSessions.get(playerId);
    return s && s.connected && !s.data.replaced ? s : null;
  };

  /** Oyuncunun masa oturumunu işaretler (her join_table yeni oturumdur). */
  function onJoin(socket) {
    const pid = socket.data.playerId;
    if (!pid) return;
    sessionSeq += 1;
    sessions.set(pid, `${socket.id}:${socket.data.tableId ?? 'x'}:${sessionSeq}`);
    if (sessions.size > SESSION_MAP_MAX) sessions.delete(sessions.keys().next().value);
  }

  /** Veritabanı sonucunu (açılan başarım / seviye) oyuncunun soketine bildirir. */
  async function notify(result) {
    if (!result || typeof result !== 'object') return;
    if (Number(result.level) > Number(result.level_before)) levelCache.delete(result.player_id); // masadakilere eski seviye gösterilmesin
    const s = socketOf(result.player_id);
    if (!s) return;
    const unlocked = Array.isArray(result.unlocked) ? result.unlocked : [];
    const leveled = Number(result.level) > Number(result.level_before);
    if (!unlocked.length && !leveled) return;
    s.emit('ach_notify', { unlocked, xp_gain: Number(result.xp_gain) || 0, level: Number(result.level) || 1, level_before: Number(result.level_before) || 1 });
    try {
      s.emit('achievements', await call('ach_get', { p_player_id: result.player_id }));
    } catch { /* bildirim yine de gitti */ }
  }

  // Tur ödemeleri veritabanına yazıldıktan sonra sayaçlar işlenir. Hata oyunu etkilemez.
  manager.on('payoutBatch', (batch) => {
    const rows = summarizeForAchievements(batch, (pid) => sessions.get(pid) ?? null);
    if (!rows.length || typeof batch?.batchId !== 'string') return;
    call('ach_record_round', { p_batch: batch.batchId, p_rows: rows })
      .then((results) => { for (const r of Array.isArray(results) ? results : []) void notify(r); })
      .catch(() => {});
  });

  /** Arkadaş sayısını mevcut arkadaşlık verisinden eşitler (yalnızca artar; "5 arkadaş edin"). */
  async function syncFriends(playerId, count) {
    if (!Number.isInteger(count) || count < 0) return;
    try { await notify(await call('ach_set_friends', { p_player_id: playerId, p_count: count })); } catch { /* sessiz */ }
  }

  const cleanCode = (v) => {
    if (typeof v !== 'string' || !CODE_RE.test(v)) throw new ClientError('INVALID_CODE', 'Arkadaş kodu geçersiz.');
    return v.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  };

  /** Bağlanan hesap için: günlük giriş + arkadaş sayısı. (social.js `ready` sonrasında çağrılır.) */
  async function onConnect(socket) {
    const user = socket.data.user;
    if (!user) return;
    try { await notify(await call('ach_record_login', { p_player_id: user.id })); } catch { /* sessiz */ }
    if (!user.isGuest) {
      try {
        const f = await call('get_friends', { p_player_id: user.id });
        if (f && f.status === 'ok' && Array.isArray(f.friends)) await syncFriends(user.id, f.friends.length);
      } catch { /* sessiz */ }
    }
  }

  function registerSocket(socket, { ready = Promise.resolve() } = {}) {
    const user = socket.data.user;
    if (!user) return;
    ready.then(() => onConnect(socket)).catch(() => {});
    const h = (event, fn) => on(socket, event, async (ctx) => { await ready; await fn(ctx); }, { requireTable: false });
    const pid = () => socket.data.user.id;
    const tooFast = () => {
      const now = Date.now();
      if (now - (socket.data.lastAchAt ?? 0) < MIN_INTERVAL_MS) throw new ClientError('RATE_LIMITED', 'Çok hızlı işlem yapıyorsunuz, lütfen yavaşlayın.');
      socket.data.lastAchAt = now;
    };

    h('get_achievements', async () => {
      tooFast();
      socket.emit('achievements', await call('ach_get', { p_player_id: pid() }));
    });

    // Yalnızca KENDİ tercihleri: kimlik her zaman doğrulanmış tokendan gelir, payload'dan hiçbir kimlik alınmaz.
    h('set_profile', async ({ payload }) => {
      tooFast();
      const patch = {};
      for (const k of Object.keys(payload)) {
        if (!PATCH_KEYS.includes(k)) throw new ClientError('INVALID_PAYLOAD', 'Geçersiz profil alanı.');
      }
      for (const k of ['title', 'frame']) {
        if (k in payload) {
          const v = payload[k];
          if (v !== null && (typeof v !== 'string' || !/^[a-z]_[a-z0-9_]{1,30}$/.test(v))) throw new ClientError('INVALID_PAYLOAD', 'Geçersiz seçim.');
          patch[k] = v;
        }
      }
      if ('featured' in payload) {
        const v = payload.featured;
        if (!Array.isArray(v) || v.length > 3 || v.some((x) => typeof x !== 'string' || !/^[a-z0-9_]{1,40}$/.test(x))) throw new ClientError('INVALID_PAYLOAD', 'En fazla 3 rozet seçebilirsin.');
        patch.featured = v;
      }
      if ('visibility' in payload) {
        if (!VISIBILITY.includes(payload.visibility)) throw new ClientError('INVALID_PAYLOAD', 'Geçersiz gizlilik seçimi.');
        patch.visibility = payload.visibility;
      }
      if ('allow_invites' in payload) {
        if (typeof payload.allow_invites !== 'boolean') throw new ClientError('INVALID_PAYLOAD', 'Geçersiz seçim.');
        patch.allow_invites = payload.allow_invites;
      }
      if (!Object.keys(patch).length) throw new ClientError('INVALID_PAYLOAD', 'Değiştirilecek bir şey yok.');
      const out = await call('px_set_profile', { p_player_id: pid(), p_patch: patch });
      socket.emit('profile_saved', { status: out?.status ?? 'invalid' });
      socket.emit('achievements', await call('ach_get', { p_player_id: pid() }));
    });

    // Masadaki oyuncuların seviye ve çerçevesi (koltuk rozetleri için). Yalnızca kendi masan; çok sık istenirse sessizce yok sayılır.
    h('get_table_levels', async () => {
      const tableId = socket.data.tableId;
      if (!tableId) throw new ClientError('NOT_IN_TABLE', 'Önce bir masaya katılmalısınız.');
      const now = Date.now();
      if (now - (socket.data.lastLevelsAt ?? 0) < 250) return;
      socket.data.lastLevelsAt = now;
      const ids = [...new Set(tablePlayers(tableId).map((p) => p.playerId))].slice(0, 20);
      const need = ids.filter((id) => { const c = levelCache.get(id); return !c || now - c.at > LEVEL_TTL_MS; });
      if (need.length) {
        const rows = await call('ach_levels', { p_ids: need });
        for (const r of Array.isArray(rows) ? rows : []) levelCache.set(String(r.player_id), { level: Number(r.level) || 1, frame: r.frame ?? null, at: now });
        if (levelCache.size > 5000) levelCache.delete(levelCache.keys().next().value);
      }
      const levels = {};
      for (const id of ids) { const c = levelCache.get(id); if (c) levels[id] = { level: c.level, frame: c.frame }; }
      socket.emit('table_levels', { tableId, levels });
    });

    // Masadaki bir oyuncunun profili: yalnızca AYNI MASADAKİLER (sunucu odasından doğrulanır), engel yoksa, sahibinin ayarına göre.
    h('get_table_profile', async ({ payload }) => {
      tooFast();
      const tableId = socket.data.tableId;
      if (!tableId) throw new ClientError('NOT_IN_TABLE', 'Önce bir masaya katılmalısınız.');
      const targetId = payload.playerId;
      if (typeof targetId !== 'string' || targetId.length > 64) throw new ClientError('INVALID_PAYLOAD', 'Geçersiz oyuncu.');
      const mine = pid();
      const there = tablePlayers(tableId).find((p) => p.playerId === targetId);
      if (!there) throw new ClientError('PROFILE_UNAVAILABLE', 'Bu oyuncu artık masada değil.');
      if (targetId !== mine && moderation) {
        await Promise.all([moderation.warm(mine), moderation.warm(targetId)]);
        if (moderation.isBlocked(mine, targetId) || moderation.isBlocked(targetId, mine)) throw new ClientError('PROFILE_UNAVAILABLE', 'Bu profil görüntülenemiyor.');
      }
      let full = true; let reason = null;
      if (targetId !== mine) {
        const metaArr = await call('px_get_meta', { p_ids: [targetId] });
        const visibility = (Array.isArray(metaArr) && metaArr[0]?.visibility) || 'everyone';
        if (visibility === 'private') { full = false; reason = 'private'; }
        else if (visibility === 'friends') {
          const list = await call('get_friends', { p_player_id: mine });
          const isFriend = !!(list && list.status === 'ok' && list.friends.some((f) => String(f.player_id) === targetId));
          if (!isFriend) { full = false; reason = 'friends'; }
        }
      }
      const data = await call('ach_public', { p_player_id: targetId, p_full: full });
      socket.emit('player_profile', { ...data, name: there.name, private: !full, reason, self: targetId === mine });
    });

    // Başka oyuncunun profili: yalnızca ARKADAŞLAR, engel yoksa, sahibinin gizlilik ayarına göre.
    h('get_player_profile', async ({ payload }) => {
      tooFast();
      const code = cleanCode(payload.code);
      const mine = pid();
      const list = await call('get_friends', { p_player_id: mine });
      const friend = list && list.status === 'ok' ? list.friends.find((f) => String(f.code).toUpperCase() === code) : null;
      if (!friend) throw new ClientError('NOT_FRIENDS', 'Bu profili yalnızca arkadaşların görebilirsin.');
      const target = String(friend.player_id);
      if (moderation) {
        await Promise.all([moderation.warm(mine), moderation.warm(target)]);
        if (moderation.isBlocked(mine, target) || moderation.isBlocked(target, mine)) throw new ClientError('PROFILE_UNAVAILABLE', 'Bu profil görüntülenemiyor.');
      }
      const metaArr = await call('px_get_meta', { p_ids: [target] });
      const visibility = (Array.isArray(metaArr) && metaArr[0]?.visibility) || 'everyone';
      const data = await call('ach_public', { p_player_id: target, p_full: visibility !== 'private' });
      socket.emit('player_profile', { ...data, code, name: friend.name, private: visibility === 'private', reason: visibility === 'private' ? 'private' : null });
    });
  }

  return { registerSocket, onJoin, syncFriends, notify, _levelCache: levelCache };
}

module.exports = { createAchievements, summarizeForAchievements };
