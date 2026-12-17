'use strict';
// Çalıştırma: node --test features.test.js
// Bağımlılık gerektirmez: sahte rpc ve sahte soketlerle başarım, profil ve davet kurallarını doğrular.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createAchievements, summarizeForAchievements } = require('./achievements');
const { createInvites } = require('./invites');

class ClientError extends Error {
  constructor(code, message) { super(message); this.name = 'ClientError'; this.code = code; }
}
const rejectsCode = (p, code) => assert.rejects(p, (e) => e instanceof ClientError && e.code === code, `beklenen hata kodu: ${code}`);
const tick = () => new Promise((r) => setImmediate(r));

/** Sahte soket: sunucunun `on` sarmalayıcısıyla aynı sözleşme (handler({playerId, payload})). */
function makeSocket(id, name, { guest = false, tableId = null } = {}) {
  const handlers = new Map();
  const sent = [];
  return {
    id: `sock-${id}`, connected: true,
    data: { playerId: id, name, user: { id, name, isGuest: guest }, tableId },
    handlers, sent,
    emit(event, payload) { sent.push({ event, payload }); },
    last(event) { return [...sent].reverse().find((m) => m.event === event)?.payload; },
    all(event) { return sent.filter((m) => m.event === event).map((m) => m.payload); },
    async fire(event, payload) {
      const h = handlers.get(event);
      if (!h) throw new Error(`olay kayıtlı değil: ${event}`);
      return h({ playerId: id, payload: payload ?? {} });
    },
  };
}
const fakeOn = (socket, event, handler) => { socket.handlers.set(event, handler); };

/* ------------------------------------------------------------------ */
/* 1) Tur raporu -> başarım sayaçları                                   */
/* ------------------------------------------------------------------ */

test('tur raporu özeti: B/W/P/L dizisi, en iyi kazanç, oturum', () => {
  const batch = {
    batchId: 'b-1',
    reports: [
      { results: [{ playerId: 'a', hands: [{ result: 'BLACKJACK', net: 150 }, { result: 'LOSE', net: -100 }] }, { playerId: 'b', hands: [{ result: 'PUSH', net: 0 }] }] },
      { results: [{ playerId: 'a', hands: [{ result: 'WIN', net: 400 }, { result: 'BUST', net: -50 }] }, { playerId: 'c', hands: [] }, { playerId: 5, hands: [{ net: 1 }] }, null] },
    ],
  };
  const rows = summarizeForAchievements(batch, (p) => `sess-${p}`);
  const a = rows.find((r) => r.player_id === 'a');
  assert.equal(a.seq, 'BLWL');
  assert.equal(a.best, 400);
  assert.equal(a.session, 'sess-a');
  assert.equal(rows.find((r) => r.player_id === 'b').seq, 'P');
  assert.equal(rows.some((r) => r.player_id === 'c'), false, 'eli olmayan oyuncu satır üretmez');
  assert.equal(rows.length, 2);
});

test('çok uzun dizi 200 elik parçalara bölünür, sıra ve en iyi kazanç korunur', () => {
  const hands = Array.from({ length: 450 }, (_, i) => ({ result: i === 3 ? 'WIN' : 'LOSE', net: i === 3 ? 900 : -10 }));
  const rows = summarizeForAchievements({ reports: [{ results: [{ playerId: 'x', hands }] }] });
  assert.deepEqual(rows.map((r) => r.seq.length), [200, 200, 50]);
  assert.deepEqual(rows.map((r) => r.best), [900, 0, 0]);
});

function makeAch({ rpcImpl } = {}) {
  const manager = new EventEmitter();
  const activeSessions = new Map();
  const calls = [];
  const rpc = async (name, args) => {
    calls.push({ name, args });
    const out = rpcImpl ? await rpcImpl(name, args) : undefined;
    return out === undefined ? { data: null, error: null } : out;
  };
  const moderationState = { blocked: new Set() };
  const moderation = {
    warm: async () => {},
    isBlocked: (a, b) => moderationState.blocked.has(`${a}>${b}`),
  };
  const room = { players: [] };
  const ach = createAchievements({ manager, rpc, on: fakeOn, ClientError, activeSessions, moderation, tablePlayers: () => room.players });
  return { ach, manager, activeSessions, calls, moderationState, room };
}

test('ödeme paketi veritabanına yazılınca sayaçlar işlenir; açılan başarım oyuncuya bildirilir', async () => {
  const unlockedResult = { player_id: 'p1', unlocked: [{ id: 'first_step', name: 'İlk Adım', icon: '🎴', xp: 25 }], xp_gain: 35, xp: 35, level_before: 1, level: 1 };
  const { ach, manager, activeSessions, calls } = makeAch({
    rpcImpl: (name) => (name === 'ach_record_round' ? { data: [unlockedResult], error: null } : name === 'ach_get' ? { data: { status: 'ok', level: 1 }, error: null } : undefined),
  });
  const s = makeSocket('p1', 'Ali', { tableId: 'table-1' });
  activeSessions.set('p1', s);
  ach.onJoin(s);
  manager.emit('payoutBatch', { batchId: 'batch-9', reports: [{ results: [{ playerId: 'p1', hands: [{ result: 'WIN', net: 20 }] }] }] });
  await tick(); await tick(); await tick();
  const rec = calls.find((c) => c.name === 'ach_record_round');
  assert.equal(rec.args.p_batch, 'batch-9');
  assert.equal(rec.args.p_rows[0].seq, 'W');
  assert.match(rec.args.p_rows[0].session, /^sock-p1:table-1:/);
  const n = s.last('ach_notify');
  assert.equal(n.unlocked[0].id, 'first_step');
  assert.equal(n.xp_gain, 35);
  assert.ok(s.last('achievements'), 'güncel liste de yollanır');
});

test('açılan başarım/seviye yoksa bildirim gitmez', async () => {
  const { ach, activeSessions } = makeAch();
  const s = makeSocket('p1', 'Ali'); activeSessions.set('p1', s);
  await ach.notify({ player_id: 'p1', unlocked: [], xp_gain: 10, level_before: 1, level: 1 });
  assert.equal(s.all('ach_notify').length, 0);
  await ach.notify({ player_id: 'p1', unlocked: [], xp_gain: 60, level_before: 1, level: 2 });
  assert.equal(s.last('ach_notify').level, 2);
});

test('çevrimdışı oyuncuya bildirim denenmez; hata oyunu çökertmez', async () => {
  const { ach, manager } = makeAch({ rpcImpl: () => { throw new Error('db yok'); } });
  manager.emit('payoutBatch', { batchId: 'x', reports: [{ results: [{ playerId: 'ghost', hands: [{ result: 'LOSE', net: -10 }] }] }] });
  await tick(); await tick();
  await ach.notify({ player_id: 'ghost', unlocked: [{ id: 'a' }], level: 1, level_before: 1 });
});

test('istemci ilerleme/XP/başarım yollayamaz: set_profile yalnızca izinli alanları kabul eder', async () => {
  const { ach, calls } = makeAch({ rpcImpl: (n) => (n === 'px_set_profile' ? { data: { status: 'ok' }, error: null } : n === 'ach_get' ? { data: { status: 'ok' }, error: null } : undefined) });
  const s = makeSocket('p1', 'Ali');
  ach.registerSocket(s);
  const bad = [
    { xp: 99999 }, { level: 50 }, { achievements: ['big_win'] }, { unlock: 'streak5' }, { playerId: 'victim' }, { player_id: 'victim' },
    { title: 123 }, { frame: '../x' }, { featured: 'first_step' }, { featured: ['a', 'b', 'c', 'd'] }, { featured: [{}] },
    { visibility: 'public' }, { visibility: true }, { allow_invites: 'yes' }, {},
  ];
  for (const p of bad) {
    s.data.lastAchAt = 0;
    await rejectsCode(s.fire('set_profile', p), 'INVALID_PAYLOAD');
  }
  assert.equal(calls.filter((c) => c.name === 'px_set_profile').length, 0, 'geçersiz istekler veritabanına ulaşmaz');

  s.data.lastAchAt = 0;
  await s.fire('set_profile', { title: 't_master', frame: null, featured: ['first_step'], visibility: 'private', allow_invites: false });
  for (const v of ['everyone', 'friends']) { s.data.lastAchAt = 0; await s.fire('set_profile', { visibility: v }); }
  const c = calls.find((x) => x.name === 'px_set_profile');
  assert.equal(c.args.p_player_id, 'p1', 'kimlik doğrulanmış tokendan gelir');
  assert.deepEqual(c.args.p_patch, { title: 't_master', frame: null, featured: ['first_step'], visibility: 'private', allow_invites: false });
  assert.equal(s.last('profile_saved').status, 'ok');
});

test('profil olayları art arda hızlı gönderilirse sınırlanır', async () => {
  const { ach } = makeAch({ rpcImpl: () => ({ data: { status: 'ok' }, error: null }) });
  const s = makeSocket('p1', 'Ali'); ach.registerSocket(s);
  await s.fire('get_achievements');
  await rejectsCode(s.fire('get_achievements'), 'RATE_LIMITED');
});

test('başkasının profili: yalnızca arkadaş, engel yok, gizlilik ayarına uygun', async () => {
  const friends = { status: 'ok', friends: [{ player_id: 'p2', code: 'ABCD1234', name: 'Veli', unread: 0 }] };
  let visibility = 'friends';
  const { ach, calls, moderationState } = makeAch({
    rpcImpl: (name, args) => {
      if (name === 'get_friends') return { data: friends, error: null };
      if (name === 'px_get_meta') return { data: [{ player_id: 'p2', visibility }], error: null };
      if (name === 'ach_public') return { data: { status: 'ok', full: args.p_full, level: 3 }, error: null };
      return undefined;
    },
  });
  const s = makeSocket('p1', 'Ali'); ach.registerSocket(s);
  const go = async (code) => { s.data.lastAchAt = 0; return s.fire('get_player_profile', { code }); };

  await go('ABCD-1234');
  assert.equal(s.last('player_profile').full, true);
  assert.equal(s.last('player_profile').name, 'Veli');
  assert.equal(calls.filter((c) => c.name === 'ach_public').at(-1).args.p_player_id, 'p2');

  visibility = 'private';
  await go('ABCD1234');
  assert.equal(s.last('player_profile').full, false, 'gizli profilde istatistik/rozet istenmez');
  assert.equal(s.last('player_profile').private, true);

  await rejectsCode(go('ZZZZ9999'), 'NOT_FRIENDS');
  await rejectsCode(go('drop table;'), 'INVALID_CODE');

  moderationState.blocked.add('p2>p1');
  await rejectsCode(go('ABCD1234'), 'PROFILE_UNAVAILABLE');
  moderationState.blocked.clear(); moderationState.blocked.add('p1>p2');
  await rejectsCode(go('ABCD1234'), 'PROFILE_UNAVAILABLE');
});

test('veritabanı kurulu değilse başarım olayları nazik hata verir', async () => {
  const { ach } = makeAch({ rpcImpl: () => ({ data: null, error: { message: 'function ach_get does not exist' } }) });
  const s = makeSocket('p1', 'Ali'); ach.registerSocket(s);
  await rejectsCode(s.fire('get_achievements'), 'ACHIEVEMENTS_UNAVAILABLE');
});

test('bağlanınca günlük giriş ve arkadaş sayısı sunucu tarafında işlenir; misafirde arkadaş sayılmaz', async () => {
  const { ach, calls } = makeAch({
    rpcImpl: (name) => (name === 'get_friends' ? { data: { status: 'ok', friends: [1, 2, 3, 4, 5].map((i) => ({ player_id: `f${i}`, code: `C${i}` })) }, error: null } : undefined),
  });
  const s = makeSocket('p1', 'Ali'); ach.registerSocket(s);
  await tick(); await tick(); await tick(); await tick();
  assert.ok(calls.some((c) => c.name === 'ach_record_login' && c.args.p_player_id === 'p1'));
  assert.equal(calls.find((c) => c.name === 'ach_set_friends').args.p_count, 5);

  calls.length = 0;
  const g = makeSocket('g1', 'Misafir', { guest: true }); ach.registerSocket(g);
  await tick(); await tick(); await tick();
  assert.ok(calls.some((c) => c.name === 'ach_record_login'));
  assert.equal(calls.some((c) => c.name === 'get_friends'), false);
});

test('masa seviyeleri: yalnızca kendi masan, önbellekli, çok sık istek sessizce yok sayılır', async () => {
  const { ach, calls, room } = makeAch({ rpcImpl: (n, a) => (n === 'ach_levels' ? { data: a.p_ids.map((id) => ({ player_id: id, level: id === 'p2' ? 9 : 2, frame: id === 'p2' ? 'f_gold' : null })), error: null } : undefined) });
  const s = makeSocket('p1', 'Ali'); ach.registerSocket(s);
  await rejectsCode(s.fire('get_table_levels'), 'NOT_IN_TABLE');
  s.data.tableId = 'table-1';
  room.players = [{ playerId: 'p1', name: 'Ali' }, { playerId: 'p2', name: 'Veli' }];
  await s.fire('get_table_levels');
  assert.deepEqual(s.last('table_levels'), { tableId: 'table-1', levels: { p1: { level: 2, frame: null }, p2: { level: 9, frame: 'f_gold' } } });
  s.data.lastLevelsAt = 0;
  await s.fire('get_table_levels');
  assert.equal(calls.filter((c) => c.name === 'ach_levels').length, 1, 'ikinci istek önbellekten');
  const n = s.all('table_levels').length;
  await s.fire('get_table_levels'); // 250 ms içinde
  assert.equal(s.all('table_levels').length, n);
  // seviye atlayınca önbellek düşer
  assert.ok(ach._levelCache.has('p2'));
  await ach.notify({ player_id: 'p2', unlocked: [], level_before: 9, level: 10 });
  assert.equal(ach._levelCache.has('p2'), false);
});

test('masa profili: yalnızca aynı masadakiler, engel, gizlilik (herkes / arkadaşlar / kimse)', async () => {
  let visibility = 'everyone'; let friends = [];
  const { ach, calls, room, moderationState } = makeAch({
    rpcImpl: (name, args) => {
      if (name === 'px_get_meta') return { data: [{ player_id: args.p_ids[0], visibility }], error: null };
      if (name === 'get_friends') return { data: { status: 'ok', friends }, error: null };
      if (name === 'ach_public') return { data: { status: 'ok', full: args.p_full, level: 5 }, error: null };
      return undefined;
    },
  });
  const s = makeSocket('p1', 'Ali', { tableId: 'table-1' }); ach.registerSocket(s);
  room.players = [{ playerId: 'p1', name: 'Ali' }, { playerId: 'p2', name: 'Veli' }];
  const go = async (playerId) => { s.data.lastAchAt = 0; return s.fire('get_table_profile', { playerId }); };

  await go('p2');
  assert.deepEqual([s.last('player_profile').full, s.last('player_profile').name, s.last('player_profile').reason], [true, 'Veli', null]);
  visibility = 'friends';
  await go('p2');
  assert.deepEqual([s.last('player_profile').full, s.last('player_profile').reason], [false, 'friends']);
  friends = [{ player_id: 'p2', code: 'X' }];
  await go('p2');
  assert.equal(s.last('player_profile').full, true);
  visibility = 'private';
  await go('p2');
  assert.deepEqual([s.last('player_profile').full, s.last('player_profile').reason], [false, 'private']);
  const before = calls.length;
  await go('p1'); // kendi profilin: gizlilik ayarına bakılmaz
  assert.equal(s.last('player_profile').full, true);
  assert.equal(s.last('player_profile').self, true);
  assert.equal(calls.slice(before).some((c) => c.name === 'px_get_meta'), false);

  await rejectsCode(go('p9'), 'PROFILE_UNAVAILABLE');       // masada olmayan (başka masadaki) oyuncu
  await rejectsCode(go({ $ne: 1 }), 'INVALID_PAYLOAD');
  await rejectsCode(go('x'.repeat(100)), 'INVALID_PAYLOAD');
  moderationState.blocked.add('p2>p1');
  await rejectsCode(go('p2'), 'PROFILE_UNAVAILABLE');
  moderationState.blocked.clear(); moderationState.blocked.add('p1>p2');
  await rejectsCode(go('p2'), 'PROFILE_UNAVAILABLE');
  s.data.tableId = null;
  await rejectsCode(go('p2'), 'NOT_IN_TABLE');
});

/* ------------------------------------------------------------------ */
/* 2) Masaya davet                                                      */
/* ------------------------------------------------------------------ */

function makeInviteWorld({ ttlMs = 60_000 } = {}) {
  const activeSessions = new Map();
  const state = {
    clock: 1_000_000,
    free: { 'table-1': 3, 'table-2': 0 },
    friends: { p1: [{ player_id: 'p2', code: 'BBBB2222', name: 'Veli' }, { player_id: 'p3', code: 'CCCC3333', name: 'Ayşe' }, { player_id: 'p4', code: 'DDDD4444', name: 'Can' }], p2: [{ player_id: 'p1', code: 'AAAA1111', name: 'Ali' }] },
    meta: {}, hidden: new Set(), blocked: new Set(),
  };
  const rpc = async (name, args) => {
    if (name === 'get_friends') return { data: { status: 'ok', friends: state.friends[args.p_player_id] ?? [] }, error: null };
    if (name === 'px_get_meta') return { data: args.p_ids.map((id) => ({ player_id: id, allow_invites: state.meta[id]?.allow_invites ?? true })), error: null };
    return { data: null, error: null };
  };
  const moderation = {
    warm: async () => {}, warmPrivacy: async () => {},
    isBlocked: (a, b) => state.blocked.has(`${a}>${b}`),
    presenceFor: (viewer, friend, raw) => (state.hidden.has(friend) ? { online: false, tableId: null } : raw),
  };
  const tableInfo = (id) => {
    if (!(id in state.free)) throw new ClientError('TABLE_NOT_ALLOWED', 'Bu masa mevcut değil.');
    return { seats: 5, free: state.free[id] };
  };
  let n = 0;
  const inv = createInvites({ rpc, ClientError, on: fakeOn, activeSessions, moderation, tableInfo, now: () => state.clock, ttlMs, randomId: () => (++n).toString(16).padStart(16, '0') });
  const add = (id, name, opts) => { const s = makeSocket(id, name, opts); activeSessions.set(id, s); inv.registerSocket(s); return s; };
  return { inv, state, add, activeSessions };
}

test('davet: gönder -> bildirim, kabul -> masaya yönlendirme, gönderen bilgilendirilir', async () => {
  const w = makeInviteWorld();
  const a = w.add('p1', 'Ali', { tableId: 'table-1' });
  const b = w.add('p2', 'Veli');
  await a.fire('invite_send', { code: 'bbbb-2222', tableId: 'table-1' });
  assert.equal(a.last('invite_result').status, 'sent');
  const got = b.last('invite_received');
  assert.deepEqual({ from: got.from, tableId: got.tableId, free: got.free, seats: got.seats }, { from: 'Ali', tableId: 'table-1', free: 3, seats: 5 });
  await b.fire('invite_respond', { inviteId: got.id, accept: true });
  assert.deepEqual(b.last('invite_result'), { action: 'accept', status: 'accepted', id: got.id, tableId: 'table-1' });
  assert.equal(a.last('invite_update').status, 'accepted');
  await rejectsCode(b.fire('invite_respond', { inviteId: got.id, accept: true }), 'INVITE_NOT_FOUND'); // tek kullanımlık
});

test('davet gönderme kuralları: misafir, arkadaş değil, çevrimdışı, dolu masa, geçersiz masa, zaten masada', async () => {
  const w = makeInviteWorld();
  const a = w.add('p1', 'Ali');
  const g = w.add('g1', 'Misafir', { guest: true });
  await rejectsCode(g.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' }), 'GUEST');
  await rejectsCode(a.fire('invite_send', { code: 'ZZZZ0000', tableId: 'table-1' }), 'NOT_FRIENDS');
  await rejectsCode(a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' }), 'PLAYER_OFFLINE');
  const b = w.add('p2', 'Veli');
  await rejectsCode(a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-2' }), 'TABLE_FULL');
  await rejectsCode(a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-99' }), 'TABLE_NOT_ALLOWED');
  await rejectsCode(a.fire('invite_send', { code: 'BBBB2222', tableId: 5 }), 'INVALID_TABLE_ID');
  b.data.tableId = 'table-1';
  await rejectsCode(a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' }), 'ALREADY_AT_TABLE');
  assert.equal(b.all('invite_received').length, 0);
});

test('gizlilik ve engel: gizli durum "çevrimdışı" görünür, davet kapalıysa gönderilemez, engel iki yönde geçerli', async () => {
  const w = makeInviteWorld();
  const a = w.add('p1', 'Ali'); const b = w.add('p2', 'Veli');
  w.state.hidden.add('p2');
  await rejectsCode(a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' }), 'PLAYER_OFFLINE');
  w.state.hidden.clear();
  w.state.meta.p2 = { allow_invites: false };
  await rejectsCode(a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' }), 'INVITES_OFF');
  w.state.meta.p2 = { allow_invites: true };
  w.state.blocked.add('p2>p1');
  await rejectsCode(a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' }), 'INVITE_UNAVAILABLE');
  w.state.blocked.clear(); w.state.blocked.add('p1>p2');
  await rejectsCode(a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' }), 'INVITE_UNAVAILABLE');
  assert.equal(b.all('invite_received').length, 0);
});

test('spam: aynı kişiye art arda davet engellenir, dakikalık toplam sınır var', async () => {
  const w = makeInviteWorld();
  const a = w.add('p1', 'Ali'); w.add('p2', 'Veli');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  await rejectsCode(a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' }), 'RATE_LIMITED');
  w.state.clock += 21_000;
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' }); // bekleme bitti
  // Dakikada en çok 8 davet: 3 arkadaşa 7 sn arayla döngüyle (her kişiye 21 sn'de bir: bekleme süresi aşılır).
  const w2 = makeInviteWorld();
  const x = w2.add('p1', 'Ali'); w2.add('p2', 'Veli'); w2.add('p3', 'Ayşe'); w2.add('p4', 'Can');
  const codes = ['BBBB2222', 'CCCC3333', 'DDDD4444'];
  for (let i = 0; i < 8; i++) {
    await x.fire('invite_send', { code: codes[i % 3], tableId: 'table-1' });
    w2.state.clock += 7_000;
  }
  await rejectsCode(x.fire('invite_send', { code: codes[8 % 3], tableId: 'table-1' }), 'RATE_LIMITED');
  w2.state.clock += 10_000; // ilk gönderimler 60 sn penceresinden çıkar
  await x.fire('invite_send', { code: codes[8 % 3], tableId: 'table-1' });
});

test('kabul anında yeniden doğrulama: davet eden ayrıldı / masa doldu / engel geldi / başka masadayım', async () => {
  // davet eden masadan ayrıldı
  let w = makeInviteWorld();
  let a = w.add('p1', 'Ali', { tableId: 'table-1' }); let b = w.add('p2', 'Veli');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  a.data.tableId = null;
  await rejectsCode(b.fire('invite_respond', { inviteId: b.last('invite_received').id, accept: true }), 'INVITER_LEFT');

  // davet eden bağlantıyı kapattı
  w = makeInviteWorld(); a = w.add('p1', 'Ali', { tableId: 'table-1' }); b = w.add('p2', 'Veli');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  w.activeSessions.delete('p1');
  await rejectsCode(b.fire('invite_respond', { inviteId: b.last('invite_received').id, accept: true }), 'INVITER_LEFT');

  // masa bu arada doldu
  w = makeInviteWorld(); a = w.add('p1', 'Ali', { tableId: 'table-1' }); b = w.add('p2', 'Veli');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  w.state.free['table-1'] = 0;
  await rejectsCode(b.fire('invite_respond', { inviteId: b.last('invite_received').id, accept: true }), 'TABLE_FULL');

  // engel sonradan geldi
  w = makeInviteWorld(); a = w.add('p1', 'Ali', { tableId: 'table-1' }); b = w.add('p2', 'Veli');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  w.state.blocked.add('p2>p1');
  await rejectsCode(b.fire('invite_respond', { inviteId: b.last('invite_received').id, accept: true }), 'INVITE_UNAVAILABLE');

  // kabul eden başka masada: iki masada birden olamaz (davet düşmez, ayrılınca kabul edebilir)
  w = makeInviteWorld(); a = w.add('p1', 'Ali', { tableId: 'table-1' }); b = w.add('p2', 'Veli', { tableId: 'table-2' });
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  const id = b.last('invite_received').id;
  await rejectsCode(b.fire('invite_respond', { inviteId: id, accept: true }), 'LEAVE_TABLE_FIRST');
  b.data.tableId = null;
  await b.fire('invite_respond', { inviteId: id, accept: true });
  assert.equal(b.last('invite_result').status, 'accepted');
});

test('menüden gönderilen davet (gönderen masada değil) gönderen çevrimiçi olduğu sürece kabul edilebilir', async () => {
  const w = makeInviteWorld();
  const a = w.add('p1', 'Ali'); const b = w.add('p2', 'Veli');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  await b.fire('invite_respond', { inviteId: b.last('invite_received').id, accept: true });
  assert.equal(b.last('invite_result').tableId, 'table-1');
});

test('davet başkasına ait olamaz (IDOR), biçimi bozuk kimlikler ve gövdeler reddedilir', async () => {
  const w = makeInviteWorld();
  const a = w.add('p1', 'Ali'); const b = w.add('p2', 'Veli'); const c = w.add('p3', 'Ayşe');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  const id = b.last('invite_received').id;
  await rejectsCode(c.fire('invite_respond', { inviteId: id, accept: true }), 'INVITE_NOT_FOUND');
  await rejectsCode(a.fire('invite_respond', { inviteId: id, accept: false }), 'INVITE_NOT_FOUND'); // gönderen kendi davetine yanıt veremez
  await rejectsCode(b.fire('invite_respond', { inviteId: '../../etc', accept: true }), 'INVITE_NOT_FOUND');
  await rejectsCode(b.fire('invite_respond', { inviteId: { $ne: 1 }, accept: true }), 'INVITE_NOT_FOUND');
  assert.equal(b.last('invite_received').id, id, 'davet hâlâ geçerli');
});

test('reddetme: davet düşer, gönderen bilgilendirilir', async () => {
  const w = makeInviteWorld();
  const a = w.add('p1', 'Ali'); const b = w.add('p2', 'Veli');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  const id = b.last('invite_received').id;
  await b.fire('invite_respond', { inviteId: id, accept: false });
  assert.equal(a.last('invite_update').status, 'declined');
  await rejectsCode(b.fire('invite_respond', { inviteId: id, accept: true }), 'INVITE_NOT_FOUND');
});

test('davetler süre dolunca otomatik sona erer ve kabul edilemez', async () => {
  const w = makeInviteWorld({ ttlMs: 30 });
  const a = w.add('p1', 'Ali'); const b = w.add('p2', 'Veli');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  const id = b.last('invite_received').id;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(b.last('invite_update').status, 'expired');
  assert.equal(a.last('invite_update').status, 'expired');
  await rejectsCode(b.fire('invite_respond', { inviteId: id, accept: true }), 'INVITE_NOT_FOUND');
  await b.fire('get_invites');
  assert.deepEqual(b.last('invites').incoming, []);
});

test('süre dolmuş ama zamanlayıcı henüz çalışmamış davet kabul edilemez (sunucu saati esas)', async () => {
  const w = makeInviteWorld({ ttlMs: 10_000 });
  const a = w.add('p1', 'Ali'); const b = w.add('p2', 'Veli');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  w.state.clock += 10_001;
  await rejectsCode(b.fire('invite_respond', { inviteId: b.last('invite_received').id, accept: true }), 'INVITE_EXPIRED');
});

test('davet eden masadan ayrılınca/çıkınca bekleyen davetler iptal olur', async () => {
  const w = makeInviteWorld();
  const a = w.add('p1', 'Ali', { tableId: 'table-1' }); const b = w.add('p2', 'Veli'); w.add('p3', 'Ayşe');
  await a.fire('invite_send', { code: 'BBBB2222', tableId: 'table-1' });
  w.inv.cancelFrom('p1', true);
  assert.equal(b.last('invite_update').status, 'cancelled');
  await b.fire('get_invites');
  assert.deepEqual(b.last('invites').incoming, []);
});
