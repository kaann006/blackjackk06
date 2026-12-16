'use strict';

/**
 * Yönetici paneli (/admin): oturum, yetki, REST API, canlı bildirim ve ceza uygulaması.
 *
 * Güvenlik özeti
 *  - Oyuncu oturumundan AYRI, sunucu tarafında tutulan opak oturum çerezi (HttpOnly, SameSite=Strict, Path=/admin).
 *  - Her istekte rol veritabanından (kısa önbellekle) yeniden doğrulanır; yetki SQL fonksiyonlarında da denetlenir.
 *  - Durum değiştiren isteklerde: CSRF belirteci (X-Admin-CSRF) + Origin denetimi.
 *  - Kritik işlemler (kalıcı ban, rol değişimi, bakım modu) için: onay (confirm:true) + yakın zamanda şifre ile yeniden doğrulama.
 *  - "owner" rolü yalnızca ADMIN_OWNER_IDS / ADMIN_OWNER_EMAILS ortam değişkeninden gelir; panelden owner atanamaz.
 *  - Admin şifresi/anahtarı istemciye gönderilmez; kayıt/giriş formu yoktur (hesap Supabase'te zaten açılmış olmalı).
 */

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const ROLE_RANK = { moderator: 1, admin: 2, owner: 3 };
const IDLE_MS = 30 * 60_000;
const ABSOLUTE_MS = 8 * 3600_000;
const REAUTH_MS = 5 * 60_000;
const STAFF_CACHE_MS = 5_000;
const COOKIE = 'bj_admin';
const PLAYER_ID_RE = /^[A-Za-z0-9_\-:.]{1,80}$/;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

const SQL_STATUS = {
  forbidden: [403, 'Bu işlem için yetkiniz yok.'],
  forbidden_target: [403, 'Eşit ya da daha yüksek yetkili hesaplara bu işlem uygulanamaz.'],
  self: [400, 'Kendi hesabınıza bu işlem uygulanamaz.'],
  not_found: [404, 'Kayıt bulunamadı.'],
  bad_state: [409, 'Kaydın durumu bu işleme uygun değil.'],
  note_required: [400, 'Bir not yazmalısınız (en az 3 karakter).'],
  reason_required: [400, 'Gerekçe zorunludur (en az 3 karakter).'],
  duration_required: [400, 'Süre zorunludur.'],
  duration_limit: [400, 'Süre izin verilen sınırı aşıyor (moderatör en çok 7 gün, en çok 1 yıl).'],
  already_active: [409, 'Bu kullanıcıda bu türde aktif bir ceza zaten var.'],
  not_active: [409, 'Bu ceza artık aktif değil.'],
  taken_by_other: [409, 'Bu şikâyeti başka bir yetkili inceliyor.'],
  invalid_role: [400, 'Geçersiz rol.'],
  bad_action: [400, 'Geçersiz işlem.'],
  bad_kind: [400, 'Geçersiz ceza türü.'],
  bad_key: [400, 'Geçersiz ayar.'],
  bad_type: [400, 'Geçersiz tür.'],
  already: [409, 'Zaten bu durumda.'],
  amount_invalid: [400, 'Tutar 1 ile 1.000.000 arasında olmalı (düzeltme için eksi değer).'],
  not_flagged: [409, 'Kullanıcı incelemede değil.'],
};

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const eqSafe = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const csv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function jwtIat(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return Number.isFinite(p.iat) ? p.iat * 1000 : 0;
  } catch { return 0; }
}

/**
 * @param {object} deps
 * @param {import('express').Express} deps.app
 * @param {import('socket.io').Server} deps.io
 * @param {Function} deps.rpc                (name,args) => {data,error}
 * @param {Map} deps.activeSessions          playerId -> oyuncu soketi
 * @param {() => object[]} deps.listTables
 * @param {(playerId:string) => Promise<void>} deps.detachPlayer   oyuncuyu masadan al
 * @param {Function} [deps.verifyAdminToken] (token) => {id,email,emailVerified,name,isGuest}   (varsayılan: Supabase)
 * @param {Function} [deps.verifyPassword]   (email,password) => token   (yeniden doğrulama; varsayılan: Supabase)
 * @param {object} [deps.env]
 */
function createAdmin(deps) {
  const { app, io, rpc, activeSessions, listTables, detachPlayer } = deps;
  const env = deps.env || process.env;
  const logger = deps.logger || console;
  const prod = env.NODE_ENV === 'production';
  const ownerIds = new Set(csv(env.ADMIN_OWNER_IDS));
  const ownerEmails = new Set(csv(env.ADMIN_OWNER_EMAILS).map((s) => s.toLowerCase()));
  const supabaseUrl = env.SUPABASE_URL || null;
  const anonKey = env.SUPABASE_ANON_KEY || null;
  const publicDir = deps.publicDir || __dirname;

  /* ------------------------------ DB çağrısı ------------------------------ */
  const isMissingFn = (err) => !!err && (err.code === 'PGRST202' || err.code === '42883' || err.code === '42P01'
    || /could not find the function|does not exist/i.test(String(err.message || '')));
  let missingWarned = false;

  async function db(name, args) {
    let res;
    try { res = await rpc(name, args); } catch (err) { res = { data: null, error: err }; }
    if (res && !res.error) return res.data;
    const err = res?.error ?? new Error('Boş yanıt');
    if (isMissingFn(err)) {
      if (!missingWarned) { missingWarned = true; logger.warn('[admin] supabase-admin.sql çalıştırılmamış görünüyor; yönetici paneli kapalı.'); }
      throw new ApiError(503, 'ADMIN_SQL_MISSING', 'Yönetici paneli veritabanı kurulumu eksik (supabase-admin.sql çalıştırılmalı).');
    }
    logger.error(`[admin] ${name} hatası:`, err.message || err);
    recordError('db', `${name}: ${err.message || err}`);
    throw new ApiError(502, 'DB_ERROR', 'Veritabanı hatası, lütfen tekrar deneyin.');
  }

  // Sonucu {status:'ok'|...} döndüren yazma fonksiyonları için: ok değilse ApiError.
  async function dbAct(name, args) {
    const out = await db(name, args);
    if (out?.status !== 'ok') {
      const [code, msg] = SQL_STATUS[out?.status] || [400, 'İşlem yapılamadı.'];
      throw new ApiError(code, String(out?.status || 'failed').toUpperCase(), msg);
    }
    return out;
  }

  /* --------------------------- Hata günlüğü (bellek) ---------------------- */
  const errors = [];
  function recordError(kind, message) {
    errors.unshift({ at: new Date().toISOString(), kind, message: String(message).slice(0, 300) });
    if (errors.length > 50) errors.pop();
  }

  /* ------------------------ Ceza / bakım / duyuru önbelleği ---------------- */
  const sanctionCache = new Map(); // playerId -> { at, active:{mute?,ban?,suspend?} }
  const SANCTION_TTL = 60_000;
  let settings = { maintenance: { on: false, message: '' }, announcement: null };

  const alive = (s) => s && (!s.until || new Date(s.until).getTime() > Date.now());

  async function loadSanctions(playerId, { force = false } = {}) {
    const c = sanctionCache.get(playerId);
    if (c && !force && Date.now() - c.at < SANCTION_TTL) return c.active;
    try {
      const res = await rpc('admin_active_sanctions', { p_player_id: playerId });
      if (res?.error) throw res.error;
      const active = res?.data || {};
      sanctionCache.set(playerId, { at: Date.now(), active });
      return active;
    } catch (err) {
      // Kurulum eksik ya da DB hatası: oyuncuyu kilitlememek için açık bırakılır (sunucu günlüğüne yazılır).
      if (!isMissingFn(err)) { logger.error('[admin] ceza sorgusu hatası:', err.message || err); recordError('db', `admin_active_sanctions: ${err.message || err}`); }
      return c ? c.active : {};
    }
  }

  async function loadSettings() {
    try {
      const res = await rpc('admin_get_settings', {});
      if (res?.error) throw res.error;
      const d = res.data || {};
      settings = { maintenance: d.maintenance || { on: false, message: '' }, announcement: d.announcement || null };
    } catch (err) {
      if (!isMissingFn(err)) recordError('db', `admin_get_settings: ${err.message || err}`);
    }
  }

  function publicAnnouncement() {
    const a = settings.announcement;
    if (!a || !a.active || !a.text) return null;
    if (a.ends_at && new Date(a.ends_at).getTime() < Date.now()) return null;
    return { id: String(a.id || ''), text: String(a.text).slice(0, 300), level: a.level === 'warn' ? 'warn' : 'info' };
  }

  /** İstemciye /config ile giden herkese açık durum. */
  function publicState() {
    return {
      maintenance: settings.maintenance?.on ? { on: true, message: String(settings.maintenance.message || 'Site bakımda.').slice(0, 200) } : { on: false },
      announcement: publicAnnouncement(),
    };
  }

  /* ------------------------------ Oyuncu tarafı ---------------------------- */
  async function isStaffId(playerId) {
    try {
      const res = await rpc('admin_get_staff', { p_player_id: playerId });
      const s = res?.data;
      return !!(s && !s.disabled);
    } catch { return false; }
  }

  /** Bağlantı kurulurken çağrılır; engelli ya da bakım varsa Error fırlatır (message = kod, data = ayrıntı). */
  async function checkConnect(user) {
    if (!user || user.isGuest) {
      if (settings.maintenance?.on) throw Object.assign(new Error('MAINTENANCE'), { data: { message: publicState().maintenance.message } });
      return;
    }
    if (settings.maintenance?.on && !(await isStaffId(user.id))) {
      throw Object.assign(new Error('MAINTENANCE'), { data: { message: publicState().maintenance.message } });
    }
    const act = await loadSanctions(user.id, { force: true });
    const ban = alive(act.ban) ? act.ban : alive(act.suspend) ? act.suspend : null;
    if (ban) {
      throw Object.assign(new Error('ACCOUNT_BANNED'), {
        data: { kind: act.ban ? 'ban' : 'suspend', until: ban.until || null, reason: ban.reason || '' },
      });
    }
  }

  /** Sohbet denetimi için eşzamanlı (önbellekten) susturma bilgisi. */
  function muteInfo(playerId) {
    const m = sanctionCache.get(playerId)?.active?.mute;
    return alive(m) ? m : null;
  }

  /** Aktif ceza durumunu çevrimiçi oyuncuya uygular: ban/uzaklaştırma = bağlantıyı kes, susturma = bilgi ver. */
  async function enforceOnline(playerId, kind, info) {
    const sock = activeSessions.get(playerId);
    if (!sock) return;
    sock.emit('account_sanction', { kind, until: info?.until || null, reason: info?.reason || '' });
    if (kind === 'ban' || kind === 'suspend') {
      try { await detachPlayer(sock); } catch (err) { logger.error('[admin] oyuncu masadan alınamadı:', err.message || err); }
      sock.disconnect(true);
    }
  }

  async function expireJob() {
    try {
      const res = await rpc('admin_expire_sanctions', {});
      if (res?.error) throw res.error;
      for (const it of res.data || []) {
        sanctionCache.delete(it.player_id);
        const sock = activeSessions.get(it.player_id);
        if (sock) { await loadSanctions(it.player_id, { force: true }); sock.emit('account_sanction', { kind: `${it.kind}_end` }); }
      }
      await loadSettings();
    } catch (err) {
      if (!isMissingFn(err)) recordError('db', `admin_expire_sanctions: ${err.message || err}`);
    }
  }
  const expireTimer = setInterval(expireJob, 60_000);
  expireTimer.unref?.();
  loadSettings();

  /** moderation.js 'chat_report' başarılı olunca yöneticilere canlı bildirim. */
  function onReport(out, args) {
    if (!out || out.status === 'duplicate') return;
    adminNs.to('staff').emit('report_new', { reason: args?.p_reason || null, channel: args?.p_channel || null, reported: args?.p_reported_name || null });
  }

  /* --------------------------------- Oturum -------------------------------- */
  const sessions = new Map(); // sha(sid) -> oturum
  const staffCache = new Map(); // userId -> { at, staff }
  const loginFails = new Map(); // ip -> [t]

  function sweep() {
    const t = Date.now();
    for (const [k, s] of sessions) if (t - s.last > IDLE_MS || t - s.created > ABSOLUTE_MS) { sessions.delete(k); kickAdminSockets(s.userId, k); }
  }
  const sweepTimer = setInterval(sweep, 60_000);
  sweepTimer.unref?.();

  function kickAdminSockets(userId, onlyKey) {
    for (const s of adminNs.sockets.values()) if (s.data.userId === userId && (!onlyKey || s.data.sessKey === onlyKey)) s.disconnect(true);
  }

  function dropSessionsOf(userId) {
    for (const [k, s] of sessions) if (s.userId === userId) sessions.delete(k);
    kickAdminSockets(userId);
    staffCache.delete(userId);
  }

  async function currentStaff(sess) {
    const c = staffCache.get(sess.userId);
    if (c && Date.now() - c.at < STAFF_CACHE_MS) return c.staff;
    const res = await rpc('admin_get_staff', { p_player_id: sess.userId });
    if (res?.error) throw new ApiError(502, 'DB_ERROR', 'Veritabanı hatası, lütfen tekrar deneyin.');
    const staff = res.data;
    staffCache.set(sess.userId, { at: Date.now(), staff });
    return staff;
  }

  function roleOf(sess, staff) {
    if (!staff || staff.disabled) return 0;
    const r = ROLE_RANK[staff.role] || 0;
    if (r === 3 && !sess.envOwner) return 0; // owner yalnızca ortam değişkeniyle
    return r;
  }

  const clientIp = (req) => String(req.ip || req.socket?.remoteAddress || '').slice(0, 64);

  function originOk(req) {
    const origin = req.headers.origin;
    if (!origin) return false;
    try {
      const o = new URL(origin);
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      if (o.host === host) return true;
      return csv(env.CLIENT_URL).some((u) => { try { return new URL(u).origin === o.origin; } catch { return false; } });
    } catch { return false; }
  }

  function newSession(req, res, user, staff, envOwner, iat) {
    const sid = crypto.randomBytes(32).toString('base64url');
    const csrf = crypto.randomBytes(24).toString('base64url');
    const sess = {
      userId: user.id, name: user.name || staff.display_name || user.id, role: staff.role, envOwner, csrf,
      created: Date.now(), last: Date.now(), ip: clientIp(req),
      reauthUntil: iat && Date.now() - iat < REAUTH_MS ? iat + REAUTH_MS : 0,
    };
    // Aynı kişinin eski oturumları kapatılır (oturum sabitleme/çoğaltma önlemi).
    for (const [k, s] of sessions) if (s.userId === user.id) sessions.delete(k);
    sessions.set(sha(sid), sess);
    const attrs = ['Path=/admin', 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.floor(ABSOLUTE_MS / 1000)}`];
    if (prod || req.secure || req.headers['x-forwarded-proto'] === 'https') attrs.push('Secure');
    res.setHeader('Set-Cookie', `${COOKIE}=${sid}; ${attrs.join('; ')}`);
    return sess;
  }

  function sessionFrom(cookieHeader) {
    const sid = parseCookies(cookieHeader)[COOKIE];
    if (!sid || sid.length > 100) return null;
    const key = sha(sid);
    const sess = sessions.get(key);
    if (!sess) return null;
    const t = Date.now();
    if (t - sess.last > IDLE_MS || t - sess.created > ABSOLUTE_MS) { sessions.delete(key); return null; }
    sess.last = t;
    sess.key = key;
    return sess;
  }

  /* ----------------------------- Supabase doğrulama ------------------------ */
  let supa = null;
  function anonClient() {
    if (supa) return supa;
    const { createClient } = require('@supabase/supabase-js');
    supa = createClient(supabaseUrl, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    return supa;
  }
  const verifyAdminToken = deps.verifyAdminToken || (async (token) => {
    if (!supabaseUrl || !anonKey) throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Giriş yapılandırılmamış.');
    if (typeof token !== 'string' || token.length < 10 || token.length > 4096) throw new ApiError(401, 'INVALID_TOKEN', 'Geçersiz oturum.');
    let r;
    try { r = await anonClient().auth.getUser(token); } catch { throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Giriş servisine ulaşılamadı.'); }
    if (r.error || !r.data?.user) {
      const rejected = r.error && typeof r.error.status === 'number' && r.error.status >= 400 && r.error.status < 500;
      throw new ApiError(rejected ? 401 : 503, rejected ? 'INVALID_TOKEN' : 'AUTH_UNAVAILABLE', rejected ? 'Geçersiz ya da süresi dolmuş oturum.' : 'Giriş servisine ulaşılamadı.');
    }
    const u = r.data.user;
    return {
      id: u.id, email: u.email || null, emailVerified: !!u.email_confirmed_at,
      name: u.user_metadata?.full_name || u.user_metadata?.name || (u.email ? u.email.split('@')[0] : u.id),
      isGuest: !!u.is_anonymous,
    };
  });

  function limitLogin(ip) {
    const t = Date.now();
    const arr = (loginFails.get(ip) || []).filter((x) => t - x < 5 * 60_000);
    loginFails.set(ip, arr);
    return arr.length >= 10;
  }
  const noteFail = (ip) => { const a = loginFails.get(ip) || []; a.push(Date.now()); loginFails.set(ip, a); };

  /* ------------------------------- Express --------------------------------- */
  const router = require('express').Router();
  const json = require('express').json({ limit: '10kb' });

  // Her yanıtta güvenlik başlıkları.
  router.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': [
        "default-src 'none'",
        "script-src 'self' https://cdn.jsdelivr.net",
        "style-src 'self'",
        "img-src 'self' data:",
        `connect-src 'self' ${supabaseUrl || ''} ws: wss:`.trim(),
        "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
      ].join('; '),
    });
    next();
  });

  // Statik panel dosyaları (yalnızca bu üç dosya; kimlik gerektirmez, içinde sır yoktur).
  const staticFiles = { '/': ['admin.html', 'text/html; charset=utf-8'], '/admin.css': ['admin.css', 'text/css; charset=utf-8'], '/admin-app.js': ['admin-app.js', 'application/javascript; charset=utf-8'] };
  router.get(Object.keys(staticFiles), (req, res) => {
    const [file, type] = staticFiles[req.path];
    const full = path.join(publicDir, file);
    if (!fs.existsSync(full)) return res.status(404).type('text/plain').send('Panel dosyaları bulunamadı.');
    let body = fs.readFileSync(full, 'utf8');
    if (file === 'admin.html') body = body.replace('%%CONFIG%%', JSON.stringify({ supabaseUrl, supabaseAnonKey: anonKey }).replace(/</g, '\\u003c'));
    res.type(type).send(body);
  });

  const api = require('express').Router();
  router.use('/api', api);

  // Giriş: Supabase token'ı doğrula, yetkiyi belirle, sunucu oturumu aç.
  api.post('/login', json, async (req, res, next) => {
    try {
      const ip = clientIp(req);
      if (!originOk(req)) throw new ApiError(403, 'BAD_ORIGIN', 'Geçersiz kaynak.');
      if (limitLogin(ip)) throw new ApiError(429, 'RATE_LIMITED', 'Çok fazla deneme. Birkaç dakika sonra tekrar deneyin.');
      let user;
      try { user = await verifyAdminToken(req.body?.token); } catch (e) { if (e.status === 401) noteFail(ip); throw e; }
      if (user.isGuest) { noteFail(ip); throw new ApiError(403, 'NOT_STAFF', 'Bu hesap yönetici paneline erişemez.'); }

      const envOwner = ownerIds.has(user.id) || (user.emailVerified && user.email && ownerEmails.has(user.email.toLowerCase()));
      let staff;
      if (envOwner) {
        const out = await db('admin_sync_owner', { p_player_id: user.id, p_name: user.name, p_ip: ip });
        staff = out;
      } else {
        const res2 = await db('admin_get_staff', { p_player_id: user.id });
        staff = res2;
      }
      const sessProbe = { envOwner };
      const rank = roleOf(sessProbe, staff);
      if (!rank) {
        noteFail(ip);
        await db('admin_log', { p_actor: user.id, p_action: 'login_denied', p_category: 'auth', p_ttype: 'admin', p_tid: user.id, p_tname: user.name, p_reason: 'Yetkisiz yönetici paneli girişi denemesi', p_ip: ip }).catch(() => {});
        throw new ApiError(403, 'NOT_STAFF', 'Bu hesap yönetici paneline erişemez.');
      }
      const sess = newSession(req, res, user, staff, envOwner, jwtIat(req.body.token));
      staffCache.set(user.id, { at: Date.now(), staff });
      await db('admin_log', { p_actor: user.id, p_action: 'login', p_category: 'auth', p_ttype: 'admin', p_tid: user.id, p_tname: user.name, p_reason: null, p_ip: ip }).catch(() => {});
      res.json({ ok: true, csrf: sess.csrf, me: meView(sess, rank) });
    } catch (e) { next(e); }
  });

  const meView = (sess, rank) => ({
    id: sess.userId, name: sess.name, role: rank === 3 ? 'owner' : rank === 2 ? 'admin' : 'moderator', rank,
    reauthOk: sess.reauthUntil > Date.now(),
    can: {
      suspend: rank >= 2, ban: rank >= 2, unban: rank >= 2, reopen: rank >= 2, auditAll: rank >= 2, announce: rank >= 2,
      system: rank >= 2, staffView: rank >= 2, staffManage: rank >= 3, maintenance: rank >= 3,
    },
  });

  // Bundan sonrası oturum ister.
  api.use(async (req, res, next) => {
    try {
      const sess = sessionFrom(req.headers.cookie);
      if (!sess) throw new ApiError(401, 'NO_SESSION', 'Oturum yok ya da süresi doldu.');
      if (req.method !== 'GET') {
        if (!originOk(req)) throw new ApiError(403, 'BAD_ORIGIN', 'Geçersiz kaynak.');
        if (!eqSafe(req.headers['x-admin-csrf'] || '', sess.csrf)) throw new ApiError(403, 'BAD_CSRF', 'Güvenlik belirteci geçersiz. Sayfayı yenileyin.');
      }
      // İstek sınırı: oturum başına dakikada 240.
      const t = Date.now();
      sess.hits = (sess.hits || []).filter((x) => t - x < 60_000);
      if (sess.hits.push(t) > 240) throw new ApiError(429, 'RATE_LIMITED', 'Çok hızlı istek gönderiyorsunuz.');
      const staff = await currentStaff(sess);
      const rank = roleOf(sess, staff);
      if (!rank) { sessions.delete(sess.key); throw new ApiError(403, 'NOT_STAFF', 'Yetkiniz kaldırıldı.'); }
      req.sess = sess; req.rank = rank; req.ip2 = clientIp(req);
      next();
    } catch (e) { next(e); }
  });

  const need = (min) => (req, _res, next) => (req.rank >= min ? next() : next(new ApiError(403, 'FORBIDDEN', 'Bu işlem için yetkiniz yok.')));
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).then((v) => { if (v !== undefined && !res.headersSent) res.json(v); }).catch(next);

  function needConfirm(req) {
    if (req.body?.confirm !== true) throw new ApiError(400, 'CONFIRM_REQUIRED', 'Bu kritik işlem için onay gerekli.');
  }
  async function needReauth(req) {
    if (req.sess.reauthUntil <= Date.now()) {
      await db('admin_log', { p_actor: req.sess.userId, p_action: 'reauth_required', p_category: 'auth', p_ttype: 'admin', p_tid: req.sess.userId, p_tname: req.sess.name, p_reason: req.path, p_ip: req.ip2 }).catch(() => {});
      throw new ApiError(403, 'REAUTH_REQUIRED', 'Bu işlem için şifrenizi yeniden doğrulamalısınız.');
    }
  }

  const int = (v, d, lo, hi) => { const n = Number.parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
  const opt = (v, allowed) => (allowed.includes(v) ? v : null);
  const date = (v) => { if (typeof v !== 'string' || !v) return null; const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
  const pid = (v) => { if (typeof v !== 'string' || !PLAYER_ID_RE.test(v)) throw new ApiError(400, 'BAD_ID', 'Geçersiz kullanıcı kimliği.'); return v; };
  const num = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new ApiError(400, 'BAD_ID', 'Geçersiz numara.'); return n; };

  api.get('/me', (req, res) => res.json({ me: meView(req.sess, req.rank), csrf: req.sess.csrf }));

  api.post('/logout', json, wrap(async (req, res) => {
    await db('admin_log', { p_actor: req.sess.userId, p_action: 'logout', p_category: 'auth', p_ttype: 'admin', p_tid: req.sess.userId, p_tname: req.sess.name, p_reason: null, p_ip: req.ip2 }).catch(() => {});
    sessions.delete(req.sess.key);
    kickAdminSockets(req.sess.userId);
    res.setHeader('Set-Cookie', `${COOKIE}=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0`);
    return { ok: true };
  }));

  // Yeniden doğrulama: taze bir Supabase token'ı gerekir ve aynı hesaba ait olmalıdır.
  api.post('/reauth', json, wrap(async (req) => {
    const user = await verifyAdminToken(req.body?.token);
    const iat = jwtIat(req.body.token);
    if (user.id !== req.sess.userId) throw new ApiError(403, 'WRONG_ACCOUNT', 'Farklı bir hesapla doğrulama yapılamaz.');
    if (!iat || Date.now() - iat > 2 * 60_000) throw new ApiError(400, 'STALE_TOKEN', 'Doğrulama eski. Şifrenizi tekrar girin.');
    req.sess.reauthUntil = Date.now() + REAUTH_MS;
    await db('admin_log', { p_actor: req.sess.userId, p_action: 'reauth', p_category: 'auth', p_ttype: 'admin', p_tid: req.sess.userId, p_tname: req.sess.name, p_reason: null, p_ip: req.ip2 }).catch(() => {});
    return { ok: true, until: req.sess.reauthUntil };
  }));

  /* ------------------------------ Genel bakış ------------------------------ */
  function liveStats() {
    let online = 0; let guests = 0;
    for (const s of io.of('/').sockets.values()) { if (s.data?.user && !s.data.user.isGuest) online++; else guests++; }
    let tables = [];
    try { tables = listTables() || []; } catch { /* masa yöneticisi yoksa boş */ }
    return { online, guests, activeTables: tables.filter((t) => (t.seated || t.players || 0) > 0).length, tables };
  }

  api.get('/overview', wrap(async () => {
    const o = await db('admin_overview', {});
    const live = liveStats();
    return { ...o, online_users: live.online, online_guests: live.guests, active_tables: live.activeTables, total_tables: live.tables.length, maintenance: settings.maintenance, announcement: settings.announcement };
  }));

  api.get('/stats', wrap(async () => db('admin_mod_stats', {})));

  /* ------------------------------- Şikâyetler ------------------------------ */
  api.get('/reports', wrap(async (req) => {
    const q = req.query;
    return db('admin_list_reports', {
      p_status: opt(q.status, ['open', 'reviewing', 'closed', 'actioned', 'dismissed', 'all']),
      p_reason: opt(q.reason, ['harassment', 'threat', 'fraud', 'illegal', 'spam', 'other']),
      p_channel: opt(q.channel, ['table', 'dm']),
      p_from: date(q.from), p_to: date(q.to), p_q: str(q.q, 80) || null,
      p_limit: int(q.limit, 25, 1, 100), p_offset: int(q.offset, 0, 0, 100000),
    });
  }));

  api.get('/reports/:id', wrap(async (req) => {
    const out = await db('admin_get_report', { p_actor: req.sess.userId, p_id: num(req.params.id), p_ip: req.ip2 });
    if (out?.status !== 'ok') { const [c, m] = SQL_STATUS[out?.status] || [400, 'İşlem yapılamadı.']; throw new ApiError(c, String(out?.status).toUpperCase(), m); }
    // Masa sohbeti için "sonrası": yalnızca hâlâ bellekte duruyorsa gösterilebilir (deps.tableAfter).
    if (out.report.channel === 'table' && deps.tableAfter) {
      try { out.table_after = deps.tableAfter(out.report.table_id, out.report.message_id) || []; } catch { out.table_after = []; }
    }
    return out;
  }));

  api.post('/reports/:id/action', json, wrap(async (req) => {
    const action = opt(req.body?.action, ['review', 'resolve', 'dismiss', 'reopen']);
    if (!action) throw new ApiError(400, 'BAD_ACTION', 'Geçersiz işlem.');
    const out = await dbAct('admin_report_action', { p_actor: req.sess.userId, p_id: num(req.params.id), p_action: action, p_note: str(req.body?.note, 500), p_ip: req.ip2 });
    adminNs.to('staff').emit('report_changed', { id: Number(req.params.id) });
    return out;
  }));

  api.post('/notes', json, wrap(async (req) => {
    const type = opt(req.body?.type, ['report', 'user']);
    return dbAct('admin_add_note', { p_actor: req.sess.userId, p_type: type, p_target: str(req.body?.target, 80), p_note: str(req.body?.note, 1000), p_ip: req.ip2 });
  }));

  /* ------------------------------- Kullanıcılar ---------------------------- */
  api.get('/users', wrap(async (req) => db('admin_search_users', { p_q: str(req.query.q, 80) || null, p_limit: int(req.query.limit, 25, 1, 100), p_offset: int(req.query.offset, 0, 0, 100000) })));

  api.get('/users/:id', wrap(async (req) => {
    const out = await db('admin_get_user', { p_actor: req.sess.userId, p_id: pid(req.params.id), p_ip: req.ip2 });
    if (out?.status !== 'ok') { const [c, m] = SQL_STATUS[out?.status] || [400, 'İşlem yapılamadı.']; throw new ApiError(c, String(out?.status).toUpperCase(), m); }
    out.online = activeSessions.has(req.params.id);
    out.table = activeSessions.get(req.params.id)?.data?.tableId || null;
    return out;
  }));

  api.post('/users/:id/sanction', json, wrap(async (req) => {
    const kind = opt(req.body?.kind, ['mute', 'suspend', 'ban']);
    if (!kind) throw new ApiError(400, 'BAD_KIND', 'Geçersiz ceza türü.');
    if (kind !== 'mute') needConfirm(req);
    if (kind === 'ban') { needConfirm(req); await needReauth(req); }
    const target = pid(req.params.id);
    const out = await dbAct('admin_apply_sanction', {
      p_actor: req.sess.userId, p_target: target, p_kind: kind, p_reason: str(req.body?.reason, 500),
      p_minutes: kind === 'ban' ? null : int(req.body?.minutes, 0, 0, 10_000_000) || null,
      p_report_id: req.body?.reportId ? num(req.body.reportId) : null, p_ip: req.ip2,
    });
    const info = { until: out.ends_at, reason: str(req.body?.reason, 500) };
    sanctionCache.delete(target);
    await loadSanctions(target, { force: true });
    await enforceOnline(target, kind, info);
    adminNs.to('staff').emit('sanction_changed', { player: target });
    return out;
  }));

  // Bakiye ekleme/düzeltme: yalnızca owner; onay + şifre doğrulaması + gerekçe; denetim kaydına yazılır.
  api.post('/users/:id/balance', json, need(3), wrap(async (req) => {
    needConfirm(req); await needReauth(req);
    const amount = Number(req.body?.amount);
    if (!Number.isInteger(amount)) throw new ApiError(400, 'AMOUNT_INVALID', 'Tutar tam sayı olmalı.');
    const target = pid(req.params.id);
    const out = await dbAct('admin_adjust_balance', { p_actor: req.sess.userId, p_target: target, p_amount: amount, p_reason: str(req.body?.reason, 500), p_ip: req.ip2 });
    // Oyuncu masada değilse bakiyesi anında tazelenir; masadaysa masadan çıkınca yansır.
    const sock = activeSessions.get(target);
    if (sock && !sock.data?.tableId && deps.refreshSession) deps.refreshSession(sock).catch(() => {});
    return out;
  }));

  api.post('/sanctions/:id/revoke', json, wrap(async (req) => {
    const out = await dbAct('admin_revoke_sanction', { p_actor: req.sess.userId, p_sanction_id: num(req.params.id), p_reason: str(req.body?.reason, 500), p_ip: req.ip2 });
    sanctionCache.delete(out.player_id);
    await loadSanctions(out.player_id, { force: true });
    activeSessions.get(out.player_id)?.emit('account_sanction', { kind: `${out.kind}_end` });
    adminNs.to('staff').emit('sanction_changed', { player: out.player_id });
    return { status: 'ok' };
  }));

  api.post('/users/:id/review', json, wrap(async (req) => dbAct('admin_set_review_flag', {
    p_actor: req.sess.userId, p_target: pid(req.params.id), p_on: req.body?.on === true, p_reason: str(req.body?.reason, 500), p_ip: req.ip2,
  })));

  /* ----------------------------- Moderasyon merkezi ------------------------ */
  api.get('/sanctions', wrap(async (req) => db('admin_list_sanctions', {
    p_state: opt(req.query.state, ['active', 'history', 'all']) || 'active', p_kind: opt(req.query.kind, ['mute', 'suspend', 'ban']),
    p_q: str(req.query.q, 80) || null, p_limit: int(req.query.limit, 25, 1, 100), p_offset: int(req.query.offset, 0, 0, 100000),
  })));

  api.get('/events', wrap(async (req) => db('admin_list_events', { p_rule: str(req.query.rule, 60) || null, p_q: str(req.query.q, 80) || null, p_limit: int(req.query.limit, 25, 1, 100), p_offset: int(req.query.offset, 0, 0, 100000) })));

  // Moderatör yalnızca moderasyon kayıtlarını görür; tüm yönetici işlemleri admin+ içindir.
  api.get('/audit', wrap(async (req) => {
    const scope = req.query.scope === 'all' ? 'all' : 'moderation';
    if (scope === 'all' && req.rank < 2) throw new ApiError(403, 'FORBIDDEN', 'Bu kayıtları görme yetkiniz yok.');
    return db('admin_list_audit', {
      p_scope: scope, p_actor_q: str(req.query.actor, 80) || null, p_action: str(req.query.action, 60) || null, p_target_q: str(req.query.target, 80) || null,
      p_from: date(req.query.from), p_to: date(req.query.to), p_limit: int(req.query.limit, 25, 1, 100), p_offset: int(req.query.offset, 0, 0, 100000),
    });
  }));

  /* ------------------------------ Sistem / ayarlar ------------------------- */
  api.get('/system', need(2), wrap(async () => {
    const live = liveStats();
    const players = [];
    for (const [id, s] of activeSessions) players.push({ id, name: s.data?.name || id, table: s.data?.tableId || null });
    return { online: live.online, guests: live.guests, tables: live.tables, players: players.slice(0, 200), errors, uptime: Math.round(process.uptime()), memoryMb: Math.round(process.memoryUsage().rss / 1048576) };
  }));

  api.get('/settings', wrap(async () => ({ maintenance: settings.maintenance, announcement: settings.announcement })));

  api.post('/settings/announcement', json, need(2), wrap(async (req) => {
    const text = str(req.body?.text, 300).trim();
    const active = req.body?.active === true && text.length > 0;
    if (req.body?.active === true && !text) throw new ApiError(400, 'TEXT_REQUIRED', 'Duyuru metni boş olamaz.');
    const minutes = int(req.body?.minutes, 0, 0, 525600);
    const value = { id: crypto.randomBytes(6).toString('hex'), text, level: req.body?.level === 'warn' ? 'warn' : 'info', active, ends_at: minutes ? new Date(Date.now() + minutes * 60_000).toISOString() : null };
    await dbAct('admin_set_setting', { p_actor: req.sess.userId, p_key: 'announcement', p_value: value, p_ip: req.ip2 });
    await loadSettings();
    io.emit('announcement', publicAnnouncement());
    return { status: 'ok' };
  }));

  api.post('/settings/maintenance', json, need(3), wrap(async (req) => {
    needConfirm(req); await needReauth(req);
    const value = { on: req.body?.on === true, message: str(req.body?.message, 200) };
    await dbAct('admin_set_setting', { p_actor: req.sess.userId, p_key: 'maintenance', p_value: value, p_ip: req.ip2 });
    await loadSettings();
    io.emit('maintenance', publicState().maintenance);
    return { status: 'ok' };
  }));

  /* ------------------------------ Yönetici ekibi --------------------------- */
  api.get('/staff', need(2), wrap(async () => db('admin_list_staff', {})));

  api.post('/staff', json, need(3), wrap(async (req) => {
    needConfirm(req); await needReauth(req);
    const out = await dbAct('admin_set_staff', { p_actor: req.sess.userId, p_target: pid(req.body?.playerId), p_role: str(req.body?.role, 20), p_ip: req.ip2 });
    dropSessionsOf(req.body.playerId);
    return out;
  }));

  api.post('/staff/:id/remove', json, need(3), wrap(async (req) => {
    needConfirm(req); await needReauth(req);
    const out = await dbAct('admin_remove_staff', { p_actor: req.sess.userId, p_target: pid(req.params.id), p_ip: req.ip2 });
    dropSessionsOf(req.params.id);
    return out;
  }));

  api.use((req, res) => res.status(404).json({ error: 'NOT_FOUND', message: 'Bulunamadı.' }));

  // Hata işleyici: ayrıntı sızdırmaz.
  router.use((err, req, res, _next) => {
    if (err instanceof ApiError) return res.status(err.status).json({ error: err.code, message: err.message });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'BAD_JSON', message: 'Geçersiz istek.' });
    logger.error('[admin] beklenmeyen hata:', err);
    recordError('server', err?.message || err);
    return res.status(500).json({ error: 'SERVER_ERROR', message: 'Beklenmeyen bir hata oluştu.' });
  });

  app.use('/admin', router);

  /* ---------------------------- Canlı bildirimler -------------------------- */
  const adminNs = io.of('/admin');
  adminNs.use(async (socket, next) => {
    try {
      const h = socket.handshake;
      const origin = h.headers.origin;
      if (origin) {
        const host = h.headers['x-forwarded-host'] || h.headers.host;
        let ok = false;
        try { const o = new URL(origin); ok = o.host === host || csv(env.CLIENT_URL).some((u) => new URL(u).origin === o.origin); } catch { ok = false; }
        if (!ok) return next(new Error('BAD_ORIGIN'));
      }
      const sess = sessionFrom(h.headers.cookie);
      if (!sess) return next(new Error('NO_SESSION'));
      const rank = roleOf(sess, await currentStaff(sess));
      if (!rank) return next(new Error('NOT_STAFF'));
      socket.data.userId = sess.userId; socket.data.sessKey = sess.key; socket.data.rank = rank;
      next();
    } catch { next(new Error('NO_SESSION')); }
  });
  adminNs.on('connection', (socket) => {
    socket.join('staff');
    const live = liveStats();
    socket.emit('pulse', { online: live.online, activeTables: live.activeTables });
  });
  const pulseTimer = setInterval(() => {
    if (!adminNs.sockets.size) return;
    const live = liveStats();
    adminNs.to('staff').emit('pulse', { online: live.online, activeTables: live.activeTables });
  }, 15_000);
  pulseTimer.unref?.();

  return {
    checkConnect, muteInfo, isStaff: isStaffId, publicState, onReport, recordError, expireJob, loadSettings,
    refreshSanctions: (id) => loadSanctions(id, { force: true }),
    dispose() { clearInterval(expireTimer); clearInterval(sweepTimer); clearInterval(pulseTimer); },
    _sessions: sessions,
  };
}

module.exports = { createAdmin, ApiError };
