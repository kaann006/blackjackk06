'use strict';

/**
 * @file Blackjack platformunun ortak sabitleri ve hata sınıfı.
 * Bu dosya hiçbir bağımlılığa sahip değildir.
 */

/** Bir masadaki en fazla koltuk sayısı. */
const MAX_SEATS = 5;

/**
 * Masa durum makinesinin aşamaları.
 * Akış: WAITING_FOR_PLAYERS -> BETTING -> DEALING -> PLAYER_TURNS
 *       -> DEALER_TURN -> PAYOUT -> ROUND_END
 * @readonly
 * @enum {string}
 */
const PHASES = Object.freeze({
  WAITING_FOR_PLAYERS: 'WAITING_FOR_PLAYERS',
  BETTING: 'BETTING',
  DEALING: 'DEALING',
  PLAYER_TURNS: 'PLAYER_TURNS',
  DEALER_TURN: 'DEALER_TURN',
  PAYOUT: 'PAYOUT',
  ROUND_END: 'ROUND_END',
});

/**
 * Oyuncunun sırası geldiğinde yapabileceği hamleler.
 * @readonly
 * @enum {string}
 */
const ACTIONS = Object.freeze({
  HIT: 'HIT',
  STAND: 'STAND',
  DOUBLE: 'DOUBLE',
  SPLIT: 'SPLIT',
});

/**
 * Bir elin tur sonundaki sonucu.
 * @readonly
 * @enum {string}
 */
const HAND_RESULTS = Object.freeze({
  BLACKJACK: 'BLACKJACK', // doğal blackjack, 3:2
  WIN: 'WIN', // 1:1
  PUSH: 'PUSH', // beraberlik, bahis iade
  LOSE: 'LOSE',
  BUST: 'BUST', // 21'i aşma
});

/**
 * Oyun kuralı ihlallerinde fırlatılan, makine tarafından okunabilir kodlu hata.
 * Taşıma katmanı (WebSocket vb.) `code` alanını istemciye iletebilir.
 */
class GameError extends Error {
  /**
   * @param {string} code Örn. 'INVALID_PHASE', 'NOT_YOUR_TURN', 'INVALID_BET'.
   * @param {string} message İnsan tarafından okunabilir açıklama.
   */
  constructor(code, message) {
    super(message);
    this.name = 'GameError';
    this.code = code;
  }
}

module.exports = { MAX_SEATS, PHASES, ACTIONS, HAND_RESULTS, GameError };
