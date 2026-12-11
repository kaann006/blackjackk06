'use strict';

/**
 * @file supabase-payout.js
 * Masa bazlı net bakiye farklarını (payout deltas) Supabase'e yazan modül.
 *
 * Beklenen SQL fonksiyonu (örnek, kendi şemanıza göre uyarlayın):
 *
 *   create or replace function apply_payout_deltas(p_deltas jsonb)
 *   returns void language plpgsql security definer as $$
 *   begin
 *     update player_balances b
 *        set balance = b.balance + (d->>'delta')::numeric
 *       from jsonb_array_elements(p_deltas) d
 *      where b.player_id = d->>'player_id';
 *   end $$;
 *
 * `p_deltas` şu biçimde gönderilir: [{ "player_id": "abc", "delta": -50 }, ...]
 *
 * Ortam değişkenleri:
 *   SUPABASE_URL                (zorunlu)
 *   SUPABASE_SERVICE_ROLE_KEY   (zorunlu)
 *   SUPABASE_BALANCE_TABLE      (opsiyonel, varsayılan: player_balances)
 *   SUPABASE_BALANCE_COLUMN     (opsiyonel, varsayılan: balance)
 *   SUPABASE_PLAYER_ID_COLUMN   (opsiyonel, varsayılan: player_id)
 */

const { createClient } = require('@supabase/supabase-js');

const RPC_NAME = 'apply_payout_deltas';
const MAX_DELAY_MS = 10_000;
const TEST_FALLBACK_BALANCE = 1000;

/** Bakiye okuma için tablo/sütun adları (env ile değiştirilebilir). */
const BALANCE_SOURCE = Object.freeze({
  table: process.env.SUPABASE_BALANCE_TABLE || 'player_balances',
  balanceColumn: process.env.SUPABASE_BALANCE_COLUMN || 'balance',
  idColumn: process.env.SUPABASE_PLAYER_ID_COLUMN || 'player_id',
});

/**
 * Ödeme yazımı tüm denemelere rağmen başarısız olduğunda fırlatılır.
 * `cause` alanı son hatayı, `deltas` alanı yazılamayan farkları taşır.
 */
class PayoutError extends Error {
  /**
   * @param {string} message
   * @param {{ cause?: unknown, deltas?: PayoutDelta[], attempts?: number }} [meta]
   */
  constructor(message, meta = {}) {
    super(message);
    this.name = 'PayoutError';
    this.cause = meta.cause;
    this.deltas = meta.deltas;
    this.attempts = meta.attempts;
  }
}

/**
 * @typedef {{ player_id: string, delta: number }} PayoutDelta
 */

/** @type {import('@supabase/supabase-js').SupabaseClient | null} */
let client = null;

/**
 * Tekil Supabase istemcisini döndürür. Gerekli ortam değişkenleri eksikse
 * açık bir hata fırlatır.
 * @returns {import('@supabase/supabase-js').SupabaseClient}
 */
function getSupabase() {
  if (client) return client;

  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const missing = [];
  if (!url) missing.push('SUPABASE_URL');
  if (!key) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (missing.length > 0) {
    throw new Error(
      `[supabase-payout] Eksik ortam değişkeni: ${missing.join(', ')}. ` +
        '.env dosyanızı veya ortam ayarlarınızı kontrol edin.'
    );
  }

  console.log(`[supabase-payout] Bağlanılan proje: ${safeHost(url)} | Anahtar: ${describeKey(key)}`);

  client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return client;
}

/**
 * Teşhis için: URL'nin yalnızca sunucu adını döndürür.
 * @param {string} url
 * @returns {string}
 */
function safeHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'geçersiz URL';
  }
}

/**
 * Teşhis için: anahtarın TÜRÜNÜ söyler, anahtarın kendisini asla yazmaz.
 * @param {string} key
 * @returns {string}
 */
function describeKey(key) {
  if (key.startsWith('sb_secret_')) return 'sb_secret (gizli anahtar, doğru)';
  if (key.startsWith('sb_publishable_')) return 'sb_publishable (HERKESE AÇIK anahtar, YANLIŞ: gizli anahtar girin)';
  try {
    const payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8'));
    const ok = payload.role === 'service_role';
    return `JWT rolü: ${payload.role}${ok ? ' (doğru)' : ' (YANLIŞ: service_role olmalı)'} | proje: ${payload.ref ?? '?'}`;
  } catch {
    return 'tanınmayan biçim (kopyalarken eksik/fazla karakter olabilir)';
  }
}

/**
 * Farklı biçimlerdeki delta girdisini `[{ player_id, delta }]` biçimine çevirir.
 * Desteklenen girdiler:
 *  - `[{ playerId | player_id | id, delta | amount | net }]`
 *  - `[[playerId, delta], ...]`
 *  - `Map<playerId, delta>` ve `{ [playerId]: delta }`
 * Aynı oyuncunun farkları toplanır, sıfır olanlar atılır.
 *
 * @param {unknown} input
 * @returns {PayoutDelta[]}
 */
function normalizeDeltas(input) {
  /** @type {Array<[unknown, unknown]>} */
  let pairs;

  if (input instanceof Map) {
    pairs = [...input.entries()];
  } else if (Array.isArray(input)) {
    pairs = input.map((item) => {
      if (Array.isArray(item)) return [item[0], item[1]];
      if (item && typeof item === 'object') {
        const id = item.playerId ?? item.player_id ?? item.id;
        const amount = item.delta ?? item.amount ?? item.net;
        return [id, amount];
      }
      throw new TypeError('[supabase-payout] Geçersiz delta kaydı.');
    });
  } else if (input && typeof input === 'object') {
    pairs = Object.entries(input);
  } else {
    throw new TypeError('[supabase-payout] `deltas` dizi, Map veya nesne olmalıdır.');
  }

  /** @type {Map<string, number>} */
  const totals = new Map();
  for (const [rawId, rawDelta] of pairs) {
    if (rawId === undefined || rawId === null || String(rawId) === '') {
      throw new TypeError('[supabase-payout] Delta kaydında oyuncu kimliği yok.');
    }
    const delta = Number(rawDelta);
    if (!Number.isFinite(delta)) {
      throw new TypeError(`[supabase-payout] Geçersiz delta değeri (oyuncu: ${rawId}).`);
    }
    const id = String(rawId);
    totals.set(id, (totals.get(id) ?? 0) + delta);
  }

  return [...totals.entries()]
    .filter(([, delta]) => delta !== 0)
    .map(([player_id, delta]) => ({ player_id, delta }));
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Üstel geri çekilme süresi: baseDelayMs * 2^attempt (+ %20'ye kadar jitter).
 * @param {number} attempt 0 tabanlı yeniden deneme sırası
 * @param {number} baseDelayMs
 * @returns {number}
 */
function backoffDelay(attempt, baseDelayMs) {
  const exp = Math.min(baseDelayMs * 2 ** attempt, MAX_DELAY_MS);
  return Math.round(exp + Math.random() * exp * 0.2);
}

/**
 * `TableManager`'ın `onPayoutBatch` geri çağrımına doğrudan verilebilecek
 * bir işleyici üretir.
 *
 * İşleyici şu çağrı biçimlerini kabul eder:
 *  - `handler(deltas)`
 *  - `handler({ tableId, deltas })`
 *
 * @param {{ maxRetries?: number, baseDelayMs?: number }} [options]
 * @returns {(batch: unknown) => Promise<{ applied: number }>}
 * @throws {Error} Ortam değişkenleri eksikse (fail-fast, oluşturma anında).
 */
function createPayoutHandler({ maxRetries = 3, baseDelayMs = 500 } = {}) {
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError('[supabase-payout] maxRetries 0 veya daha büyük bir tam sayı olmalıdır.');
  }
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RangeError('[supabase-payout] baseDelayMs negatif olamaz.');
  }

  const supabase = getSupabase(); // eksik env'de burada hata verir

  return async function handlePayoutBatch(batch) {
    const rawDeltas =
      batch && typeof batch === 'object' && !Array.isArray(batch) && !(batch instanceof Map) && 'deltas' in batch
        ? batch.deltas
        : batch;
    const tableId = batch && typeof batch === 'object' ? batch.tableId : undefined;

    const deltas = normalizeDeltas(rawDeltas);
    if (deltas.length === 0) return { applied: 0 };

    const totalAttempts = maxRetries + 1;
    let lastError;

    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      try {
        const { error } = await supabase.rpc(RPC_NAME, { p_deltas: deltas });
        if (!error) return { applied: deltas.length };
        lastError = error;
      } catch (err) {
        lastError = err; // ağ hataları vb.
      }

      if (attempt < totalAttempts - 1) {
        const wait = backoffDelay(attempt, baseDelayMs);
        console.warn(
          `[supabase-payout] ${RPC_NAME} başarısız (deneme ${attempt + 1}/${totalAttempts}` +
            `${tableId ? `, masa: ${tableId}` : ''}). ${wait} ms sonra tekrar denenecek.`,
          lastError?.message ?? lastError
        );
        await sleep(wait);
      }
    }

    throw new PayoutError(
      `${RPC_NAME} ${totalAttempts} denemeden sonra başarısız oldu: ${lastError?.message ?? lastError}`,
      { cause: lastError, deltas, attempts: totalAttempts }
    );
  };
}

/**
 * Oyuncunun güncel bakiyesini okur.
 *
 * Kayıt yoksa `fallback` değeri döner. Varsayılan `fallback`, üretimde
 * (NODE_ENV=production) `null`, diğer ortamlarda 1000'dir. `null` iken kayıt
 * bulunamazsa hata fırlatılır; böylece üretimde bilinmeyen oyunculara
 * yanlışlıkla bakiye verilmez.
 *
 * @param {string} playerId
 * @param {{ fallback?: number | null }} [options]
 * @returns {Promise<number>}
 */
async function getPlayerBalance(playerId, options = {}) {
  if (typeof playerId !== 'string' || playerId === '') {
    throw new TypeError('[supabase-payout] playerId boş olmayan bir string olmalıdır.');
  }
  // Kayıt yoksa verilecek bakiye: önce çağrıdaki `fallback`, sonra NEW_PLAYER_BALANCE
  // ortam değişkeni; ikisi de yoksa üretimde hata, geliştirmede 1000.
  // NOT: apply_payout_deltas SQL fonksiyonu yeni kayıtları 1000 ile açar; farklı bir
  // başlangıç bakiyesi kullanacaksanız o fonksiyondaki 1000 değerlerini de değiştirin.
  const envStart = Number(process.env.NEW_PLAYER_BALANCE);
  const fallback =
    options.fallback !== undefined
      ? options.fallback
      : process.env.NEW_PLAYER_BALANCE !== undefined && Number.isFinite(envStart) && envStart >= 0
        ? Math.floor(envStart)
        : process.env.NODE_ENV === 'production'
          ? null
          : TEST_FALLBACK_BALANCE;

  const { table, balanceColumn, idColumn } = BALANCE_SOURCE;
  const { data, error } = await getSupabase()
    .from(table)
    .select(balanceColumn)
    .eq(idColumn, playerId)
    .maybeSingle();

  if (error) {
    const hint = /permission denied/i.test(error.message)
      ? ' | İpucu: SUPABASE_SERVICE_ROLE_KEY yanlış olabilir (gizli service_role/secret anahtarı gerekir) ya da SUPABASE_URL başka bir projeyi gösteriyor.'
      : '';
    throw new Error(`[supabase-payout] Bakiye okunamadı (${playerId}): ${error.message}${hint}`);
  }

  if (!data) {
    if (fallback === null) {
      throw new Error(`[supabase-payout] Oyuncu kaydı bulunamadı: ${playerId}`);
    }
    return fallback;
  }

  const balance = Number(data[balanceColumn]);
  if (!Number.isFinite(balance)) {
    throw new Error(`[supabase-payout] Geçersiz bakiye değeri (${playerId}).`);
  }
  return balance;
}

module.exports = {
  createPayoutHandler,
  getPlayerBalance,
  normalizeDeltas,
  PayoutError,
};
