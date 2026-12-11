'use strict';

/**
 * @file supabase-auth.js
 * Supabase token doğrulama ve günlük ödül işlemleri.
 *
 * server.js bu modülden şunları bekler:
 *   verifyAccessToken(token)      -> { id, name, isGuest } | null
 *   getDailyRewardStatus(userId)  -> { status, ... }
 *   claimDailyReward(userId)      -> { status, ... }
 *
 * Ödül mantığı (7 gün, gün n = 500 * n, günlük sıfırlama Türkiye saatiyle gece yarısı)
 * tamamen SQL tarafındadır (supabase-schema.sql), böylece çift tıklama / çoklu sekme
 * ile aynı gün iki kez ödül alınamaz.
 */

const { createClient } = require('@supabase/supabase-js');

/** @type {import('@supabase/supabase-js').SupabaseClient | null} */
let client = null;

/**
 * Bu modülün kendi Supabase istemcisi (supabase-payout.js'in sürümünden bağımsız).
 * Gizli service_role anahtarıyla çalışır; yalnızca sunucuda kullanılır.
 */
function getSupabase() {
  if (client) return client;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error('Render ortam değişkenleri eksik: SUPABASE_URL veya SUPABASE_SERVICE_ROLE_KEY');
  }
  client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return client;
}

/**
 * @param {string} token Supabase access token (JWT)
 * @returns {Promise<{ id: string, name: string, isGuest: boolean } | null>}
 */
async function verifyAccessToken(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 4096) return null;

  const { data, error } = await getSupabase().auth.getUser(token);
  if (error || !data || !data.user) return null;

  const user = data.user;
  const meta = user.user_metadata || {};
  const isGuest = user.is_anonymous === true;

  let name = meta.full_name || meta.name || meta.user_name || '';
  if (!name && user.email) name = user.email.split('@')[0];
  if (!name) name = `Misafir-${user.id.slice(0, 4)}`;
  name = String(name).trim().slice(0, 24) || `Oyuncu-${user.id.slice(0, 4)}`;

  return { id: user.id, name, isGuest };
}

/**
 * @param {string} userId
 * @param {'get_daily_reward_status' | 'claim_daily_reward'} fn
 */
async function callRewardRpc(userId, fn) {
  if (typeof userId !== 'string' || userId === '') {
    throw new TypeError('[supabase-auth] userId boş olmayan bir string olmalıdır.');
  }
  const { data, error } = await getSupabase().rpc(fn, { p_user: userId });
  if (error) throw new Error(`[supabase-auth] ${fn} başarısız: ${error.message}`);
  if (!data || typeof data !== 'object') throw new Error(`[supabase-auth] ${fn} geçersiz yanıt döndürdü.`);
  return data;
}

/** @param {string} userId */
function getDailyRewardStatus(userId) {
  return callRewardRpc(userId, 'get_daily_reward_status');
}

/** @param {string} userId */
function claimDailyReward(userId) {
  return callRewardRpc(userId, 'claim_daily_reward');
}

module.exports = { verifyAccessToken, getDailyRewardStatus, claimDailyReward };
