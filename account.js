'use strict';

/**
 * @file account.js
 * Hesap katmanı: Supabase token doğrulama, görünen ad türetme ve günlük ödül servisi.
 * Saf mantık; soket/Express bilmez. `supabase-schema.sql` ile birlikte çalışır.
 */

/** Doğrulama hatası: `message` istemcinin beklediği kodlardır (INVALID_TOKEN, AUTH_REQUIRED, AUTH_UNAVAILABLE). */
class AuthError extends Error {
  constructor(code) {
    super(code);
    this.name = 'AuthError';
    this.code = code;
  }
}

/** Ödül servisi hatası (veritabanı yanıt vermedi vb.). */
class RewardError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'RewardError';
    this.cause = cause;
  }
}

/**
 * Kullanıcıdan masada görünecek adı türetir (en çok 24 karakter, kontrol karakteri yok).
 * Sıra: Google/profil adı -> e-posta başı -> "Misafir-xxxx".
 * @param {{id?:string, email?:string, user_metadata?:Record<string,any>}} user
 * @returns {string}
 */
function deriveDisplayName(user) {
  const meta = (user && user.user_metadata) || {};
  const emailName = typeof user?.email === 'string' ? user.email.split('@')[0] : '';
  const raw = [meta.display_name, meta.full_name, meta.name, emailName].find((v) => typeof v === 'string' && v.trim());
  // eslint-disable-next-line no-control-regex
  const clean = String(raw || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
  return clean || `Misafir-${String(user?.id || '').replace(/-/g, '').slice(0, 4)}`;
}

/**
 * Supabase erişim token'ını doğrulayan fonksiyon üretir.
 * @param {() => import('@supabase/supabase-js').SupabaseClient} getSupabase
 * @returns {(token: unknown) => Promise<{id:string, name:string, isGuest:boolean}>}
 * @throws {AuthError} AUTH_REQUIRED (token yok), INVALID_TOKEN (geçersiz/süresi dolmuş), AUTH_UNAVAILABLE (Supabase'e ulaşılamadı)
 */
function createTokenVerifier(getSupabase) {
  return async function verifyToken(token) {
    if (typeof token !== 'string' || token.length < 10 || token.length > 4096) throw new AuthError('AUTH_REQUIRED');
    let result;
    try {
      result = await getSupabase().auth.getUser(token);
    } catch {
      throw new AuthError('AUTH_UNAVAILABLE');
    }
    const { data, error } = result;
    if (error || !data?.user) {
      // 4xx: token reddedildi. Ağ/5xx: doğrulama yapılamadı (kullanıcıyı çıkış yaptırmayız).
      const rejected = error && typeof error.status === 'number' && error.status >= 400 && error.status < 500;
      throw new AuthError(rejected || !error ? 'INVALID_TOKEN' : 'AUTH_UNAVAILABLE');
    }
    const user = data.user;
    return { id: String(user.id), name: deriveDisplayName(user), isGuest: user.is_anonymous === true };
  };
}

/**
 * Bakiye ve günlük ödül işlemleri; veritabanına yalnızca `rpc(name, args)` üzerinden dokunur.
 * @param {(name: string, args: Record<string, unknown>) => Promise<{data:any, error:any}>} rpc
 */
function createAccountService(rpc) {
  async function call(name, playerId) {
    let res;
    try {
      res = await rpc(name, { p_player_id: playerId });
    } catch (err) {
      throw new RewardError(`${name} çağrısı başarısız.`, err);
    }
    if (res.error) throw new RewardError(`${name} başarısız: ${res.error.message || res.error}`, res.error);
    return res.data;
  }
  return {
    /** Oyuncu satırı yoksa açar; güncel bakiyeyi döndürür. */
    async ensureBalance(playerId) {
      const v = Number(await call('ensure_player_balance', playerId));
      if (!Number.isFinite(v)) throw new RewardError('Geçersiz bakiye.');
      return v;
    },
    /** @returns {Promise<{status:string, claims?:number, next_day?:number, next_amount?:number, reset_at?:string}>} */
    async rewardStatus(playerId) {
      const d = await call('get_daily_reward_status', playerId);
      if (!d || typeof d !== 'object') throw new RewardError('Geçersiz ödül yanıtı.');
      return d;
    },
    /** @returns {Promise<{status:string, day?:number, amount?:number, completed?:boolean, reset_at?:string}>} */
    async claimReward(playerId) {
      const d = await call('claim_daily_reward', playerId);
      if (!d || typeof d !== 'object') throw new RewardError('Geçersiz ödül yanıtı.');
      return d;
    },
  };
}

module.exports = { AuthError, RewardError, deriveDisplayName, createTokenVerifier, createAccountService };
