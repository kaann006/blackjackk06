'use strict';
// Çalıştırma: node --test dealers.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { ROSTER, DealerError, createDealerManager, isSafePhase, seatedPlayerIds } = require('./dealers');

const TABLES = ['table-1', 'table-2', 'table-3', 'table-4', 'table-5'];

/** Enjekte edilebilir saat/zamanlayıcı/RNG. */
function setup(opts = {}) {
  let t = 1_000_000;
  const timers = [];
  const events = [];
  let seed = opts.seed ?? 42;
  const rng = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  const m = createDealerManager({
    rng, now: () => t,
    setTimer: (fn, ms) => { const h = { fn, at: t + ms, off: false }; timers.push(h); return h; },
    clearTimer: (h) => { if (h) h.off = true; },
    emit: (e, tableId, p) => events.push([e, tableId, p]),
  });
  const advance = (ms) => { t += ms; timers.filter((h) => !h.off && h.at <= t).forEach((h) => { h.off = true; h.fn(); }); };
  return { m, events, advance, last: (name) => [...events].reverse().find((e) => e[0] === name)?.[2] };
}
const throwsCode = (fn, code) => assert.throws(fn, (e) => e instanceof DealerError && e.code === code);

test('roster yedi karakter: Cenk, Kaan, Enes, Gazanfer, Selma, Gürcan, Necla', () => {
  assert.deepEqual(ROSTER.map((d) => d.name).sort(), ['Cenk', 'Enes', 'Gazanfer', 'Gürcan', 'Kaan', 'Necla', 'Selma']);
});

test('açılışta beş masaya beş farklı krupiye atanır, biri yedek kalır', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const { m } = setup({ seed });
    const { reserve } = m.assignStartup(TABLES);
    const ids = TABLES.map((t) => m.getDealer(t).id);
    assert.equal(new Set(ids).size, 5);
    assert.equal(reserve.length, 2);
    assert.ok(!ids.includes(reserve[0]));
  }
});

test('atama süreç boyunca sabit; farklı seed farklı dağıtım verebilir', () => {
  const { m } = setup();
  m.assignStartup(TABLES);
  const a = TABLES.map((t) => m.getDealer(t).id);
  assert.deepEqual(TABLES.map((t) => m.getDealer(t).id), a);
  const seen = new Set();
  for (let seed = 1; seed <= 10; seed++) { const s = setup({ seed }); s.m.assignStartup(TABLES); seen.add(TABLES.map((t) => s.m.getDealer(t).id).join()); }
  assert.ok(seen.size > 1);
});

test('tek kişilik masada başlatan otomatik evetle anında kabul', () => {
  const { m, last } = setup();
  m.assignStartup(TABLES);
  m.startVote('table-1', 'p1', ['p1']);
  assert.equal(last('vote_result').status, 'accepted');
  assert.equal(m.voteView('table-1', 'p1'), null);
  assert.ok(m.hasPending('table-1'));
});

test('5 seçmen: 2 evet + 3 hayır reddedilir', () => {
  const { m, last } = setup();
  m.assignStartup(TABLES);
  const ps = ['a', 'b', 'c', 'd', 'e'];
  m.startVote('table-1', 'a', ps);
  m.castVote('table-1', m.voteView('table-1', 'a').voteId, 'b', 'yes');
  const id = m.voteView('table-1', 'a').voteId;
  m.castVote('table-1', id, 'c', 'no');
  m.castVote('table-1', id, 'd', 'no');
  assert.equal(last('vote_result'), undefined); // henüz kesin değil (hâlâ 3 evet çıkabilir mi? e kaldı: 2+1=3 evet olabilir)
  m.castVote('table-1', id, 'e', 'no');
  const r = last('vote_result');
  assert.equal(r.status, 'rejected');
  assert.equal(m.hasPending('table-1'), false);
});

test('5 seçmen: 3 evet kabul eder; eşik floor(N/2)+1', () => {
  const { m, last } = setup();
  m.assignStartup(TABLES);
  m.startVote('table-1', 'a', ['a', 'b', 'c', 'd', 'e']);
  const v = m.voteView('table-1', 'a');
  assert.equal(v.requiredYes, 3);
  m.castVote('table-1', v.voteId, 'b', 'yes');
  assert.equal(last('vote_result'), undefined);
  m.castVote('table-1', v.voteId, 'c', 'yes');
  assert.equal(last('vote_result').status, 'accepted');
});

test('2 seçmende 2 evet gerekir', () => {
  const { m } = setup();
  m.startVote('table-1', 'a', ['a', 'b']);
  assert.equal(m.voteView('table-1', 'a').requiredYes, 2);
});

test('aynı kullanıcı ikinci oy veremez; oy değiştirilemez', () => {
  const { m } = setup();
  m.startVote('table-1', 'a', ['a', 'b', 'c', 'd', 'e']);
  const id = m.voteView('table-1', 'a').voteId;
  throwsCode(() => m.castVote('table-1', id, 'a', 'no'), 'ALREADY_VOTED');
  m.castVote('table-1', id, 'b', 'no');
  throwsCode(() => m.castVote('table-1', id, 'b', 'yes'), 'ALREADY_VOTED');
});

test('yetkisiz (seçmen olmayan / seyirci) oy başlatamaz ve kullanamaz', () => {
  const { m } = setup();
  throwsCode(() => m.startVote('table-1', 'izleyici', ['a', 'b']), 'NOT_ELIGIBLE');
  m.startVote('table-1', 'a', ['a', 'b', 'c']);
  throwsCode(() => m.castVote('table-1', m.voteView('table-1', 'a').voteId, 'izleyici', 'yes'), 'NOT_ELIGIBLE');
  assert.equal(m.voteView('table-1', 'izleyici').canVote, false);
});

test('geçersiz oy seçeneği ve eski/yanlış voteId reddedilir', () => {
  const { m } = setup();
  m.startVote('table-1', 'a', ['a', 'b', 'c']);
  const id = m.voteView('table-1', 'a').voteId;
  throwsCode(() => m.castVote('table-1', id, 'b', 'belki'), 'INVALID_CHOICE');
  throwsCode(() => m.castVote('table-1', 'table-1#999', 'b', 'yes'), 'NO_VOTE');
});

test('süre dolunca reddedilir (expired); oy vermeyen kabule katkı vermez', () => {
  const { m, last, advance } = setup();
  m.startVote('table-1', 'a', ['a', 'b', 'c']);
  advance(14_999);
  assert.equal(last('vote_result'), undefined);
  advance(2);
  assert.equal(last('vote_result').status, 'expired');
  assert.equal(m.hasPending('table-1'), false);
});

test('aynı masada eşzamanlı ikinci oylama açılamaz; farklı masada açılır', () => {
  const { m } = setup();
  m.startVote('table-1', 'a', ['a', 'b', 'c']);
  throwsCode(() => m.startVote('table-1', 'b', ['a', 'b', 'c']), 'VOTE_IN_PROGRESS');
  m.startVote('table-2', 'x', ['x', 'y', 'z']);
});

test('30 sn cooldown spam önler', () => {
  const { m, advance } = setup();
  m.startVote('table-1', 'a', ['a', 'b', 'c']);
  const id = m.voteView('table-1', 'a').voteId;
  m.castVote('table-1', id, 'b', 'no');
  m.castVote('table-1', id, 'c', 'no'); // reddedildi
  throwsCode(() => m.startVote('table-1', 'a', ['a', 'b', 'c']), 'VOTE_COOLDOWN');
  advance(30_001);
  m.startVote('table-1', 'a', ['a', 'b', 'c']);
});

test('ayrılan oyuncu eşiği düşürmez: seçmen sayısı ve eşik sabit', () => {
  const { m } = setup();
  m.startVote('table-1', 'a', ['a', 'b', 'c', 'd', 'e']);
  // Oyuncu ayrılsa bile yöneticiye bildirilmez; eşik başlangıçtaki 3 kalır.
  const v = m.voteView('table-1', 'a');
  assert.equal(v.eligibleCount, 5);
  assert.equal(v.requiredYes, 3);
});

test('reconnect: aynı kullanıcı oyunu ve oy hakkını anlık görüntüde görür', () => {
  const { m } = setup();
  m.startVote('table-1', 'a', ['a', 'b', 'c', 'd', 'e']);
  assert.equal(m.voteView('table-1', 'a').myVote, 'yes');
  assert.equal(m.voteView('table-1', 'b').canVote, true);
  const id = m.voteView('table-1', 'a').voteId;
  m.castVote('table-1', id, 'b', 'no');
  assert.equal(m.voteView('table-1', 'b').myVote, 'no');
  assert.equal(m.voteView('table-1', 'b').canVote, false);
});

test('kabul edilen değişim el ortasında uygulanmaz; güvenli noktada uygulanır ve farklı krupiye gelir', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const { m, last } = setup({ seed });
    m.assignStartup(TABLES);
    const before = m.getDealer('table-1').id;
    m.startVote('table-1', 'a', ['a']);
    assert.equal(m.getDealer('table-1').id, before);        // henüz uygulanmadı
    assert.ok(m.getPending('table-1'));
    throwsCode(() => m.startVote('table-1', 'a', ['a']), 'CHANGE_PENDING');
    const change = m.applyPending('table-1');
    assert.notEqual(change.dealer.id, before);
    assert.equal(change.previous.id, before);
    assert.equal(m.getDealer('table-1').id, change.dealer.id);
    assert.equal(last('dealer_changed').dealer.id, change.dealer.id);
    assert.equal(m.applyPending('table-1'), null);           // idempotent
    // beş masada mümkün olduğunca tekrar yok (altıncı yedek varsa)
    assert.equal(new Set(TABLES.map((t) => m.getDealer(t).id)).size, 5);
  }
});

test('masa kapanınca oylama iptal edilir ve zamanlayıcı temizlenir', () => {
  const { m, last, advance } = setup();
  m.startVote('table-1', 'a', ['a', 'b', 'c']);
  m.cancelTable('table-1');
  advance(60_000);
  assert.equal(m.voteView('table-1', 'a'), null);
  assert.equal(last('vote_result'), undefined);
});

test('faz sezgisi: bekleme/bahis güvenli, el sürerken güvensiz, faz yoksa güvensiz', () => {
  for (const p of ['waiting', 'WAITING_FOR_PLAYERS', 'betting', 'BETTING']) assert.equal(isSafePhase({ phase: p }), true, p);
  for (const p of ['dealing', 'player_turn', 'PLAYER', 'dealer', 'result', 'payout', 'settling']) assert.equal(isSafePhase({ phase: p }), false, p);
  assert.equal(isSafePhase({ table: { stage: 'betting' } }), true);
  assert.equal(isSafePhase({}), false);
});

test('oturan oyuncular durumdan okunur', () => {
  assert.deepEqual(seatedPlayerIds({ seats: [null, { playerId: 'a' }, { player: { id: 'b' } }, null] }), ['a', 'b']);
  assert.deepEqual(seatedPlayerIds({ seats: { 0: { userId: 'x' } } }), ['x']);
  assert.deepEqual(seatedPlayerIds({}), []);
});
