'use strict';

/**
 * @file Kart değerleri, el hesaplama ve 6 desteli Shoe (Fisher-Yates karıştırma).
 */

const crypto = require('crypto');
const { GameError } = require('./constants');

const SUITS = Object.freeze(['S', 'H', 'D', 'C']);
const RANKS = Object.freeze(['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']);
const RANK_VALUES = Object.freeze({
  A: 11, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7,
  '8': 8, '9': 9, '10': 10, J: 10, Q: 10, K: 10,
});

/**
 * @typedef {Object} Card
 * @property {string} rank 'A','2'..'10','J','Q','K'
 * @property {string} suit 'S','H','D','C'
 */

/**
 * Varsayılan rastgele sayı üreticisi (kriptografik olarak güvenli).
 * Oyuncuların kart sırasını tahmin etmesini zorlaştırır.
 * @param {number} maxExclusive Üst sınır (dahil değil).
 * @returns {number} [0, maxExclusive) aralığında tam sayı.
 */
function defaultRng(maxExclusive) {
  return crypto.randomInt(maxExclusive);
}

/**
 * Diziyi yerinde Fisher-Yates algoritmasıyla karıştırır (yanlılık içermez).
 * @template T
 * @param {T[]} array Karıştırılacak dizi.
 * @param {(maxExclusive:number)=>number} rng [0, n) aralığında tam sayı üreten fonksiyon.
 * @returns {T[]} Aynı dizi (yerinde değiştirilmiş).
 */
function fisherYates(array, rng) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = rng(i + 1);
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

/**
 * Kartın Blackjack puan değerini döndürür (As = 11, resimliler = 10).
 * @param {Card} card
 * @returns {number}
 */
function cardValue(card) {
  return RANK_VALUES[card.rank];
}

/**
 * Bir eli değerlendirir. Gerekirse As'lar 11'den 1'e düşürülür.
 * @param {Card[]} cards
 * @returns {{total:number, soft:boolean, isBust:boolean}}
 *   `soft`: eli şu an 11 sayılan bir As içeriyorsa true.
 */
function evaluateHand(cards) {
  let total = 0;
  let aces = 0;
  for (const card of cards) {
    total += RANK_VALUES[card.rank];
    if (card.rank === 'A') aces++;
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces--;
  }
  return { total, soft: aces > 0, isBust: total > 21 };
}

/**
 * Doğal blackjack mı? (İlk iki kart = 21 ve el split'ten gelmiyor.)
 * @param {Card[]} cards
 * @param {boolean} [fromSplit=false] El split sonucu oluştuysa true.
 * @returns {boolean}
 */
function isNaturalBlackjack(cards, fromSplit = false) {
  return !fromSplit && cards.length === 2 && evaluateHand(cards).total === 21;
}

/**
 * Kartın istemciye gönderilebilir görünümü.
 * @param {Card} card
 * @returns {{rank:string, suit:string, hidden:boolean}}
 */
function cardView(card) {
  return { rank: card.rank, suit: card.suit, hidden: false };
}

/**
 * Çok desteli kart ayakkabısı (shoe).
 * Penetrasyon eşiğine (varsayılan %75) ulaşıldığında `needsShuffle()` true döner;
 * motor bunu bir sonraki tur başında kontrol edip `reset()` çağırır.
 */
class Shoe {
  #cards = [];
  #initialSize = 0;
  #forceShuffle = false;
  #numDecks;
  #penetration;
  #rng;

  /**
   * @param {Object} [options]
   * @param {number} [options.numDecks=6] Deste sayısı.
   * @param {number} [options.penetration=0.75] Karıştırma eşiği (0-1].
   * @param {(maxExclusive:number)=>number} [options.rng] Test için enjekte edilebilir RNG.
   */
  constructor({ numDecks = 6, penetration = 0.75, rng = defaultRng } = {}) {
    if (!Number.isInteger(numDecks) || numDecks < 1 || numDecks > 8) {
      throw new GameError('INVALID_CONFIG', 'numDecks 1-8 arasında tam sayı olmalı.');
    }
    if (!(penetration > 0 && penetration <= 1)) {
      throw new GameError('INVALID_CONFIG', 'penetration (0, 1] aralığında olmalı.');
    }
    this.#numDecks = numDecks;
    this.#penetration = penetration;
    this.#rng = rng;
    this.reset();
  }

  /**
   * Shoe'yu tam dolu desteyle yeniden kurar ve Fisher-Yates ile karıştırır.
   * @param {Card[]} [excluded=[]] Masada oynanmakta olan kartlar; yeni shoe'dan çıkarılır
   *   (tur ortasında shoe biterse kartların kopyalanmasını önler).
   * @returns {void}
   */
  reset(excluded = []) {
    const cards = [];
    for (let d = 0; d < this.#numDecks; d++) {
      for (const suit of SUITS) {
        for (const rank of RANKS) cards.push(Object.freeze({ rank, suit }));
      }
    }
    for (const ex of excluded) {
      const idx = cards.findIndex((c) => c.rank === ex.rank && c.suit === ex.suit);
      if (idx >= 0) cards.splice(idx, 1);
    }
    fisherYates(cards, this.#rng);
    this.#cards = cards;
    this.#initialSize = cards.length;
    this.#forceShuffle = excluded.length > 0; // acil durum shoe'su tur sonunda tekrar karılır
  }

  /**
   * Üstteki kartı çeker.
   * @returns {Card}
   * @throws {GameError} Shoe boşsa.
   */
  draw() {
    if (this.#cards.length === 0) throw new GameError('SHOE_EMPTY', 'Shoe boş.');
    return this.#cards.pop();
  }

  /**
   * Kalan kart sayısı.
   * @returns {number}
   */
  get remaining() {
    return this.#cards.length;
  }

  /**
   * Penetrasyon eşiği aşıldı mı?
   * @returns {boolean}
   */
  needsShuffle() {
    if (this.#forceShuffle) return true;
    const dealt = this.#initialSize - this.#cards.length;
    return dealt / this.#initialSize >= this.#penetration;
  }
}

module.exports = {
  SUITS, RANKS, RANK_VALUES,
  Shoe, fisherYates, defaultRng,
  cardValue, evaluateHand, isNaturalBlackjack, cardView,
};
