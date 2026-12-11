'use strict';

/**
 * Duman testi: node smoke-test.js
 * Anti-cheat, 3:2 ödeme, split/double, shoe karıştırma, aşama akışı ve toplu ödeme raporunu doğrular.
 */

const assert = require('assert');
const { BlackjackEngine, TableManager, Shoe, PHASES, GameError } = require('./index');

/** Test için sabit sıralı shoe: kartlar yazıldığı sırayla çekilir. */
class StackedShoe {
  constructor(codes) {
    this.cards = codes.map((c) => ({ rank: c.slice(0, -1), suit: c.slice(-1) }));
  }
  draw() { return this.cards.shift(); }
  get remaining() { return this.cards.length; }
  needsShuffle() { return false; }
  reset() {}
}

function newEngine(codes) {
  const engine = new BlackjackEngine('t1', { shoe: new StackedShoe(codes) });
  engine.sit('p1', 0, { name: 'Ali', balance: 1000 });
  engine.startBetting();
  return engine;
}

// 1) Anti-cheat + aşama akışı
{
  // Dağıtım: p1, krupiye açık, p1, krupiye kapalı (7D) ; sonra krupiye çeker (KC)
  const engine = newEngine(['5S', '9H', '6D', '7D', 'KC']);
  const phases = [];
  engine.on('phaseChanged', (e) => phases.push(e.phase));
  engine.placeBet('p1', 100);
  engine.closeBetting();

  const state = engine.getPublicState();
  assert.strictEqual(state.phase, PHASES.PLAYER_TURNS);
  assert.deepStrictEqual(state.dealer.holeCard, { hidden: true });
  assert.ok(!JSON.stringify(state).includes('"rank":"7","suit":"D"'), 'kapalı kart sızdı!');
  assert.ok(!JSON.stringify(engine).includes('7D'), 'motor serileştirmesi sızdırıyor!');
  assert.strictEqual(state.dealer.total, 9, 'yalnızca açık kart değeri görünmeli');

  assert.throws(() => engine.playerAction('p1', 'SPLIT'), (e) => e instanceof GameError && e.code === 'ILLEGAL_ACTION');
  engine.playerAction('p1', 'STAND');

  const end = engine.getPublicState();
  assert.strictEqual(end.phase, PHASES.ROUND_END);
  assert.strictEqual(end.dealer.holeCard.rank, '7'); // artık açık
  assert.deepStrictEqual(phases, ['DEALING', 'PLAYER_TURNS', 'DEALER_TURN', 'PAYOUT', 'ROUND_END']);
  assert.strictEqual(end.seats[0].hands[0].result, 'WIN'); // krupiye 26 batık
  assert.strictEqual(end.seats[0].balance, 1100);
}

// 2) Doğal blackjack 3:2 ve krupiye çekmez
{
  const engine = newEngine(['AS', '9H', 'KD', '7C']);
  let report;
  engine.on('payoutReport', (r) => { report = r; });
  engine.placeBet('p1', 100);
  engine.closeBetting();
  assert.strictEqual(report.results[0].hands[0].result, 'BLACKJACK');
  assert.strictEqual(report.results[0].net, 150);
  assert.strictEqual(report.results[0].balanceAfter, 1150);
  assert.strictEqual(report.dealerTotal, 16);
}

// 3) Split + Double + krupiye 16'da çeker, 17+ durur
{
  const engine = newEngine(['8S', '6H', '8D', '10C', '3C', '2H', 'KS', '2S']);
  let report;
  engine.on('payoutReport', (r) => { report = r; });
  engine.placeBet('p1', 100);
  engine.closeBetting();
  assert.deepStrictEqual(engine.getLegalActions('p1').sort(), ['DOUBLE', 'HIT', 'SPLIT', 'STAND']);
  engine.playerAction('p1', 'SPLIT'); // 8+3=11 | 8+2=10
  engine.playerAction('p1', 'DOUBLE'); // 11+K = 21
  engine.playerAction('p1', 'STAND'); // 10 ile durur -> dealer 16+2=18
  assert.strictEqual(report.dealerTotal, 18);
  assert.strictEqual(report.results[0].wagered, 300);
  assert.strictEqual(report.results[0].returned, 400);
  assert.strictEqual(report.results[0].net, 100);
  assert.deepStrictEqual(report.results[0].hands.map((h) => h.result), ['WIN', 'LOSE']);
  assert.strictEqual(engine.getPublicState().seats[0].balance, 1100);
}

// 4) Shoe: 312 kart, %75'te karıştırma, dağılım
{
  const shoe = new Shoe();
  assert.strictEqual(shoe.remaining, 312);
  for (let i = 0; i < 233; i++) shoe.draw();
  assert.strictEqual(shoe.needsShuffle(), false);
  shoe.draw(); // 234. kart = %75
  assert.strictEqual(shoe.needsShuffle(), true);
  shoe.reset();
  assert.strictEqual(shoe.remaining, 312);
  const counts = {};
  for (let i = 0; i < 312; i++) {
    const c = shoe.draw();
    counts[c.rank + c.suit] = (counts[c.rank + c.suit] || 0) + 1;
  }
  assert.strictEqual(Object.keys(counts).length, 52);
  assert.ok(Object.values(counts).every((n) => n === 6));
}

// 5) Koltuk kuralları: 5 koltuk, dolu koltuk, sıra dışı hamle
{
  const engine = new BlackjackEngine('t2');
  for (let i = 0; i < 5; i++) engine.sit(`p${i}`, i, { name: `P${i}`, balance: 500 });
  assert.throws(() => engine.sit('x', 5, { name: 'X', balance: 500 }), (e) => e.code === 'INVALID_SEAT');
  assert.throws(() => engine.sit('x', 2, { name: 'X', balance: 500 }), (e) => e.code === 'SEAT_TAKEN');
  assert.throws(() => engine.playerAction('p0', 'HIT'), (e) => e.code === 'INVALID_PHASE');
  engine.startBetting();
  engine.placeBet('p0', 50);
  engine.standUp('p0'); // bahis iade edilmeli
  assert.strictEqual(engine.getSeatIndex('p0'), -1);
}

// 6) TableManager uçtan uca: tek toplu rapor, bakiye korunumu
(async () => {
  const batches = [];
  const manager = new TableManager({
    onPayoutBatch: (b) => { batches.push(b); },
    roundEndDelayMs: 50,
  });
  manager.createTable('main', { minBet: 10, maxBet: 500 });
  manager.joinTable('alice', 'main', { name: 'Alice', balance: 1000 });
  manager.joinTable('bob', 'main', { name: 'Bob', balance: 1000 });
  manager.sit('alice', 0);
  manager.sit('bob', 3);
  assert.strictEqual(manager.getTableState('main').phase, PHASES.BETTING);

  let stateEvents = 0;
  manager.on('tableState', () => { stateEvents++; });

  manager.placeBet('alice', 100);
  assert.strictEqual(manager.getTableState('main').phase, PHASES.BETTING); // Bob bekleniyor
  manager.placeBet('bob', 50); // herkes bahis koydu -> otomatik dağıtım

  let guard = 0;
  while (manager.getTableState('main').phase === PHASES.PLAYER_TURNS && guard++ < 20) {
    const turn = manager.getTableState('main').activeTurn;
    assert.deepStrictEqual(Object.keys(manager.getTableState('main').dealer.holeCard), ['hidden']);
    const other = turn.playerId === 'alice' ? 'bob' : 'alice';
    assert.throws(() => manager.playerAction(other, 'STAND'), (e) => e.code === 'NOT_YOUR_TURN');
    manager.playerAction(turn.playerId, 'STAND');
  }

  const final = manager.getTableState('main');
  assert.strictEqual(final.phase, PHASES.ROUND_END);
  assert.strictEqual(batches.length, 1, 'tur başına tek toplu rapor');
  assert.strictEqual(batches[0].reports.length, 1);
  assert.strictEqual(batches[0].reports[0].results.length, 2);
  for (const r of batches[0].reports[0].results) {
    const seat = final.seats[r.seatIndex];
    assert.strictEqual(seat.balance, 1000 + r.net, 'bakiye = başlangıç + net');
  }
  assert.ok(stateEvents > 0);

  const left = manager.leaveTable('alice');
  assert.strictEqual(left.deferred, false);
  assert.strictEqual(left.balance, 1000 + batches[0].reports[0].results.find((r) => r.playerId === 'alice').net);

  await manager.shutdown();
  console.log('Tüm testler geçti.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
