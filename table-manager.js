'use strict';

/**
 * @file Çok masalı yönetici: oyuncu kaydı, koltuk işlemleri, zamanlayıcılar ve
 * PAYOUT aşamasında toplanan bakiye değişimlerinin toplu raporlanması.
 *
 * Veritabanı bilgisi içermez; kalıcılık `onPayoutBatch` geri çağrımıyla dışarıdan bağlanır.
 *
 * Olaylar (EventEmitter):
 *  - 'tableState'   { tableId, reason, state }  -> sadece bunu istemcilere yayınlayın (gizli veri içermez)
 *  - 'payoutBatch'  batch                        -> toplu rapor başarıyla işlendi
 *  - 'payoutError'  Error                        -> onPayoutBatch hata verdi (rapor yeniden denenir)
 *  - 'playerLeft'   { playerId, tableId, balance }
 *  - 'walletChanged' { playerId, tableId, wallet }  koltuktan kalkınca cüzdan güncellendi
 *  - 'timerError'   Error
 */

const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const { PHASES, ACTIONS, GameError } = require('./constants');
const { BlackjackEngine } = require('./blackjack-engine');

class TableManager extends EventEmitter {
  #opts;
  #tables = new Map(); // tableId -> { engine, timers }
  #players = new Map(); // playerId -> { playerId, name, wallet, tableId, seatIndex, leaving }
  #pendingReports = [];
  #flushTimer = null;

  /**
   * @param {Object} [options]
   * @param {number} [options.bettingTimeMs=15000] Bahis süresi.
   * @param {number} [options.turnTimeMs=20000] Oyuncu hamle süresi (dolunca otomatik STAND).
   * @param {number} [options.roundEndDelayMs=5000] Tur sonu bekleme süresi.
   * @param {number} [options.maxTables=10] Ücretsiz katman için masa üst sınırı.
   * @param {boolean} [options.autoCloseBetting=true] Herkes bahis koyunca beklemeden dağıt.
   * @param {Object} [options.tableDefaults] Yeni masalara uygulanan motor ayarları.
   * @param {number} [options.payoutFlushMs=0] 0: her turda anında raporla. >0: bu pencerede biriktirip tek paket gönder.
   * @param {(batch:Object)=>Promise<void>|void} [options.onPayoutBatch] Veritabanına yazan geri çağrım.
   * @param {{setTimeout:Function, clearTimeout:Function}} [options.timers] Test için zamanlayıcı enjeksiyonu.
   */
  constructor(options = {}) {
    super();
    this.#opts = {
      bettingTimeMs: 15000,
      turnTimeMs: 20000,
      roundEndDelayMs: 5000,
      maxTables: 10,
      autoCloseBetting: true,
      tableDefaults: {},
      payoutFlushMs: 0,
      onPayoutBatch: null,
      timers: { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
      ...options,
    };
  }

  // ---------------------------------------------------------------- Masa yönetimi

  /**
   * Yeni masa oluşturur.
   * @param {string} tableId
   * @param {Object} [config] Motor ayarları (minBet, maxBet vb.).
   * @returns {Object} Masanın herkese açık durumu.
   * @throws {GameError} Masa varsa veya limit aşıldıysa.
   */
  createTable(tableId, config = {}) {
    if (this.#tables.has(tableId)) throw new GameError('TABLE_EXISTS', 'Masa zaten var.');
    if (this.#tables.size >= this.#opts.maxTables) throw new GameError('TABLE_LIMIT', 'Masa limiti doldu.');
    const engine = new BlackjackEngine(tableId, { ...this.#opts.tableDefaults, ...config });
    const table = { engine, timers: { betting: null, turn: null, nextRound: null }, deadlines: {} };
    this.#tables.set(tableId, table);
    this.#wireEngine(table);
    return engine.getPublicState();
  }

  /**
   * Boş bir masayı kaldırır.
   * @param {string} tableId
   * @returns {void}
   * @throws {GameError} Masada oyuncu varsa.
   */
  removeTable(tableId) {
    const table = this.#requireTable(tableId);
    for (const p of this.#players.values()) {
      if (p.tableId === tableId) throw new GameError('TABLE_NOT_EMPTY', 'Masada oyuncu var.');
    }
    for (const name of Object.keys(table.timers)) this.#clearTimer(table, name);
    this.#tables.delete(tableId);
  }

  /**
   * Masaların özet listesi (lobi için).
   * @returns {Object[]}
   */
  listTables() {
    return [...this.#tables.values()].map(({ engine }) => {
      const s = engine.getPublicState();
      let players = 0;
      for (const p of this.#players.values()) if (p.tableId === s.tableId) players++;
      return {
        tableId: s.tableId,
        phase: s.phase,
        seated: s.seats.filter(Boolean).length,
        players,
        limits: s.limits,
      };
    });
  }

  /**
   * Masanın herkese açık durumunu döndürür (kapalı kart gizlidir).
   * @param {string} tableId
   * @returns {Object}
   */
  getTableState(tableId) {
    const table = this.#requireTable(tableId);
    const state = table.engine.getPublicState();
    // Süre göstergesi: bahis ya da hamle sayacı çalışıyorsa bitiş zamanını ekle.
    const kind = state.phase === PHASES.BETTING ? 'betting' : state.phase === PHASES.PLAYER_TURNS ? 'turn' : null;
    const d = kind && table.timers[kind] ? table.deadlines?.[kind] : null;
    return d ? { ...state, timer: { kind, endsAt: d.endsAt, durationMs: d.durationMs, serverNow: Date.now() } } : state;
  }

  // ---------------------------------------------------------------- Oyuncu işlemleri

  /**
   * Oyuncuyu masaya izleyici olarak kaydeder. Bakiye (cüzdan) çağıran tarafından
   * (örn. oturum başında bir kez okunarak) verilir; sonraki değişimler toplu rapordan gelir.
   * @param {string} playerId
   * @param {string} tableId
   * @param {{name:string, balance:number}} profile Tam sayı çip.
   * @returns {void}
   * @throws {GameError}
   */


  /**
   * Oyuncuyu koltuğa oturtur. Masa boştaysa bahis aşaması açılır.
   * @param {string} playerId
   * @param {number} seatIndex
   * @param {number} [buyIn] Masaya getirilecek çip (varsayılan: tüm cüzdan).
   * @returns {void}
   * @throws {GameError}
   */
  sit(playerId, seatIndex, buyIn) {
    const p = this.#requirePlayer(playerId);
    if (p.leaving) throw new GameError('LEAVING', 'Oyuncu masadan ayrılıyor.');
    if (p.seatIndex !== null) throw new GameError('ALREADY_SEATED', 'Oyuncu zaten oturuyor.');
    const { engine } = this.#tables.get(p.tableId);
    const minBet = engine.getPublicState().limits?.minBet ?? 1;
    // Parası bitmiş ya da masanın en düşük bahsine yetmeyen oyuncuya açık mesaj.
    if (!Number.isFinite(p.wallet) || p.wallet < minBet) {
      throw new GameError('INSUFFICIENT_FUNDS', 'Bakiyeniz yeterli değil.');
    }
    const amount = buyIn === undefined ? p.wallet : buyIn;
    if (Number.isInteger(amount) && amount > p.wallet) {
      throw new GameError('INSUFFICIENT_FUNDS', 'Bakiyeniz yeterli değil.');
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new GameError('INVALID_BUY_IN', 'Buy-in geçersiz.');
    }
    engine.sit(playerId, seatIndex, { name: p.name, balance: amount });
    p.wallet -= amount;
    p.seatIndex = seatIndex;
    if (engine.phase === PHASES.WAITING_FOR_PLAYERS) engine.startBetting();
  }

  /**
   * Oyuncuyu koltuktan kaldırır (masada izleyici olarak kalır). Tur sürüyorsa tur sonunda kalkar.
   * @param {string} playerId
   * @returns {{deferred:boolean}}
   * @throws {GameError}
   */
  standUp(playerId) {
    const p = this.#requirePlayer(playerId);
    if (p.seatIndex === null) throw new GameError('NOT_SEATED', 'Oyuncu oturmuyor.');
    const { engine } = this.#tables.get(p.tableId);
    const result = engine.standUp(playerId);
    this.#maybeCloseBetting(engine);
    return result;
  }

  /**
   * Bahis koyar. Masa uykudaysa (WAITING_FOR_PLAYERS) önce bahis aşamasını uyandırır.
   * @param {string} playerId
   * @param {number} amount
   * @returns {{pendingBet:number, balance:number}}
   * @throws {GameError}
   */
  placeBet(playerId, amount) {
    const p = this.#requirePlayer(playerId);
    if (p.seatIndex === null) throw new GameError('NOT_SEATED', 'Önce koltuğa oturun.');
    const { engine } = this.#tables.get(p.tableId);
    if (engine.phase === PHASES.WAITING_FOR_PLAYERS) engine.startBetting();
    const result = engine.placeBet(playerId, amount);
    this.#maybeCloseBetting(engine);
    return result;
  }

  /**
   * Oyuncu hamlesi (HIT/STAND/DOUBLE/SPLIT).
   * @param {string} playerId
   * @param {string} action
   * @returns {void}
   * @throws {GameError}
   */
  playerAction(playerId, action) {
    const p = this.#requirePlayer(playerId);
    this.#tables.get(p.tableId).engine.playerAction(playerId, action);
  }

  /**
   * Oyuncunun yasal hamleleri.
   * @param {string} playerId
   * @returns {string[]}
   */
  getLegalActions(playerId) {
    const p = this.#requirePlayer(playerId);
    return this.#tables.get(p.tableId).engine.getLegalActions(playerId);
  }

  /**
   * Oyuncuyu masadan tamamen çıkarır. Tur sürüyorsa tur sonunda çıkar ve
   * `playerLeft` olayı o zaman yayınlanır.
   * @param {string} playerId
   * @returns {{deferred:boolean, balance:(number|null)}} Anında ayrıldıysa son bakiye.
   * @throws {GameError}
   */
  leaveTable(playerId) {
    const p = this.#requirePlayer(playerId);
    if (p.seatIndex === null) {
      this.#players.delete(playerId);
      this.emit('playerLeft', { playerId, tableId: p.tableId, balance: p.wallet });
      return { deferred: false, balance: p.wallet };
    }
    p.leaving = true;
    const { deferred } = this.#tables.get(p.tableId).engine.standUp(playerId);
    this.#maybeCloseBetting(this.#tables.get(p.tableId).engine);
    if (deferred) return { deferred: true, balance: null };
    // Anında kalktıysa 'seatVacated' işleyicisi cüzdanı güncelleyip oyuncuyu zaten kaldırmıştır.
    return { deferred: false, balance: p.wallet };
  }

  // ---------------------------------------------------------------- Toplu ödeme raporu

  /**
   * Biriken PAYOUT raporlarını tek pakette `onPayoutBatch`'e iletir.
   * Paket, oyuncu başına birleştirilmiş net değişimleri (`deltas`) içerir; böylece
   * veritabanına tur/kart başına değil, paket başına tek yazma yapılır.
   * Başarısız olursa raporlar kuyruğun başına geri konur ve yeniden denenir.
   * @returns {Promise<Object|null>} Gönderilen paket veya gönderilecek rapor yoksa null.
   */
  async flushPayouts() {
    if (this.#flushTimer) {
      this.#opts.timers.clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (this.#pendingReports.length === 0) return null;

    const reports = this.#pendingReports;
    this.#pendingReports = [];
    const totals = new Map();
    for (const report of reports) {
      for (const r of report.results) totals.set(r.playerId, (totals.get(r.playerId) || 0) + r.net);
    }
    const batch = {
      batchId: randomUUID(),
      createdAt: Date.now(),
      reports,
      deltas: [...totals].filter(([, net]) => net !== 0).map(([playerId, net]) => ({ playerId, net })),
    };
    try {
      if (this.#opts.onPayoutBatch) await this.#opts.onPayoutBatch(batch);
      this.emit('payoutBatch', batch);
      return batch;
    } catch (err) {
      this.#pendingReports = [...reports, ...this.#pendingReports];
      this.emit('payoutError', err);
      this.#scheduleFlush(Math.max(this.#opts.payoutFlushMs, 5000));
      return null;
    }
  }

  /**
   * Tüm zamanlayıcıları durdurur ve bekleyen raporları son kez göndermeyi dener.
   * @returns {Promise<void>}
   */
  async shutdown() {
    for (const table of this.#tables.values()) {
      for (const name of Object.keys(table.timers)) this.#clearTimer(table, name);
    }
    await this.flushPayouts();
  }

  // ---------------------------------------------------------------- Özel

  /**
   * Motor olaylarını yönetici davranışlarına bağlar (zamanlayıcılar, yayın, rapor, koltuk boşalması).
   * @param {{engine:BlackjackEngine, timers:Object}} table
   */
  #wireEngine(table) {
    const { engine } = table;
    const tableId = engine.tableId;

    engine.on('stateChanged', ({ reason, state }) => {
      this.emit('tableState', { tableId, reason, state });
      // Oyuncu sayısı değişince (ikinci oyuncu oturdu / biri kalktı) bahis sayacını uyumlu tut.
      if (state.phase === PHASES.BETTING) this.#syncBettingTimer(table);
      if (state.phase === PHASES.PLAYER_TURNS) {
        if (reason === 'TURN_START' || reason === 'PLAYER_ACTION' || !table.timers.turn) this.#armTurnTimer(table);
      } else {
        this.#clearTimer(table, 'turn');
      }
    });

    engine.on('phaseChanged', ({ phase }) => {
      if (phase === PHASES.BETTING) {
        this.#syncBettingTimer(table);
      } else {
        this.#clearTimer(table, 'betting');
      }
      if (phase === PHASES.ROUND_END) {
        this.#startTimer(table, 'nextRound', this.#opts.roundEndDelayMs, () => {
          if (engine.phase === PHASES.ROUND_END) engine.startBetting();
        });
      } else {
        this.#clearTimer(table, 'nextRound');
      }
    });

    engine.on('payoutReport', (report) => this.#queueReport(report));
    engine.on('seatVacated', (e) => this.#onSeatVacated(e));
  }

  /**
   * Koltuk boşalınca bakiyeyi oyuncunun cüzdanına iade eder; ayrılıyorsa kaydı siler.
   * @param {{playerId:string, balance:number}} e
   */
  #onSeatVacated({ playerId, balance }) {
    const p = this.#players.get(playerId);
    if (!p) return;
    p.wallet += balance;
    p.seatIndex = null;
    // Koltuktan kalkınca çipler cüzdana döner: istemcinin gösterdiği bakiye güncellensin.
    this.emit('walletChanged', { playerId, tableId: p.tableId, wallet: p.wallet });
    if (p.leaving) {
      this.#players.delete(playerId);
      this.emit('playerLeft', { playerId, tableId: p.tableId, balance: p.wallet });
    }
  }

  /**
   * Bahis aşamasında herkes bahsini koyduysa (ve ayar açıksa) beklemeden kartları dağıtır.
   * @param {BlackjackEngine} engine
   */
  #maybeCloseBetting(engine) {
    if (this.#opts.autoCloseBetting && engine.phase === PHASES.BETTING && engine.allBetsPlaced()) {
      engine.closeBetting();
    }
  }

  /** Masada oturan oyuncu sayısı. */
  #seatedCount(table) {
    return table.engine.getPublicState().seats.filter(Boolean).length;
  }

  /**
   * Bahis süresi yalnızca 2+ oyuncu oturuyorsa işler. Tek oyuncu varken süre yok:
   * tüm bahisler alınınca el zaten başlar (autoCloseBetting).
   */
  #syncBettingTimer(table) {
    const { engine } = table;
    if (engine.phase !== PHASES.BETTING) return;
    if (this.#seatedCount(table) < 2) {
      this.#clearTimer(table, 'betting');
      return;
    }
    if (table.timers.betting) return; // zaten işliyor
    this.#startTimer(table, 'betting', this.#opts.bettingTimeMs, () => {
      if (engine.phase === PHASES.BETTING) engine.closeBetting();
    });
  }

  /**
   * Sırası gelen oyuncu için süre sayacı kurar; süre dolarsa otomatik STAND.
   * @param {{engine:BlackjackEngine, timers:Object}} table
   */
  #armTurnTimer(table) {
    const active = table.engine.getActiveTurn();
    // Masada tek oyuncu varsa süre işletilmez: kimseyi bekletmiyor, otomatik Stand da yapılmaz.
    const seated = table.engine.getPublicState().seats.filter(Boolean).length;
    if (!active || seated < 2) {
      this.#clearTimer(table, 'turn');
      return;
    }
    this.#startTimer(table, 'turn', this.#opts.turnTimeMs, () => {
      const cur = table.engine.getActiveTurn();
      if (cur && cur.playerId === active.playerId) table.engine.playerAction(cur.playerId, ACTIONS.STAND);
    });
  }

  /**
   * Adlandırılmış zamanlayıcı başlatır (öncekini iptal eder, süreci tutmaz, hataları yayınlar).
   * @param {{timers:Object}} table
   * @param {string} name
   * @param {number} ms
   * @param {Function} fn
   */
  #startTimer(table, name, ms, fn) {
    this.#clearTimer(table, name);
    const handle = this.#opts.timers.setTimeout(() => {
      table.timers[name] = null;
      try {
        fn();
      } catch (err) {
        this.emit('timerError', err);
      }
    }, ms);
    if (handle && typeof handle.unref === 'function') handle.unref();
    table.timers[name] = handle;
    // İstemci geri sayımı için bitiş zamanı (sunucu saatiyle).
    (table.deadlines ??= {})[name] = { endsAt: Date.now() + ms, durationMs: ms };
  }

  /**
   * Adlandırılmış zamanlayıcıyı iptal eder.
   * @param {{timers:Object}} table
   * @param {string} name
   */
  #clearTimer(table, name) {
    if (table.timers[name]) this.#opts.timers.clearTimeout(table.timers[name]);
    table.timers[name] = null;
    if (table.deadlines) delete table.deadlines[name];
  }

  /**
   * Yeni PAYOUT raporunu kuyruğa alır; `payoutFlushMs` 0 ise anında gönderir.
   * @param {Object} report
   */
  #queueReport(report) {
    this.#pendingReports.push(report);
    if (this.#opts.payoutFlushMs <= 0) this.flushPayouts();
    else this.#scheduleFlush(this.#opts.payoutFlushMs);
  }

  /**
   * Toplu gönderim zamanlayıcısını (yoksa) kurar.
   * @param {number} ms
   */
  #scheduleFlush(ms) {
    if (this.#flushTimer) return;
    this.#flushTimer = this.#opts.timers.setTimeout(() => {
      this.#flushTimer = null;
      this.flushPayouts();
    }, ms);
    if (this.#flushTimer && typeof this.#flushTimer.unref === 'function') this.#flushTimer.unref();
  }

  /**
   * @param {string} tableId
   * @returns {{engine:BlackjackEngine, timers:Object}}
   * @throws {GameError} TABLE_NOT_FOUND
   */
  #requireTable(tableId) {
    const table = this.#tables.get(tableId);
    if (!table) throw new GameError('TABLE_NOT_FOUND', 'Masa bulunamadı.');
    return table;
  }

  /**
   * @param {string} playerId
   * @returns {Object} Oyuncu kaydı.
   * @throws {GameError} PLAYER_NOT_FOUND
   */
  #requirePlayer(playerId) {
    const p = this.#players.get(playerId);
    if (!p) throw new GameError('PLAYER_NOT_FOUND', 'Oyuncu bir masaya katılmamış.');
    return p;
  }
  /**
   * Oyuncuyu bir masaya bağlar (henüz koltuğa oturtmaz).
   * @param {string} playerId
   * @param {string} tableId
   * @param {{ name?: string, wallet?: number, balance?: number }} [profile]
   * @returns {Object} Masanın herkese açık durumu.
   * @throws {GameError} TABLE_NOT_FOUND, ALREADY_JOINED
   */
  joinTable(playerId, tableId, profile = {}) {
    const table = this.#requireTable(tableId);
    const existing = this.#players.get(playerId);
    if (existing && existing.tableId !== tableId) {
      throw new GameError('ALREADY_JOINED', 'Oyuncu başka bir masada.');
    }
    if (!existing) {
      this.#players.set(playerId, {
        playerId,
        name: profile.name ?? playerId,
        wallet: Number(profile.wallet ?? profile.balance ?? 0),
        tableId,
        seatIndex: null,
        leaving: false,
      });
    }
    return table.engine.getPublicState();
  }
}

module.exports = { TableManager };
