'use strict';

/**
 * @file moderation.js
 * Sohbet güvenliği ve moderasyonun sunucu tarafı (masa sohbeti + özel mesajlar).
 * Veritabanına yalnızca `rpc(name, args)` ile dokunur (supabase-moderation.sql); kimlik her zaman
 * `socket.data.playerId` üzerinden gelir, istemcinin gönderdiği hiçbir kimliğe güvenilmez.
 * Bütün kontroller burada, sunucuda yapılır; arayüzdeki (index.html) kontroller yalnızca kolaylıktır.
 *
 * Olaylar (istemci -> sunucu):
 *   chat_report   { channel:'table'|'dm', messageId, reason, note?, code? }   -> report_result { status }
 *   chat_delete   { channel:'table'|'dm', messageId, code? }                  -> chat_deleted (masa) | dm_deleted (DM)
 *   block_user    { channel:'table'|'dm', messageId? , playerId?, code? }     -> block_result { status, name }, blocks
 *   unblock_user  { playerId } | { code }                                      -> blocks
 *   get_blocks    {}                                                          -> blocks { blocks:[{playerId,name,at}] }
 *   get_privacy   {} | set_privacy { hidePresence:boolean }                   -> privacy { hidePresence }
 *
 * Kurallar:
 *  - Engel kontrolü sunucuda yapılır: DM'de her gönderimde veritabanından, masa sohbetinde alıcı başına
 *    (kısa süreli önbellekten) süzülür; engellenenin mesajı engelleyene hiç gönderilmez.
 *  - Engellenen kişiye engellendiği bildirilmez ("şu an mesaj gönderilemiyor" denir).
 *  - Reddedilen özel mesaj metni kaydedilmez; yalnızca kural adı tutulur.
 *  - Şikâyet, mesajın o anki KOPYASINI saklar; mesaj sonradan silinse de inceleme için korunur.
 *  - supabase-moderation.sql çalıştırılmamışsa mevcut sohbet bozulmaz; yeni özellikler "kullanılamıyor" der.
 */

const PLAYER_ID_RE = /^[\w:.@-]{1,128}$/;
const CODE_RE = /^[A-Za-z0-9-\s]{1,20}$/;
const SOCIAL_DOWN = ['SOCIAL_UNAVAILABLE', 'Bu bölüm şu an kullanılamıyor, lütfen sonra tekrar deneyin.'];

/** Şikâyet nedenleri (istemcinin gönderdiği anahtar -> Türkçe ad). */
const REPORT_REASONS = Object.freeze({
  harassment: 'Taciz',
  threat: 'Tehdit',
  fraud: 'Dolandırıcılık',
  illegal: 'Yasadışı içerik',
  spam: 'Spam',
  other: 'Diğer',
});

const LIMITS = Object.freeze({
  table: { windowMs: 15_000, max: 8 }, // masa sohbeti: 15 sn'de en çok 8 mesaj
  dm: { windowMs: 30_000, max: 12 }, // özel mesaj: 30 sn'de en çok 12 mesaj
  dupMs: 20_000, // aynı mesajın tekrarına izin verilmeyen süre
  dupMinLen: 6, // "evet", "gg" gibi çok kısa mesajlar tekrar sayılmaz
  reportsPerMinute: 5,
  actionsPerMinute: 20, // engelleme, engel kaldırma, silme, gizlilik
  logPerMinute: 10,
  noteMax: 200,
  cacheTtlMs: 60_000, // engel listesi önbelleği
  privacyTtlMs: 30_000,
  friendsTtlMs: 20_000,
  cacheMaxEntries: 5000,
});

/* -------------------------------------------------------------------------- */
/* İçerik kontrolü (saf fonksiyonlar)                                         */
/* -------------------------------------------------------------------------- */

const MESSAGES = Object.freeze({
  threat: 'Tehdit içeren mesajlar gönderilemez.',
  insult: 'Mesajınız topluluk kurallarına aykırı ifadeler içerdiği için gönderilmedi.',
  payment: 'Kart ya da IBAN gibi ödeme bilgilerini paylaşmayın. Mesajınız gönderilmedi.',
  link: 'Bu bağlantı güvenlik nedeniyle paylaşılamaz.',
  spam: 'Mesajınız spam olarak algılandı.',
});

const stripInvisible = (s) => String(s).normalize('NFKC').replace(/[​-‏‪-‮⁠﻿]/g, '');
const lower = (s) => stripInvisible(s).toLocaleLowerCase('tr-TR');

const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', '@': 'a', $: 's' };
/** "s1ktir" gibi rakamla gizlenmiş sözcükleri açar; "5k", "10k" gibi bahis yazımlarına dokunmaz (yeterli harf yok). */
function deLeet(s) {
  return s.replace(/\S+/gu, (tok) => {
    const letters = (tok.match(/\p{L}/gu) || []).length;
    if (letters < 3 || !/[01345@$]/.test(tok)) return tok;
    return tok.replace(/[01345@$]/g, (c) => LEET[c]);
  });
}
/** "siiiiktir" -> "siktir": üç ve daha fazla tekrarı bire indirir (çift harfler korunur: "anne", "yarrak"). */
const collapseRuns = (s) => s.replace(/(\p{L})\1{2,}/gu, '$1');
const squeeze = (s) => s.replace(/[\s.\-_*'"`~|,;:+]+/gu, '');

/** Aynı metnin eşleştirmede denenecek biçimleri. Not: ı/i ve ö/o dönüşümü YAPILMAZ ("sıktır" ≠ "siktir"). */
function variants(text) {
  const base = lower(text);
  const leet = deLeet(base);
  return [...new Set([base, leet, collapseRuns(base), collapseRuns(leet)])];
}

const B = '(?<![\\p{L}\\p{N}])'; // sözcük başı
const E = '(?![\\p{L}\\p{N}])'; // sözcük sonu
const rx = (src) => new RegExp(src, 'iu');

/** Ek alabilen (önek eşleşen) uzun, belirsizliği düşük küfür/hakaret kökleri. */
const INSULT_STEMS = rx(`${B}(?:orospu|siktir|sikeyim|sikerim|sikik|yarra[kgğ]|am[cç][ıi]k|pezevenk|kahpe|gavat|s[üu]rt[üu]k|yav[sş]ak|g[öo]tveren|ibne)`);
/** Yalnızca tam sözcük olarak eşleşen kısa kelimeler. Bilerek "got"/"pic" ve Türkçe karakter kullanılmadan yazılan "sik sik" ("sık sık") gibi zararsız yazımları yakalamaz. */
const INSULT_EXACT = rx(`${B}(?:amk|aq|o[ç]|pi[ç](?:ler|lik)?|g[ö]t|p[uü][sş]t(?:lar|luk)?)${E}`);
const INSULT_PHRASE = rx(`${B}(?:am[ıi]na\\s+(?:koy|kod)|anan[ıi]\\s+s[ie]k|anas[ıi]n[ıi]\\s+s[ie]k)`);
/** Boşluk/nokta ile bölünmüş ("s.i.k.t.i.r") yalnızca en uzun ve belirsiz kökler. */
const INSULT_SQUEEZED = /orospu|siktir|pezevenk|yarrak/u;

const THREATS = [
  // "seni öldüreceğim", "sizi gebertirim", "seni döverim"
  rx(`${B}(?:seni|sizi|hepinizi|ailen[ıi]|ailenizi|[çc]ocu[gğ]un[ıi])${E}[^.!?\\n]{0,30}?${B}(?:[öo]ld[üu]r|gebert|bo[gğ](?:ar|aca|az)|vur(?:ur|aca)|d[öo]v(?:er|ece)|par[çc]ala)`),
  // "öldüreceğim seni"
  rx(`${B}(?:[öo]ld[üu]r|gebert|bo[gğ]az[ıi]n[ıi]\\s+kes)\\p{L}*\\s+(?:seni|sizi)${E}`),
  // "evini biliyorum", "adresini bulacağım"
  rx(`${B}(?:evini|adresini|okulunu|i[sş]yerini)\\s+(?:biliyorum|bul(?:ur|aca))`),
  // "kendini öldür" (ama "kendini öldürme" desteğine dokunmaz)
  rx(`${B}kendini\\s+[öo]ld[üu]r${E}`),
];

const SHORTENER_HOSTS = new Set(['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'is.gd', 'cutt.ly', 'rb.gy', 'shorturl.at', 'ow.ly', 'buff.ly', 'rebrand.ly', 'tiny.cc', 's.id', 'v.gd', 'clck.ru', 'adf.ly', 'shorte.st']);
const INVITE_HOSTS = new Set(['t.me', 'telegram.me', 'wa.me', 'wa.link', 'discord.gg', 'chat.whatsapp.com', 'ig.me']);
const RISKY_TLDS = new Set(['xyz', 'top', 'click', 'link', 'icu', 'buzz', 'cfd', 'sbs', 'pw', 'tk', 'ml', 'ga', 'cf', 'gq', 'ru', 'bet', 'casino', 'vip', 'win', 'monster', 'rest', 'fun', 'loan', 'work', 'zip', 'mov']);
const COMMON_TLDS = new Set(['com', 'net', 'org', 'info', 'biz', 'me', 'io', 'co', 'app', 'site', 'online', 'shop', 'store', 'live', 'club', 'tr']);
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

const EXPLICIT_URL = /(?:https?:\/\/|www\.)[^\s<>"']+/giu;
const BARE_DOMAIN = /(?<![\p{L}\p{N}@._/-])(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,24}(?::\d{2,5})?(?:\/[^\s<>"']*)?(?![\p{L}\p{N}-])/giu;
const SCAM_PHRASE = rx('(?:bedava|[üu]cretsiz|hediye|bonus|[çc]ekili[sş]).{0,30}(?:bakiye|para|jeton|chip|kredi|bahis)|(?:bakiye|para|jeton|chip).{0,30}(?:bedava|[üu]cretsiz|hediye|y[üu]kle)');

/** "https://user@host:80/yol?x" -> { host, hasUserInfo, path } */
function parseHost(raw) {
  let s = raw.replace(/^https?:\/\//i, '');
  const end = s.search(/[/?#]/);
  const path = end === -1 ? '' : s.slice(end);
  let authority = end === -1 ? s : s.slice(0, end);
  const hasUserInfo = authority.includes('@');
  if (hasUserInfo) authority = authority.slice(authority.lastIndexOf('@') + 1);
  const host = authority.replace(/:\d+$/, '').replace(/\.+$/, '').toLowerCase();
  return { host, hasUserInfo, path };
}

/** Sunucuya bir bağlantı için neden "şüpheli" olduğunu döndürür; sorun yoksa null. */
function linkRisk({ host, hasUserInfo, path }, explicit) {
  if (!host) return null;
  const tld = host.slice(host.lastIndexOf('.') + 1);
  if (SHORTENER_HOSTS.has(host)) return 'shortener';
  if (INVITE_HOSTS.has(host) || (host === 'discord.com' && /^\/invite/i.test(path))) return 'invite';
  if (explicit && IPV4.test(host)) return 'ip';
  if (host.split('.').some((l) => l.startsWith('xn--'))) return 'punycode';
  if (explicit && hasUserInfo) return 'userinfo';
  if (RISKY_TLDS.has(tld)) return 'risky_tld';
  return null;
}

/** Metindeki tüm bağlantıları (açık URL + alan adı biçimi) { host, ..., explicit } olarak çıkarır. */
function extractLinks(lowerText) {
  const out = [];
  for (const m of lowerText.match(EXPLICIT_URL) ?? []) out.push({ ...parseHost(m), explicit: true });
  const withoutExplicit = lowerText.replace(EXPLICIT_URL, ' ');
  for (const m of withoutExplicit.match(BARE_DOMAIN) ?? []) {
    const parsed = parseHost(m);
    const tld = parsed.host.slice(parsed.host.lastIndexOf('.') + 1);
    if (SHORTENER_HOSTS.has(parsed.host) || INVITE_HOSTS.has(parsed.host) || RISKY_TLDS.has(tld) || COMMON_TLDS.has(tld) || parsed.host.split('.').some((l) => l.startsWith('xn--'))) {
      out.push({ ...parsed, hasUserInfo: false, explicit: false });
    }
  }
  return out;
}

function findRiskyLink(lowerText) {
  const links = extractLinks(lowerText);
  if (!links.length) return null;
  for (const l of links) { const why = linkRisk(l, l.explicit); if (why) return why; }
  if (SCAM_PHRASE.test(lowerText)) return 'scam_link'; // "bedava bakiye ... <bağlantı>"
  return null;
}

/** Luhn denetimi (kart numarası). */
function luhnValid(digits) {
  let sum = 0, alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d; alt = !alt;
  }
  return digits.length > 0 && sum % 10 === 0;
}

/** IBAN mod-97 denetimi. */
function ibanValid(raw) {
  const s = String(raw).replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

const CARD_RE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;
const TR_IBAN_RE = /(?<![A-Za-z0-9])TR\s?\d{2}(?:\s?\d{4}){5}\s?\d{2}(?![A-Za-z0-9])/gi;

/** Geçerli bir kart numarası ya da TR IBAN içeriyorsa true. Rastgele uzun sayılar (Luhn/mod97 tutmayan) geçer. */
function hasPaymentInfo(text) {
  for (const m of String(text).match(CARD_RE) ?? []) {
    const digits = m.replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && !/^(\d)\1+$/.test(digits) && luhnValid(digits)) return true;
  }
  for (const m of String(text).match(TR_IBAN_RE) ?? []) if (ibanValid(m)) return true;
  return false;
}

const REPEAT_CHAR = /(\S)\1{14,}/u;
const REPEAT_WORD = rx('(?:^|\\s)(\\p{L}{2,})(?:\\s+\\1){7,}(?:\\s|$)');

/**
 * Bir mesajın sunucuda kabul edilip edilmeyeceğini söyler. Yalnızca açık ihlalleri reddeder:
 * tehdit, güçlü küfür/hakaret, kart/IBAN paylaşımı, şüpheli bağlantı ve bariz spam.
 * @param {string} text
 * @returns {{ok:true} | {ok:false, rule:string, message:string}}
 */
function checkContent(text) {
  const vs = variants(text);
  const deep = collapseRuns(deLeet(lower(text)));
  const fail = (rule) => ({ ok: false, rule, message: MESSAGES[rule.split(':')[0]] ?? MESSAGES.spam });

  if (vs.some((v) => THREATS.some((re) => re.test(v)))) return fail('threat');
  if (vs.some((v) => INSULT_STEMS.test(v) || INSULT_EXACT.test(v) || INSULT_PHRASE.test(v)) || INSULT_SQUEEZED.test(squeeze(deep))) return fail('insult');
  if (hasPaymentInfo(text)) return fail('payment');
  const why = findRiskyLink(vs[0]);
  if (why) return { ok: false, rule: `link:${why}`, message: MESSAGES.link };
  const t = stripInvisible(text);
  if (REPEAT_CHAR.test(t) || REPEAT_WORD.test(vs[0])) return fail('spam');
  return { ok: true };
}

/** Tekrar kontrolü için metni sadeleştirir ("Selam!!" ≈ "selam"). */
const dupKey = (text) => collapseRuns(lower(text)).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Kayan pencere sayacı: izin varsa zamanı ekleyip true, sınır aşılmışsa false döner. */
function slide(arr, windowMs, max, t) {
  while (arr.length && t - arr[0] >= windowMs) arr.shift();
  if (arr.length >= max) return false;
  arr.push(t);
  return true;
}

/* -------------------------------------------------------------------------- */
/* Sunucu servisi                                                             */
/* -------------------------------------------------------------------------- */

/**
 * @param {{
 *   rpc: (name:string, args:Record<string,unknown>) => Promise<{data:any, error:any}>,
 *   ClientError: new (code:string, message:string) => Error,
 *   on: Function,                         // server.js'teki `on(socket, event, handler, opts)` sarmalayıcısı
 *   activeSessions: Map<string, any>,     // playerId -> aktif soket
 *   tableChat: {                          // server.js'teki bellek içi masa sohbetine dar bir arayüz
 *     find(tableId:string, id:string): any,
 *     before(tableId:string, id:string, n:number): any[],
 *     remove(tableId:string, id:string): boolean,   // siler ve odaya 'chat_deleted' yayınlar
 *     occupant(tableId:string, playerId:string): any, // aynı masadaki soket (yoksa null)
 *   },
 *   now?: () => number,
 *   logger?: Pick<Console, 'warn'|'error'>,
 * }} deps
 */
function createModeration({ rpc, ClientError, on, activeSessions, tableChat, sanctions = null, now = Date.now, logger = console }) {
  /* ---------------------------- veritabanı çağrısı --------------------------- */
  const loggedAt = new Map();
  const logThrottled = (key, level, ...args) => {
    const t = now();
    if (t - (loggedAt.get(key) ?? 0) < 60_000) return;
    loggedAt.set(key, t);
    logger[level](...args);
  };
  const isMissingFn = (err) => !!err && (err.code === 'PGRST202' || err.code === '42883' || err.code === '42P01'
    || /could not find the function|does not exist/i.test(String(err.message || '')));

  /**
   * RPC çağırır. `missing` verilirse SQL kurulmamışken (fonksiyon yok) o değer döner (özellik yok demektir);
   * verilmezse ya da başka bir hata olursa istemciye güvenli bir ClientError fırlatılır.
   */
  async function db(name, args, { missing } = {}) {
    let res;
    try { res = await rpc(name, args); } catch (err) { res = { data: null, error: err }; }
    if (res && !res.error) return res.data;
    const err = res?.error ?? new Error('Boş yanıt');
    if (isMissingFn(err)) {
      logThrottled('missing', 'warn', '[moderation] supabase-moderation.sql çalıştırılmamış görünüyor; engelleme/şikâyet/gizlilik özellikleri kapalı.');
      if (missing !== undefined) return missing;
    } else {
      logThrottled(`err:${name}`, 'error', `[moderation] ${name} hatası:`, err.message || err);
    }
    throw new ClientError('MODERATION_UNAVAILABLE', 'Bu özellik şu an kullanılamıyor, lütfen sonra tekrar deneyin.');
  }

  /* ------------------------------ engel önbelleği ---------------------------- */
  /** playerId -> { ids:Set<string>, list:[{player_id,name,at}], at:number, loading:Promise|null }  (bu kişinin ENGELLEDİKLERİ) */
  const blockCache = new Map();

  async function loadBlocks(pid, { force = false } = {}) {
    let e = blockCache.get(pid);
    if (e?.loading) return e.loading;
    if (e && !force && now() - e.at < LIMITS.cacheTtlMs) return e;
    if (!e) {
      if (blockCache.size >= LIMITS.cacheMaxEntries) blockCache.delete(blockCache.keys().next().value);
      e = { ids: new Set(), list: [], at: 0, loading: null };
      blockCache.set(pid, e);
    }
    const entry = e;
    entry.loading = (async () => {
      try {
        const rows = await db('mod_get_blocks', { p_player_id: pid }, { missing: [] });
        entry.list = Array.isArray(rows) ? rows : [];
        entry.ids = new Set(entry.list.map((r) => String(r.player_id)));
        entry.at = now();
      } catch (err) {
        // Önbellek yüklenemedi: sohbet akışı bozulmasın (eski liste kalır); açık istek (force) hatayı görür.
        entry.at = now() - LIMITS.cacheTtlMs + 5_000; // 5 sn sonra yeniden dener
        if (force) throw err;
      } finally {
        entry.loading = null;
      }
      return entry;
    })();
    return entry.loading;
  }

  /** `blockerId`, `blockedId`'yi engellemiş mi? (eşzamanlı; önbellekten) */
  function isBlocked(blockerId, blockedId) {
    const e = blockCache.get(blockerId);
    if (!e || now() - e.at >= LIMITS.cacheTtlMs) void loadBlocks(blockerId).catch(() => {});
    return !!e && e.ids.has(String(blockedId));
  }

  /** Alıcının engellediklerinin mesajlarını listeden çıkarır. */
  function filterTableHistory(viewerId, messages) {
    const e = blockCache.get(viewerId);
    if (!e || !e.ids.size) return messages;
    return messages.filter((m) => m.playerId === viewerId || !e.ids.has(String(m.playerId)));
  }

  const shapeBlocks = (e) => ({
    blocks: e.list.map((r) => ({ playerId: String(r.player_id), name: String(r.name || 'Oyuncu'), at: r.at ?? null })),
  });

  /* --------------------------- çevrimiçi durumu gizliliği -------------------- */
  const privCache = new Map(); // playerId -> { hide:boolean, at:number }

  /** Arkadaş listesi gösterilmeden önce çağrılır: gizlilik ayarlarını (eksikse) toplu okur. */
  async function warmPrivacy(ids) {
    const t = now();
    const need = [...new Set(ids.map(String))].filter((id) => { const c = privCache.get(id); return !c || t - c.at > LIMITS.privacyTtlMs; });
    if (!need.length) return;
    try {
      const hidden = await db('mod_hidden_presence', { p_ids: need }, { missing: [] });
      const set = new Set(Array.isArray(hidden) ? hidden.map(String) : []);
      for (const id of need) privCache.set(id, { hide: set.has(id), at: t });
    } catch {
      // Veritabanı hatası: gizlilik lehine, durum bilinmeyenleri çevrimdışı göster (5 sn sonra yeniden dener).
      for (const id of need) privCache.set(id, { hide: true, at: t - LIMITS.privacyTtlMs + 5_000 });
    }
    if (privCache.size > LIMITS.cacheMaxEntries) privCache.delete(privCache.keys().next().value);
  }

  /** Arkadaşın durumunu görüntüleyen kişi için süzer: gizlilik ayarı kapalıysa ya da arkadaş izleyeni engellediyse çevrimdışı görünür. */
  function presenceFor(viewerId, friendId, raw) {
    if (!raw || !raw.online) return raw;
    if (privCache.get(String(friendId))?.hide || isBlocked(String(friendId), String(viewerId))) return { online: false, tableId: null };
    return raw;
  }

  /* ----------------------------- soket durumu -------------------------------- */
  const stateOf = (socket) => socket.data.mod ?? (socket.data.mod = { win: { table: [], dm: [] }, dup: new Map(), logs: [], buckets: {} });

  function limitAction(socket, bucket, max = LIMITS.actionsPerMinute) {
    const arr = (stateOf(socket).buckets[bucket] ??= []);
    if (!slide(arr, 60_000, max, now())) throw new ClientError('RATE_LIMITED', 'Çok hızlı işlem yapıyorsunuz, lütfen biraz bekleyin.');
  }

  function logEvent(socket, channel, rule, text) {
    if (!slide(stateOf(socket).logs, 60_000, LIMITS.logPerMinute, now())) return;
    db('mod_log_event', {
      p_player_id: socket.data.playerId, p_channel: channel, p_rule: rule,
      p_excerpt: channel === 'table' ? String(text).slice(0, 120) : null, // özel mesaj metni kaydedilmez
    }).catch(() => {});
  }

  /**
   * Giden mesajın sunucu tarafı denetimi: içerik, kısa sürede tekrar ve gönderim sıklığı.
   * Uygun değilse istemciye gösterilecek bir ClientError fırlatır.
   * @param {{channel:'table'|'dm', key:string, text:string}} p  key: masa kimliği ya da karşı tarafın kimliği
   */
  function guard(socket, { channel, key, text }) {
    // Yönetici tarafından susturulmuş hesap hiçbir kanala yazamaz (süre dolunca otomatik açılır).
    const mute = sanctions?.muteInfo?.(socket.data.playerId);
    if (mute) {
      const until = mute.until ? ` Süre sonu: ${new Date(mute.until).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' })}.` : '';
      throw new ClientError('MUTED', `Sohbetten susturuldunuz.${until}`);
    }
    const st = stateOf(socket);
    const t = now();

    const verdict = checkContent(text);
    if (!verdict.ok) {
      logEvent(socket, channel, verdict.rule, text);
      throw new ClientError('MESSAGE_REJECTED', verdict.message);
    }

    const norm = dupKey(text);
    const ck = `${channel}:${key}`;
    const prev = st.dup.get(ck);
    if (norm.length >= LIMITS.dupMinLen && prev && prev.norm === norm && t - prev.at < LIMITS.dupMs) {
      throw new ClientError('DUPLICATE_MESSAGE', 'Aynı mesajı kısa sürede tekrar gönderemezsiniz.');
    }

    const lim = LIMITS[channel];
    if (!slide(st.win[channel], lim.windowMs, lim.max, t)) {
      throw new ClientError('RATE_LIMITED', 'Kısa sürede çok fazla mesaj gönderdiniz. Lütfen biraz bekleyin.');
    }

    st.dup.delete(ck);
    st.dup.set(ck, { norm, at: t });
    if (st.dup.size > 100) st.dup.delete(st.dup.keys().next().value);
  }

  /* --------------------------- arkadaş / DM yardımcıları ---------------------- */
  const cleanCode = (v) => {
    if (typeof v !== 'string' || !CODE_RE.test(v)) throw new ClientError('INVALID_CODE', 'Arkadaş kodu geçersiz.');
    return v.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  };
  const cleanId = (v) => {
    if (typeof v !== 'string' || !PLAYER_ID_RE.test(v)) throw new ClientError('INVALID_PAYLOAD', 'Geçersiz istek.');
    return v;
  };
  const cleanMessageId = (v) => {
    if ((typeof v !== 'string' && typeof v !== 'number') || String(v).length === 0 || String(v).length > 80) throw new ClientError('INVALID_PAYLOAD', 'Geçersiz mesaj.');
    return String(v);
  };
  const cleanNote = (v) => (typeof v === 'string'
    // eslint-disable-next-line no-control-regex
    ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.noteMax) || null
    : null);

  async function socialRpc(name, args) {
    let res;
    try { res = await rpc(name, args); } catch (err) { res = { error: err }; }
    if (!res || res.error) {
      logThrottled(`social:${name}`, 'error', `[moderation] ${name} hatası:`, res?.error?.message);
      throw new ClientError(...SOCIAL_DOWN);
    }
    return res.data;
  }

  /** code -> { playerId, name } (yalnızca arkadaşlar). Soket başına kısa süreli önbellek. */
  async function friendsMap(socket, { fresh = false } = {}) {
    const c = socket.data.modFriends;
    if (!fresh && c && now() - c.at < LIMITS.friendsTtlMs) return c.byCode;
    const data = await socialRpc('get_friends', { p_player_id: socket.data.playerId });
    const byCode = new Map();
    if (data?.status === 'ok') {
      for (const f of data.friends ?? []) {
        byCode.set(String(f.code).replace(/[^A-Za-z0-9]/g, '').toUpperCase(), { playerId: String(f.player_id), name: String(f.name ?? '') });
      }
    }
    socket.data.modFriends = { at: now(), byCode };
    return byCode;
  }

  async function peerByCode(socket, code) {
    const hit = (await friendsMap(socket)).get(code);
    if (hit) return hit;
    return (await friendsMap(socket, { fresh: true })).get(code) ?? null; // yeni eklenen arkadaş olabilir
  }

  async function dmThread(socket, code) {
    const data = await socialRpc('get_friend_messages', { p_player_id: socket.data.playerId, p_code: code, p_limit: 60 });
    if (data?.status !== 'ok') throw new ClientError('NOT_FRIENDS', 'Bu kişiyle arkadaş değilsiniz.');
    return Array.isArray(data.messages) ? data.messages : [];
  }

  const hiddenSet = async (ids) => {
    if (!ids.length) return new Set();
    const rows = await db('mod_hidden_ids', { p_channel: 'dm', p_ids: ids }, { missing: [] });
    return new Set((Array.isArray(rows) ? rows : []).map(String));
  };

  async function notifyFriendsChanged(socket) {
    try {
      for (const f of (await friendsMap(socket, { fresh: true })).values()) {
        const s = activeSessions.get(f.playerId);
        if (s && s.connected && !s.data.replaced) s.emit('friends_changed');
      }
    } catch { /* arkadaşlar bir sonraki yenilemede güncellenir */ }
  }

  /* ----------------------- social.js'in kullandığı DM kancaları --------------- */

  /**
   * `dm_open` yanıtı için geçmişi hazırlar: silinen (gizlenen) mesajları çıkarır, engelledikleri varsa
   * onun mesajlarını gizler ve "ilk özel mesaj" uyarısının gösterilip gösterilmeyeceğini söyler.
   * @returns {Promise<{messages:any[], blocked:'me'|null, firstNotice:boolean}>}
   */
  async function prepareDmHistory(socket, code, out) {
    const pid = socket.data.playerId;
    let messages = Array.isArray(out.messages) ? out.messages : [];
    const peer = await peerByCode(socket, code);
    if (!peer) return { messages, blocked: null, firstNotice: false };
    const ctx = await db('mod_dm_context', { p_player_id: pid, p_peer_id: peer.playerId, p_ids: messages.map((m) => String(m.id)) }, { missing: null });
    if (!ctx) return { messages, blocked: null, firstNotice: false };
    const hidden = new Set((ctx.hidden_ids ?? []).map(String));
    messages = messages.filter((m) => !hidden.has(String(m.id)));
    let blocked = null;
    if (ctx.a_blocked_b) { blocked = 'me'; messages = messages.filter((m) => m.mine); } // engellediğim kişinin mesajları gösterilmez
    return { messages, blocked, firstNotice: ctx.first_notice === true };
  }

  /** `dm_send` öncesi: içerik/spam denetimi + (sunucuda) engel denetimi. Uygun değilse ClientError fırlatır. */
  async function guardDmSend(socket, code, text) {
    const peer = await peerByCode(socket, code);
    if (!peer) throw new ClientError('NOT_FRIENDS', 'Bu kişiyle arkadaş değilsiniz.');
    guard(socket, { channel: 'dm', key: peer.playerId, text });
    const st = await db('mod_block_state', { p_a: socket.data.playerId, p_b: peer.playerId }, { missing: null });
    if (st?.a_blocked_b) throw new ClientError('USER_BLOCKED', 'Bu kullanıcıyı engellediniz. Mesaj göndermek için önce engeli kaldırın.');
    if (st?.b_blocked_a) throw new ClientError('DM_UNAVAILABLE', 'Bu kullanıcıya şu an mesaj gönderilemiyor.');
  }

  /* ------------------------------ soket olayları ----------------------------- */
  function registerSocket(socket) {
    const me = () => socket.data.playerId;
    if (!me()) return;
    void loadBlocks(me()).catch(() => {});
    const h = (event, fn) => on(socket, event, fn, { requireTable: false });

    /** Engellenecek kişiyi sunucuda çözer: masada mesajdan (ya da aynı masadaki oyuncudan), DM'de arkadaş kodundan. */
    async function resolveTarget(payload) {
      if (payload.channel === 'dm') {
        const peer = await peerByCode(socket, cleanCode(payload.code));
        if (!peer) throw new ClientError('NOT_FRIENDS', 'Bu kişiyle arkadaş değilsiniz.');
        return { playerId: peer.playerId, name: peer.name, code: cleanCode(payload.code) };
      }
      const tableId = socket.data.tableId;
      if (!tableId) throw new ClientError('NOT_IN_TABLE', 'Önce bir masaya katılmalısınız.');
      const msg = payload.messageId !== undefined ? tableChat.find(tableId, cleanMessageId(payload.messageId)) : null;
      if (msg) return { playerId: msg.playerId, name: msg.name };
      // Mesaj sunucu geçmişinden düşmüş olabilir: gönderen hâlâ aynı masadaysa yine engellenebilir.
      const s = typeof payload.playerId === 'string' ? tableChat.occupant(tableId, cleanId(payload.playerId)) : null;
      if (s) return { playerId: s.data.playerId, name: s.data.name };
      throw new ClientError('MESSAGE_NOT_FOUND', 'Bu kullanıcı artık masada değil.');
    }

    h('get_blocks', async () => {
      socket.emit('blocks', shapeBlocks(await loadBlocks(me(), { force: true })));
    });

    h('block_user', async ({ payload }) => {
      limitAction(socket, 'action');
      const target = await resolveTarget(payload);
      if (!target.playerId || target.playerId === me()) {
        return void socket.emit('block_result', { status: 'self', name: target.name ?? '' });
      }
      const out = await db('mod_block_user', { p_blocker: me(), p_blocked: target.playerId, p_name: target.name });
      const entry = await loadBlocks(me(), { force: true });
      // Engellenenin okunmamış mesajları rozeti şişirmesin (hata önemsiz).
      if (target.code) void (async () => { try { await rpc('mark_friend_read', { p_player_id: me(), p_code: target.code }); } catch { /* yok say */ } })();
      socket.emit('block_result', { status: out?.status ?? 'blocked', name: target.name ?? '', playerId: target.playerId });
      socket.emit('blocks', shapeBlocks(entry));
    });

    h('unblock_user', async ({ payload }) => {
      limitAction(socket, 'action');
      let id;
      if (payload.code !== undefined) { // DM penceresinden: kimlik arkadaş kodundan sunucuda çözülür
        const peer = await peerByCode(socket, cleanCode(payload.code));
        if (!peer) throw new ClientError('NOT_FRIENDS', 'Bu kişiyle arkadaş değilsiniz.');
        id = peer.playerId;
      } else id = cleanId(payload.playerId);
      await db('mod_unblock_user', { p_blocker: me(), p_blocked: id });
      socket.emit('blocks', shapeBlocks(await loadBlocks(me(), { force: true })));
    });

    h('get_privacy', async () => {
      const hide = await db('mod_get_privacy', { p_player_id: me() }, { missing: false });
      socket.emit('privacy', { hidePresence: hide === true });
    });

    h('set_privacy', async ({ payload }) => {
      limitAction(socket, 'action');
      if (typeof payload.hidePresence !== 'boolean') throw new ClientError('INVALID_PAYLOAD', 'Geçersiz istek.');
      await db('mod_set_privacy', { p_player_id: me(), p_hide: payload.hidePresence });
      privCache.set(me(), { hide: payload.hidePresence, at: now() });
      socket.emit('privacy', { hidePresence: payload.hidePresence });
      void notifyFriendsChanged(socket); // çevrimiçi arkadaşların listesi hemen güncellensin
    });

    h('chat_report', async ({ payload }) => {
      limitAction(socket, 'report', LIMITS.reportsPerMinute);
      const reason = typeof payload.reason === 'string' && Object.hasOwn(REPORT_REASONS, payload.reason) ? payload.reason : null;
      if (!reason) throw new ClientError('INVALID_REASON', 'Lütfen bir şikâyet nedeni seçin.');
      const messageId = cleanMessageId(payload.messageId);
      const note = cleanNote(payload.note);

      let rec; // { reportedId, reportedName, tableId, text, sentAt, context }
      if (payload.channel === 'dm') {
        const code = cleanCode(payload.code);
        const peer = await peerByCode(socket, code);
        if (!peer) throw new ClientError('NOT_FRIENDS', 'Bu kişiyle arkadaş değilsiniz.');
        const thread = await dmThread(socket, code);
        const hidden = await hiddenSet(thread.map((m) => String(m.id)));
        const visible = thread.filter((m) => !hidden.has(String(m.id)));
        const idx = visible.findIndex((m) => String(m.id) === messageId);
        if (idx === -1) throw new ClientError('MESSAGE_NOT_FOUND', 'Mesaj artık mevcut değil; şikâyet edilemedi.');
        const msg = visible[idx];
        if (msg.mine) throw new ClientError('SELF_REPORT', 'Kendi mesajınızı şikâyet edemezsiniz.');
        rec = {
          reportedId: peer.playerId, reportedName: peer.name, tableId: null, text: String(msg.text ?? ''), sentAt: msg.at ?? null,
          context: visible.slice(Math.max(0, idx - 3), idx).map((m) => ({ from: m.mine ? 'reporter' : 'reported', text: String(m.text ?? '').slice(0, 300), at: m.at ?? null })),
        };
      } else {
        const tableId = socket.data.tableId;
        if (!tableId) throw new ClientError('NOT_IN_TABLE', 'Önce bir masaya katılmalısınız.');
        const msg = tableChat.find(tableId, messageId);
        if (!msg) throw new ClientError('MESSAGE_NOT_FOUND', 'Mesaj artık mevcut değil; şikâyet edilemedi.');
        if (msg.playerId === me()) throw new ClientError('SELF_REPORT', 'Kendi mesajınızı şikâyet edemezsiniz.');
        rec = {
          reportedId: msg.playerId, reportedName: msg.name, tableId, text: msg.text, sentAt: new Date(msg.ts).toISOString(),
          context: tableChat.before(tableId, messageId, 3).map((m) => ({ from: m.playerId === msg.playerId ? 'reported' : 'other', text: String(m.text).slice(0, 300), at: new Date(m.ts).toISOString() })),
        };
      }

      const out = await db('mod_report_message', {
        p_reporter: me(), p_reported: rec.reportedId, p_reported_name: rec.reportedName, p_channel: payload.channel === 'dm' ? 'dm' : 'table',
        p_table_id: rec.tableId, p_message_id: messageId, p_text: rec.text, p_sent_at: rec.sentAt, p_context: rec.context, p_reason: reason, p_note: note,
      });
      socket.emit('report_result', { status: out?.status ?? 'reported' });
    });

    h('chat_delete', async ({ payload }) => {
      limitAction(socket, 'action');
      const messageId = cleanMessageId(payload.messageId);
      if (payload.channel === 'dm') {
        const code = cleanCode(payload.code);
        const peer = await peerByCode(socket, code);
        if (!peer) throw new ClientError('NOT_FRIENDS', 'Bu kişiyle arkadaş değilsiniz.');
        const msg = (await dmThread(socket, code)).find((m) => String(m.id) === messageId);
        if (!msg) throw new ClientError('MESSAGE_NOT_FOUND', 'Mesaj artık mevcut değil.');
        if (!msg.mine) throw new ClientError('FORBIDDEN', 'Yalnızca kendi mesajlarınızı silebilirsiniz.');
        // DM satırı silinmez, "gizli" işaretlenir: iki tarafın ekranından kalkar, inceleme için kayıt korunur.
        await db('mod_hide_message', { p_player_id: me(), p_channel: 'dm', p_message_id: messageId });
        socket.emit('dm_deleted', { id: messageId });
        const target = activeSessions.get(peer.playerId);
        if (target && target.connected && !target.data.replaced) target.emit('dm_deleted', { id: messageId });
        return;
      }
      const tableId = socket.data.tableId;
      if (!tableId) throw new ClientError('NOT_IN_TABLE', 'Önce bir masaya katılmalısınız.');
      const msg = tableChat.find(tableId, messageId);
      if (!msg) throw new ClientError('MESSAGE_NOT_FOUND', 'Mesaj artık mevcut değil.');
      if (msg.playerId !== me()) throw new ClientError('FORBIDDEN', 'Yalnızca kendi mesajlarınızı silebilirsiniz.');
      tableChat.remove(tableId, messageId);
    });
  }

  return {
    registerSocket, guard, guardDmSend, prepareDmHistory,
    isBlocked, filterTableHistory,
    /** Engel listesini ısıtır; veritabanı yavaşsa masaya katılımı bekletmemek için en çok `timeoutMs` bekler. */
    warm: (pid, timeoutMs = 1500) => {
      let timer;
      return Promise.race([loadBlocks(pid).catch(() => {}), new Promise((r) => { timer = setTimeout(r, timeoutMs); })]).finally(() => clearTimeout(timer));
    },
    warmPrivacy, presenceFor,
  };
}

module.exports = { createModeration, checkContent, dupKey, luhnValid, ibanValid, REPORT_REASONS, LIMITS };
