'use strict';

/**
 * @file Tek bir masanın Blackjack kural motoru.
 *
 * - Saf Node.js; arayüz, ağ veya veritabanı bilgisi içermez.
 * - Krupiyerin kapalı kartı yalnızca özel (#) alanlarda tutulur ve
 *   `getPublicState()` çıktısında sıra krupiyeye geçene kadar `{ hidden: true }` olarak görünür.
 * - Bakiye değişimleri tur boyunca bellekte tutulur; dışarıya YALNIZCA PAYOUT aşamasında,
 *   tek bir `payoutReport` olayıyla raporlanır.
 *
 * Olaylar (EventEmitter):
 *  - 'stateChanged'  { tableId, reason, state }   -> istemcilere yayınlanacak güvenli durum
 *  - 'phaseChanged'  { tableId, previous, phase }
 *  - 'payoutReport'  rapor nesnesi (PAYOUT aşamasında tek seferde)
 *  - 'seatVacated'   { tableId, playerId, seatIndex, balance }
 *  - 'shoeShuffled'  { tableId }
 */

const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const { MAX_SEATS, PHASES, ACTIONS, HAND_RESULTS, GameError } = require('./constants');
const { Shoe, cardValue, cardView, evaluateHand, isNaturalBlackjack } = require('./cards');

/** Varsayılan masa yapılandırması. */
const DEFAULT_CONFIG = Object.freeze({
  minBet: 10,
  maxBet: Number.MAX_SAFE_INTEGER, // üst limit yok: bahis yalnızca bakiye ile sınırlıdır
  numDecks: 6,
  penetration: 0.75, // shoe %75 tükenince karıştır
  blackjackPayout: 1.5, // 3:2
  dealerHitsSoft17: false, // krupiye tüm 17'lerde durur
  doubleAfterSplit: true,
  maxSplitHands: 4,
  rng: undefined, // test için enjekte edilebilir
  shoe: undefined, // test için enjekte edilebilir (draw/needsShuffle/reset/remaining)
});

/**
 * Yeni bir el nesnesi oluşturur.
 * @param {number} bet Bahis miktarı.
 * @param {boolean} [fromSplit=false]
 * @returns {Object}
 */
function createHand(bet, fromSplit = false) {
  return { cards: [], bet, doubled: false, fromSplit, finished: false, result: null, returned: 0 };
}

class BlackjackEngine extends EventEmitter {
  #tableId;
  #cfg;
  #shoe;
  #phase = PHASES.WAITING_FOR_PLAYERS;
  #seats = new Array(MAX_SEATS).fill(null);
  // ANTI-CHEAT: Krupiyenin tüm kartları (holeCard dahil) yalnızca burada, özel alanda durur.
  #dealerCards = [];
  #holeRevealed = false;
  #roundId = null;
  #roundNumber = 0;
  #active = null; // { seatIndex, handIndex }

  /**
   * @param {string} tableId Masa kimliği.
   * @param {Object} [config] DEFAULT_CONFIG alanlarını geçersiz kılar.
   */
  constructor(tableId, config = {}) {
    super();
    if (!tableId) throw new GameError('INVALID_CONFIG', 'tableId gerekli.');
    const cfg = { ...DEFAULT_CONFIG, ...config };
    if (!Number.isInteger(cfg.minBet) || cfg.minBet < 1 || !Number.isInteger(cfg.maxBet) || cfg.maxBet < cfg.minBet) {
      throw new GameError('INVALID_CONFIG', 'minBet/maxBet geçersiz.');
    }
    this.#tableId = String(tableId);
    this.#cfg = cfg;
    this.#shoe = cfg.shoe || new Shoe({ numDecks: cfg.numDecks, penetration: cfg.penetration, rng: cfg.rng });
  }

  // ---------------------------------------------------------------- Okuma

  /** @returns {string} Masa kimliği. */
  get tableId() {
    return this.#tableId;
  }

  /** @returns {string} Geçerli aşama (PHASES değerlerinden biri). */
  get phase() {
    return this.#phase;
  }

  /**
   * Oyuncunun koltuk numarasını döndürür.
   * @param {string} playerId
   * @returns {number} Koltuk indeksi veya oturmuyorsa -1.
   */
  getSeatIndex(playerId) {
    const seat = this.#seats.find((s) => s && s.playerId === playerId);
    return seat ? seat.index : -1;
  }

  /** @returns {number} Dolu koltuk sayısı. */
  get occupiedSeatCount() {
    return this.#seats.filter(Boolean).length;
  }

  /**
   * Sırası gelen oyuncuyu döndürür.
   * @returns {{seatIndex:number, playerId:string, handIndex:number}|null}
   */
  getActiveTurn() {
    if (this.#phase !== PHASES.PLAYER_TURNS || !this.#active) return null;
    const seat = this.#seats[this.#active.seatIndex];
    return { seatIndex: seat.index, playerId: seat.playerId, handIndex: this.#active.handIndex };
  }

  /**
   * Oyuncunun şu an yapabileceği hamleler (sırası değilse boş dizi).
   * @param {string} playerId
   * @returns {string[]} ACTIONS değerleri.
   */
  getLegalActions(playerId) {
    const turn = this.getActiveTurn();
    if (!turn || turn.playerId !== playerId) return [];
    const seat = this.#seats[turn.seatIndex];
    return this.#legalActions(seat, seat.hands[turn.handIndex]);
  }

  /**
   * Bahis bekleyen tüm (bahis yapabilecek) oyuncular bahsini koydu mu?
   * @returns {boolean}
   */
  allBetsPlaced() {
    const eligible = this.#seats.filter((s) => s && s.balance + s.pendingBet >= this.#cfg.minBet);
    return eligible.length > 0 && eligible.every((s) => s.pendingBet > 0);
  }

  /**
   * İstemcilere gönderilmesi güvenli masa durumu.
   * ANTI-CHEAT: Sıra krupiyeye geçene kadar kapalı kart `{ hidden: true }` olarak döner;
   * rank/suit bilgisi bu nesnede hiç bulunmaz. Shoe içeriği asla dışarı verilmez.
   * @returns {Object}
   */
  getPublicState() {
    const turn = this.getActiveTurn();
    return {
      tableId: this.#tableId,
      phase: this.#phase,
      roundId: this.#roundId,
      roundNumber: this.#roundNumber,
      limits: { minBet: this.#cfg.minBet, maxBet: this.#cfg.maxBet },
      activeTurn: turn ? { ...turn, legalActions: this.getLegalActions(turn.playerId) } : null,
      dealer: this.#publicDealer(),
      seats: this.#seats.map((seat) => (seat ? this.#publicSeat(seat) : null)),
    };
  }

  // ---------------------------------------------------------------- Koltuk yönetimi

  /**
   * Oyuncuyu koltuğa oturtur. Tur ortasında oturan oyuncu sonraki bahis aşamasını bekler.
   * @param {string} playerId
   * @param {number} seatIndex 0 .. MAX_SEATS-1
   * @param {{name:string, balance:number}} profile `balance` masaya getirilen tam sayı çip.
   * @returns {void}
   * @throws {GameError} Koltuk dolu, oyuncu zaten oturuyor, bakiye yetersiz vb.
   */
  sit(playerId, seatIndex, { name, balance }) {
    if (!playerId) throw new GameError('INVALID_PLAYER', 'playerId gerekli.');
    if (!Number.isInteger(seatIndex) || seatIndex < 0 || seatIndex >= MAX_SEATS) {
      throw new GameError('INVALID_SEAT', `Koltuk 0-${MAX_SEATS - 1} arasında olmalı.`);
    }
    if (this.#seats[seatIndex]) throw new GameError('SEAT_TAKEN', 'Koltuk dolu.');
    if (this.getSeatIndex(playerId) !== -1) throw new GameError('ALREADY_SEATED', 'Oyuncu zaten oturuyor.');
    if (!Number.isInteger(balance) || balance < this.#cfg.minBet) {
      throw new GameError('INSUFFICIENT_FUNDS', `Oturmak için en az ${this.#cfg.minBet} çip gerekir.`);
    }
    this.#seats[seatIndex] = {
      index: seatIndex,
      playerId,
      name: String(name || playerId).slice(0, 24),
      balance,
      pendingBet: 0,
      hands: [],
      pendingLeave: false,
    };
    this.#publish('SEAT_JOINED');
  }

  /**
   * Oyuncuyu koltuktan kaldırır.
   * - Elde oynanan bir tur yoksa anında kalkar (bekleyen bahis iade edilir).
   * - Tur sürüyorsa eller otomatik STAND yapılır, koltuk ROUND_END'de boşaltılır (deferred).
   * Bakiye `seatVacated` olayıyla bildirilir.
   * @param {string} playerId
   * @returns {{deferred:boolean}}
   * @throws {GameError} Oyuncu oturmuyorsa.
   */
  standUp(playerId) {
    const seat = this.#requireSeat(playerId);
    if (seat.pendingLeave) return { deferred: true };

    const roundInPlay = [PHASES.DEALING, PHASES.PLAYER_TURNS, PHASES.DEALER_TURN, PHASES.PAYOUT].includes(this.#phase)
      && seat.hands.length > 0;

    if (!roundInPlay) {
      seat.balance += seat.pendingBet; // bekleyen bahsi iade et
      seat.pendingBet = 0;
      this.#removeSeat(seat);
      return { deferred: false };
    }

    seat.pendingLeave = true;
    const wasActive = this.#active !== null && this.#active.seatIndex === seat.index;
    for (const hand of seat.hands) hand.finished = true; // mevcut kartlarla STAND
    const hasNext = wasActive ? this.#advance() : true;
    this.#publish(wasActive ? 'PLAYER_ACTION' : 'SEAT_LEFT');
    if (!hasNext) this.#runDealerTurn();
    return { deferred: true };
  }

  // ---------------------------------------------------------------- Tur akışı

  /**
   * Bahis aşamasını açar (WAITING_FOR_PLAYERS veya ROUND_END -> BETTING).
   * Shoe penetrasyonu aşıldıysa yeni tura başlamadan önce Fisher-Yates ile karıştırır.
   * @returns {boolean} Bahis aşaması açıldıysa true; masa boşsa false (WAITING_FOR_PLAYERS).
   * @throws {GameError} Aşama uygun değilse.
   */
  startBetting() {
    this.#assertPhase(PHASES.WAITING_FOR_PLAYERS, PHASES.ROUND_END);
    if (this.occupiedSeatCount === 0) {
      if (this.#phase !== PHASES.WAITING_FOR_PLAYERS) {
        this.#setPhase(PHASES.WAITING_FOR_PLAYERS);
        this.#publish('TABLE_EMPTY');
      }
      return false;
    }
    this.#dealerCards = [];
    this.#holeRevealed = false;
    this.#active = null;
    for (const seat of this.#seats) {
      if (seat) {
        seat.hands = [];
        seat.pendingBet = 0;
      }
    }
    if (this.#shoe.needsShuffle()) {
      this.#shoe.reset();
      this.emit('shoeShuffled', { tableId: this.#tableId });
    }
    this.#roundNumber += 1;
    this.#roundId = randomUUID();
    this.#setPhase(PHASES.BETTING);
    this.#publish('BETTING_OPENED');
    return true;
  }

  /**
   * Bahis koyar (varsa önceki bahsin yerine geçer). Bahis anında bellekteki bakiyeden düşülür.
   * @param {string} playerId
   * @param {number} amount minBet..maxBet arasında tam sayı.
   * @returns {{pendingBet:number, balance:number}}
   * @throws {GameError} Aşama, miktar veya bakiye uygun değilse.
   */
  placeBet(playerId, amount) {
    this.#assertPhase(PHASES.BETTING);
    const seat = this.#requireSeat(playerId);
    if (!Number.isInteger(amount) || amount < this.#cfg.minBet || amount > this.#cfg.maxBet) {
      const unlimited = this.#cfg.maxBet >= Number.MAX_SAFE_INTEGER;
      throw new GameError('INVALID_BET', unlimited ? `Bahis en az ${this.#cfg.minBet} olan bir tam sayı olmalı.` : `Bahis ${this.#cfg.minBet}-${this.#cfg.maxBet} arasında tam sayı olmalı.`);
    }
    if (seat.balance + seat.pendingBet < amount) {
      throw new GameError('INSUFFICIENT_FUNDS', 'Bakiye yetersiz.');
    }
    seat.balance += seat.pendingBet;
    seat.balance -= amount;
    seat.pendingBet = amount;
    this.#publish('BET_PLACED');
    return { pendingBet: amount, balance: seat.balance };
  }

  /**
   * Bahis aşamasını kapatır ve kartları dağıtır (BETTING -> DEALING -> PLAYER_TURNS ...).
   * Hiç bahis yoksa masa WAITING_FOR_PLAYERS'a döner.
   * @returns {boolean} Tur başladıysa true.
   * @throws {GameError} Aşama BETTING değilse.
   */
  closeBetting() {
    this.#assertPhase(PHASES.BETTING);
    const players = this.#seats.filter((s) => s && s.pendingBet > 0);
    if (players.length === 0) {
      this.#setPhase(PHASES.WAITING_FOR_PLAYERS);
      this.#publish('NO_BETS');
      return false;
    }
    this.#deal(players);
    return true;
  }

  /**
   * Sırası gelen oyuncunun hamlesini uygular.
   * @param {string} playerId
   * @param {string} action ACTIONS değerlerinden biri (büyük/küçük harf duyarsız).
   * @returns {void}
   * @throws {GameError} Sıra, aşama veya hamle kuralı ihlal edilirse.
   */
  playerAction(playerId, action) {
    this.#assertPhase(PHASES.PLAYER_TURNS);
    const seat = this.#requireSeat(playerId);
    if (!this.#active || this.#active.seatIndex !== seat.index) {
      throw new GameError('NOT_YOUR_TURN', 'Sıra sizde değil.');
    }
    const act = String(action).toUpperCase();
    const hand = seat.hands[this.#active.handIndex];
    if (!this.#legalActions(seat, hand).includes(act)) {
      throw new GameError('ILLEGAL_ACTION', `${act} şu an yapılamaz.`);
    }

    switch (act) {
      case ACTIONS.HIT: this.#hit(hand); break;
      case ACTIONS.STAND: hand.finished = true; break;
      case ACTIONS.DOUBLE: this.#double(seat, hand); break;
      case ACTIONS.SPLIT: this.#split(seat, hand); break;
      default: break;
    }

    const hasNext = hand.finished ? this.#advance() : true;
    this.#publish('PLAYER_ACTION');
    if (!hasNext) this.#runDealerTurn();
  }

  // ---------------------------------------------------------------- Özel: hamleler

  /**
   * HIT: kart çeker; 21 ve üzerinde el otomatik biter.
   * @param {Object} hand
   */
  #hit(hand) {
    hand.cards.push(this.#draw());
    if (evaluateHand(hand.cards).total >= 21) hand.finished = true;
  }

  /**
   * DOUBLE: bahsi ikiye katlar, tek kart çeker ve eli bitirir.
   * @param {Object} seat
   * @param {Object} hand
   */
  #double(seat, hand) {
    seat.balance -= hand.bet;
    hand.bet *= 2;
    hand.doubled = true;
    hand.cards.push(this.#draw());
    hand.finished = true;
  }

  /**
   * SPLIT: eli ikiye böler, aynı bahsi ikinci ele koyar, her ele bir kart verir.
   * Split As'lara yalnızca tek kart verilir ve eller biter. Split sonrası 21 doğal blackjack sayılmaz.
   * @param {Object} seat
   * @param {Object} hand
   */
  #split(seat, hand) {
    const [first, second] = hand.cards;
    seat.balance -= hand.bet;
    const newHand = createHand(hand.bet, true);
    newHand.cards = [second];
    hand.cards = [first];
    hand.fromSplit = true;
    hand.cards.push(this.#draw());
    newHand.cards.push(this.#draw());
    seat.hands.splice(this.#active.handIndex + 1, 0, newHand);

    const splitAces = cardValue(first) === 11;
    for (const h of [hand, newHand]) {
      if (splitAces || evaluateHand(h.cards).total === 21) h.finished = true;
    }
  }

  /**
   * Oyuncunun eli için yasal hamleleri hesaplar.
   * @param {Object} seat
   * @param {Object} hand
   * @returns {string[]}
   */
  #legalActions(seat, hand) {
    if (!hand || hand.finished) return [];
    const actions = [ACTIONS.HIT, ACTIONS.STAND];
    const twoCards = hand.cards.length === 2;
    const canAfford = seat.balance >= hand.bet;
    if (twoCards && canAfford && (!hand.fromSplit || this.#cfg.doubleAfterSplit)) {
      actions.push(ACTIONS.DOUBLE);
    }
    if (twoCards && canAfford && seat.hands.length < this.#cfg.maxSplitHands
      && cardValue(hand.cards[0]) === cardValue(hand.cards[1])) {
      actions.push(ACTIONS.SPLIT);
    }
    return actions;
  }

  // ---------------------------------------------------------------- Özel: akış

  /**
   * DEALING: kartları dağıtır, doğal blackjack'leri işaretler ve PLAYER_TURNS'e geçer.
   * Krupiyenin doğal blackjack'i varsa oyuncu sırası atlanır.
   * @param {Object[]} players Bahis koymuş koltuklar.
   */
  #deal(players) {
    this.#setPhase(PHASES.DEALING);
    this.#dealerCards = [];
    this.#holeRevealed = false;
    for (const seat of players) {
      seat.hands = [createHand(seat.pendingBet)];
      seat.pendingBet = 0; // tutar zaten bakiyeden düşülmüştü
    }
    for (let pass = 0; pass < 2; pass++) {
      for (const seat of players) seat.hands[0].cards.push(this.#draw());
      this.#dealerCards.push(this.#draw()); // 1. kart açık, 2. kart kapalı (holeCard)
    }
    this.#publish('DEALT');

    if (isNaturalBlackjack(this.#dealerCards)) {
      this.#active = null;
      this.#runDealerTurn();
      return;
    }
    for (const seat of players) {
      if (isNaturalBlackjack(seat.hands[0].cards)) seat.hands[0].finished = true;
    }
    this.#setPhase(PHASES.PLAYER_TURNS);
    if (this.#advance()) this.#publish('TURN_START');
    else this.#runDealerTurn();
  }

  /**
   * Soldan sağa ilk bitmemiş eli aktif yapar.
   * @returns {boolean} Oynayacak el kaldıysa true.
   */
  #advance() {
    for (const seat of this.#seats) {
      if (!seat) continue;
      for (let h = 0; h < seat.hands.length; h++) {
        if (!seat.hands[h].finished) {
          this.#active = { seatIndex: seat.index, handIndex: h };
          return true;
        }
      }
    }
    this.#active = null;
    return false;
  }

  /**
   * DEALER_TURN: kapalı kartı açar, 17 ve üzerinde duruncaya kadar çeker, ardından ödemeye geçer.
   * Tüm eller batmış veya doğal blackjack ise krupiye kart çekmez.
   */
  #runDealerTurn() {
    this.#setPhase(PHASES.DEALER_TURN);
    this.#active = null;
    this.#holeRevealed = true; // ANTI-CHEAT: kart ancak şimdi görünür olur
    this.#publish('DEALER_REVEAL');

    const dealerNatural = isNaturalBlackjack(this.#dealerCards);
    const liveHandExists = this.#seats.some((s) => s && s.hands.some(
      (h) => !evaluateHand(h.cards).isBust && !isNaturalBlackjack(h.cards, h.fromSplit),
    ));
    if (!dealerNatural && liveHandExists) {
      while (this.#dealerShouldHit()) {
        this.#dealerCards.push(this.#draw());
        this.#publish('DEALER_DRAW');
      }
    }
    this.#settle();
  }

  /**
   * Krupiye kart çekmeli mi? (<17 çeker; soft 17 yalnızca yapılandırma izin verirse.)
   * @returns {boolean}
   */
  #dealerShouldHit() {
    const { total, soft } = evaluateHand(this.#dealerCards);
    return total < 17 || (total === 17 && soft && this.#cfg.dealerHitsSoft17);
  }

  /**
   * PAYOUT: tüm elleri çözer, bakiyeleri günceller ve net kazanç/kayıpları
   * tek bir `payoutReport` olayıyla raporlar. Ardından ROUND_END'e geçer.
   */
  #settle() {
    this.#setPhase(PHASES.PAYOUT);
    const dealerTotal = evaluateHand(this.#dealerCards).total;
    const dealerNatural = isNaturalBlackjack(this.#dealerCards);
    const results = [];

    for (const seat of this.#seats) {
      if (!seat || seat.hands.length === 0) continue;
      let wagered = 0;
      let returned = 0;
      const hands = seat.hands.map((hand) => {
        const outcome = this.#resolveHand(hand, dealerTotal, dealerNatural);
        hand.result = outcome.result;
        hand.returned = outcome.returned;
        wagered += hand.bet;
        returned += outcome.returned;
        return { result: outcome.result, bet: hand.bet, returned: outcome.returned, net: outcome.returned - hand.bet };
      });
      seat.balance += returned;
      results.push({
        playerId: seat.playerId,
        seatIndex: seat.index,
        wagered,
        returned,
        net: returned - wagered,
        balanceAfter: seat.balance,
        hands,
      });
    }

    const report = Object.freeze({
      tableId: this.#tableId,
      roundId: this.#roundId,
      roundNumber: this.#roundNumber,
      settledAt: Date.now(),
      dealerTotal,
      results,
    });
    this.emit('payoutReport', report); // tek seferlik toplu rapor
    this.#publish('PAYOUT');

    this.#setPhase(PHASES.ROUND_END);
    for (const seat of this.#seats) {
      if (seat && seat.pendingLeave) this.#removeSeat(seat);
    }
    this.#publish('ROUND_END');
  }

  /**
   * Tek bir elin sonucunu ve iade edilecek toplam tutarı (bahis dahil) hesaplar.
   * @param {Object} hand
   * @param {number} dealerTotal
   * @param {boolean} dealerNatural
   * @returns {{result:string, returned:number}}
   */
  #resolveHand(hand, dealerTotal, dealerNatural) {
    const { total, isBust } = evaluateHand(hand.cards);
    const natural = isNaturalBlackjack(hand.cards, hand.fromSplit);
    if (isBust) return { result: HAND_RESULTS.BUST, returned: 0 };
    if (natural && dealerNatural) return { result: HAND_RESULTS.PUSH, returned: hand.bet };
    if (natural) {
      // Tek sayılı bahislerde kesirli çip oluşmaması için aşağı yuvarlanır (kasa lehine).
      return { result: HAND_RESULTS.BLACKJACK, returned: hand.bet + Math.floor(hand.bet * this.#cfg.blackjackPayout) };
    }
    if (dealerNatural) return { result: HAND_RESULTS.LOSE, returned: 0 };
    if (dealerTotal > 21 || total > dealerTotal) return { result: HAND_RESULTS.WIN, returned: hand.bet * 2 };
    if (total === dealerTotal) return { result: HAND_RESULTS.PUSH, returned: hand.bet };
    return { result: HAND_RESULTS.LOSE, returned: 0 };
  }

  // ---------------------------------------------------------------- Özel: yardımcılar

  /**
   * Shoe'dan kart çeker. Shoe tur ortasında biterse, masadaki kartları dışarıda
   * bırakarak yeni bir shoe kurar (kart kopyalanmaz).
   * @returns {import('./cards').Card}
   */
  #draw() {
    if (this.#shoe.remaining === 0) this.#shoe.reset(this.#cardsInPlay());
    return this.#shoe.draw();
  }

  /**
   * Masadaki (oyuncu + krupiye) tüm kartlar.
   * @returns {import('./cards').Card[]}
   */
  #cardsInPlay() {
    const cards = [...this.#dealerCards];
    for (const seat of this.#seats) {
      if (seat) for (const hand of seat.hands) cards.push(...hand.cards);
    }
    return cards;
  }

  /**
   * Koltuğu boşaltır ve `seatVacated` olayıyla bakiyeyi bildirir.
   * @param {Object} seat
   */
  #removeSeat(seat) {
    this.#seats[seat.index] = null;
    this.emit('seatVacated', {
      tableId: this.#tableId,
      playerId: seat.playerId,
      seatIndex: seat.index,
      balance: seat.balance,
    });
    this.#publish('SEAT_LEFT');
  }

  /**
   * @param {string} playerId
   * @returns {Object} Koltuk.
   * @throws {GameError} NOT_SEATED
   */
  #requireSeat(playerId) {
    const seat = this.#seats.find((s) => s && s.playerId === playerId);
    if (!seat) throw new GameError('NOT_SEATED', 'Oyuncu bu masada oturmuyor.');
    return seat;
  }

  /**
   * @param {...string} phases İzin verilen aşamalar.
   * @throws {GameError} INVALID_PHASE
   */
  #assertPhase(...phases) {
    if (!phases.includes(this.#phase)) {
      throw new GameError('INVALID_PHASE', `Bu işlem ${this.#phase} aşamasında yapılamaz.`);
    }
  }

  /**
   * Aşamayı değiştirir ve `phaseChanged` yayınlar.
   * @param {string} next
   */
  #setPhase(next) {
    const previous = this.#phase;
    this.#phase = next;
    this.emit('phaseChanged', { tableId: this.#tableId, previous, phase: next });
  }

  /**
   * Güvenli durum anlık görüntüsünü `stateChanged` olarak yayınlar (dinleyen yoksa üretmez).
   * @param {string} reason Değişimin nedeni.
   */
  #publish(reason) {
    if (this.listenerCount('stateChanged') === 0) return;
    this.emit('stateChanged', { tableId: this.#tableId, reason, state: this.getPublicState() });
  }

  /**
   * Krupiyenin herkese açık görünümü. Kapalı kart `{ hidden: true }` olarak gelir.
   * @returns {Object}
   */
  #publicDealer() {
    const hidden = !this.#holeRevealed;
    const cards = this.#dealerCards.map((c, i) => (hidden && i === 1 ? { hidden: true } : cardView(c)));
    const visible = this.#dealerCards.filter((c, i) => !(hidden && i === 1));
    const ev = visible.length ? evaluateHand(visible) : { total: 0, soft: false, isBust: false };
    return {
      cards,
      upCard: cards[0] || null,
      holeCard: this.#dealerCards.length >= 2 ? cards[1] : null,
      total: ev.total, // kapalıyken yalnızca açık kartın değeri
      soft: ev.soft,
      isBust: hidden ? null : ev.isBust,
      isBlackjack: hidden ? null : isNaturalBlackjack(this.#dealerCards),
    };
  }

  /**
   * Koltuğun herkese açık görünümü.
   * @param {Object} seat
   * @returns {Object}
   */
  #publicSeat(seat) {
    return {
      index: seat.index,
      playerId: seat.playerId,
      name: seat.name,
      balance: seat.balance,
      pendingBet: seat.pendingBet,
      pendingLeave: seat.pendingLeave,
      isActive: this.#active !== null && this.#active.seatIndex === seat.index,
      hands: seat.hands.map((hand, h) => {
        const ev = evaluateHand(hand.cards);
        return {
          cards: hand.cards.map(cardView),
          bet: hand.bet,
          total: ev.total,
          soft: ev.soft,
          isBust: ev.isBust,
          isBlackjack: isNaturalBlackjack(hand.cards, hand.fromSplit),
          doubled: hand.doubled,
          finished: hand.finished,
          isActive: this.#active !== null && this.#active.seatIndex === seat.index && this.#active.handIndex === h,
          result: hand.result,
        };
      }),
    };
  }
}

module.exports = { BlackjackEngine, DEFAULT_CONFIG };
