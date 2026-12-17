'use strict';

/**
 * @file invites.js
 * Arkadaşı masaya davet etme (gerçek zamanlı, Socket.IO). Davetler kısa ömürlüdür ve yalnızca bellekte tutulur
 * (sunucu yeniden başlarsa bekleyen davetler düşer; bu bilinçli bir tercihtir, kalıcı kayıt gerekmez).
 *
 * Bu modül yeni bir masa katılım sistemi KURMAZ: kabul edildiğinde sunucu koşulları yeniden doğrular ve istemciye
 * `invite_result {status:'accepted', tableId}` yollar; istemci mevcut `join_table` akışıyla masaya girer
 * (oradaki doğrulama, tek-oturum ve "iki masada birden olma" kuralları aynen geçerlidir).
 *
 * Olaylar (istemci -> sunucu): invite_send {code, tableId}, invite_respond {inviteId, accept}, get_invites
 * Olaylar (sunucu -> istemci):
 *   invite_received {id, from, tableId, free, seats, expiresAt}   davet edilene
 *   invite_result   {action, status, ...}                          işlemi yapana (send/accept/decline sonucu)
 *   invite_update   {id, status}                                   davet edene (accepted/declined/expired) ve davet edilene (cancelled/expired)
 *   invites         {incoming: [...]}                              bekleyen davetler
 */

const CODE_RE = /^[A-Za-z0-9-\s]{1,20}$/;
const ID_RE = /^[a-f0-9]{16}$/;

const LIMITS = Object.freeze({
  ttlMs: 90_000,           // davet ömrü
  pairCooldownMs: 20_000,  // aynı kişiye art arda davet
  perMinute: 8,            // bir göndericinin dakikadaki toplam daveti
  pendingPerTarget: 5,     // bir kişiye aynı anda bekleyebilecek davet
});

function createInvites({ rpc, ClientError, on, activeSessions, moderation = null, tableInfo, now = Date.now, ttlMs = LIMITS.ttlMs, randomId }) {
  const rid = randomId ?? (() => require('node:crypto').randomBytes(8).toString('hex'));
  /** id -> {id, fromId, fromName, toId, tableId, atTable, expiresAt, timer} */
  const invites = new Map();
  const lastPair = new Map();   // "from>to" -> son gönderim zamanı
  const sendLog = new Map();    // fromId -> [zaman damgaları]

  async function call(name, args) {
    let res;
    try { res = await rpc(name, args); } catch (err) {
      console.error(`[invites] ${name} çağrısı başarısız:`, err.message);
      throw new ClientError('INVITES_UNAVAILABLE', 'Davet sistemi şu an kullanılamıyor.');
    }
    if (!res || res.error) {
      console.error(`[invites] ${name} hatası:`, res?.error?.message);
      throw new ClientError('INVITES_UNAVAILABLE', 'Davet sistemi şu an kullanılamıyor.');
    }
    return res.data;
  }

  const socketOf = (pid) => {
    const s = activeSessions.get(pid);
    return s && s.connected && !s.data.replaced ? s : null;
  };

  const cleanCode = (v) => {
    if (typeof v !== 'string' || !CODE_RE.test(v)) throw new ClientError('INVALID_CODE', 'Arkadaş kodu geçersiz.');
    return v.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  };

  function drop(inv) {
    clearTimeout(inv.timer);
    invites.delete(inv.id);
  }

  function expire(inv) {
    if (!invites.has(inv.id)) return;
    drop(inv);
    socketOf(inv.fromId)?.emit('invite_update', { id: inv.id, status: 'expired' });
    socketOf(inv.toId)?.emit('invite_update', { id: inv.id, status: 'expired' });
  }

  const view = (inv) => {
    const info = tableInfo(inv.tableId);
    return { id: inv.id, from: inv.fromName, tableId: inv.tableId, free: info.free, seats: info.seats, expiresAt: inv.expiresAt, ttlMs: Math.max(0, inv.expiresAt - now()) };
  };

  const pendingFor = (toId) => [...invites.values()].filter((i) => i.toId === toId && i.expiresAt > now());

  /** Davet eden masadan ayrıldı / çevrimdışı oldu: o masa için gönderdiği bekleyen davetler iptal edilir. */
  function cancelFrom(fromId, onlyAtTable = false) {
    for (const inv of [...invites.values()]) {
      if (inv.fromId !== fromId || (onlyAtTable && !inv.atTable)) continue;
      drop(inv);
      socketOf(inv.toId)?.emit('invite_update', { id: inv.id, status: 'cancelled' });
    }
  }

  async function blockedEither(a, b) {
    if (!moderation) return false;
    await Promise.all([moderation.warm(a), moderation.warm(b)]);
    return moderation.isBlocked(a, b) || moderation.isBlocked(b, a);
  }

  async function send(socket, payload) {
    const from = socket.data.user;
    if (!from || from.isGuest) throw new ClientError('GUEST', 'Misafir hesaplar davet gönderemez.');
    const code = cleanCode(payload.code);
    if (typeof payload.tableId !== 'string') throw new ClientError('INVALID_TABLE_ID', 'Geçersiz masa kimliği.');
    const tableId = payload.tableId; // geçerlilik tableInfo içinde (izinli masa listesi) doğrulanır
    const t = now();

    // Hız sınırı: dakikada en çok `perMinute` davet.
    const log = (sendLog.get(from.id) ?? []).filter((x) => t - x < 60_000);
    if (log.length >= LIMITS.perMinute) throw new ClientError('RATE_LIMITED', 'Çok fazla davet gönderdin, biraz bekle.');

    const list = await call('get_friends', { p_player_id: from.id });
    const friend = list && list.status === 'ok' ? list.friends.find((f) => String(f.code).toUpperCase() === code) : null;
    if (!friend) throw new ClientError('NOT_FRIENDS', 'Bu kişiyle arkadaş değilsiniz.');
    const toId = String(friend.player_id);

    const pairKey = `${from.id}>${toId}`;
    if (t - (lastPair.get(pairKey) ?? 0) < LIMITS.pairCooldownMs) {
      throw new ClientError('RATE_LIMITED', 'Aynı arkadaşa kısa sürede tekrar davet gönderemezsin.');
    }

    if (await blockedEither(from.id, toId)) throw new ClientError('INVITE_UNAVAILABLE', 'Bu oyuncuya davet gönderilemiyor.');

    // Çevrimiçi durumu gizlilik ayarına saygılıdır: gizli/engelli arkadaş "çevrimdışı" görünür (bilgi sızmaz).
    const target = socketOf(toId);
    if (moderation) await moderation.warmPrivacy([toId]);
    const raw = target ? { online: true, tableId: target.data.tableId ?? null } : { online: false, tableId: null };
    const seen = moderation ? moderation.presenceFor(from.id, toId, raw) : raw;
    if (!seen || !seen.online) throw new ClientError('PLAYER_OFFLINE', 'Arkadaşın şu an çevrimdışı.');

    const metaArr = await call('px_get_meta', { p_ids: [toId] });
    if (Array.isArray(metaArr) && metaArr[0] && metaArr[0].allow_invites === false) {
      throw new ClientError('INVITES_OFF', 'Bu oyuncu şu an davet almıyor.');
    }

    const info = tableInfo(tableId); // geçersiz/izinsiz masa için ClientError fırlatır
    if (info.free < 1) throw new ClientError('TABLE_FULL', 'Bu masada boş koltuk yok.');
    if (target.data.tableId === tableId) throw new ClientError('ALREADY_AT_TABLE', 'Arkadaşın zaten bu masada.');
    if (pendingFor(toId).length >= LIMITS.pendingPerTarget) throw new ClientError('RATE_LIMITED', 'Bu oyuncunun çok sayıda bekleyen daveti var.');

    const inv = {
      id: rid(), fromId: from.id, fromName: socket.data.name, toId, tableId,
      atTable: socket.data.tableId === tableId, expiresAt: t + ttlMs, timer: null,
    };
    inv.timer = setTimeout(() => expire(inv), ttlMs);
    inv.timer.unref?.();
    invites.set(inv.id, inv);
    lastPair.set(pairKey, t);
    log.push(t); sendLog.set(from.id, log);
    if (lastPair.size > 5000) lastPair.delete(lastPair.keys().next().value);
    if (sendLog.size > 5000) sendLog.delete(sendLog.keys().next().value);

    target.emit('invite_received', view(inv));
    socket.emit('invite_result', { action: 'send', status: 'sent', id: inv.id, name: friend.name, tableId, expiresAt: inv.expiresAt });
  }

  async function respond(socket, payload) {
    const me = socket.data.user;
    if (!me) throw new ClientError('UNAUTHORIZED', 'Kimlik doğrulaması gerekli.');
    const id = payload.inviteId;
    if (typeof id !== 'string' || !ID_RE.test(id)) throw new ClientError('INVITE_NOT_FOUND', 'Davet bulunamadı.');
    const inv = invites.get(id);
    // Başkasının davetine yanıt veremez (IDOR): varlık bilgisi de sızdırılmaz.
    if (!inv || inv.toId !== me.id) throw new ClientError('INVITE_NOT_FOUND', 'Davet bulunamadı ya da süresi doldu.');
    if (inv.expiresAt <= now()) { expire(inv); throw new ClientError('INVITE_EXPIRED', 'Davetin süresi doldu.'); }

    const sender = socketOf(inv.fromId);

    if (payload.accept !== true) {
      drop(inv);
      sender?.emit('invite_update', { id, status: 'declined' });
      socket.emit('invite_result', { action: 'decline', status: 'declined', id });
      return;
    }

    // Kabulde her şey yeniden doğrulanır.
    const fail = (code, msg, dropIt = true) => {
      if (dropIt) { drop(inv); sender?.emit('invite_update', { id, status: 'failed' }); }
      throw new ClientError(code, msg);
    };
    if (!sender) fail('INVITER_LEFT', 'Daveti gönderen oyuncu artık çevrimiçi değil.');
    if (inv.atTable && sender.data.tableId !== inv.tableId) fail('INVITER_LEFT', 'Daveti gönderen oyuncu masadan ayrılmış.');
    if (await blockedEither(inv.fromId, me.id)) fail('INVITE_UNAVAILABLE', 'Bu davet artık geçerli değil.');
    const info = tableInfo(inv.tableId);
    if (socket.data.tableId === inv.tableId) fail('ALREADY_AT_TABLE', 'Zaten bu masadasın.');
    if (socket.data.tableId) fail('LEAVE_TABLE_FIRST', 'Daveti kabul etmek için önce bulunduğun masadan ayrılmalısın.', false);
    if (info.free < 1) fail('TABLE_FULL', 'Bu masada boş koltuk kalmadı.');

    drop(inv);
    sender.emit('invite_update', { id, status: 'accepted', name: socket.data.name });
    socket.emit('invite_result', { action: 'accept', status: 'accepted', id, tableId: inv.tableId });
  }

  function registerSocket(socket) {
    if (!socket.data.user) return;
    const h = (event, fn) => on(socket, event, async (ctx) => { await fn(ctx); }, { requireTable: false });
    h('invite_send', async ({ payload }) => { await send(socket, payload); });
    h('invite_respond', async ({ payload }) => { await respond(socket, payload); });
    h('get_invites', async () => {
      const mine = socket.data.user.id;
      socket.emit('invites', { incoming: pendingFor(mine).map(view) });
    });
  }

  return { registerSocket, cancelFrom, _invites: invites, LIMITS };
}

module.exports = { createInvites, LIMITS };
