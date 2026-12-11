'use strict';

/**
 * @file server.js
 * Express + Socket.io blackjack sunucusu.
 *
 * Soket olayları (istemci -> sunucu):
 *   join_table    { tableId }
 *   sit_down      { seatIndex }
 *   stand_up      {}
 *   place_bet     { amount }
 *   player_action { action: 'hit' | 'stand' | 'double' | 'split' }
 *   leave_table   {}
 *
 * Sunucu -> istemci:
 *   table_update  masa durumu (odadaki her sokete, o oyuncunun görünümüyle)
 *   error_message { event, code, message } (yalnızca ilgili sokete)
 *
 * Kimlik: istemci `socket.handshake.auth.token` ile Supabase access token'ını gönderir;
 * sunucu bunu Supabase'e sorarak doğrular ve oyuncu kimliğini (uuid) token'dan alır.
 * Geliştirmede (REQUIRE_AUTH=false) token yoksa eski `auth.playerId` yöntemi kullanılır.
 *
 * Ek olaylar (istemci -> sunucu): get_session, get_daily_reward, claim_daily_reward,
 *                                 chat_send { text },
 *                                 dealer_change_request {}   (krupiye değiştirme oylaması başlat)
 *                                 dealer_vote { accept: boolean }
 * Ek olaylar (sunucu -> istemci): session { playerId, name, isGuest, authed, balance },
 *                                 daily_reward { status, ... },
 *                                 table_dealer { tableId, name },
 *                                 chat_history [...], chat_message {...},
 *                                 dealer_vote_update { tableId, requestedBy, yes, no, total, needed,
 *                                                      endsAt, canVote, myVote }
 *                                 dealer_vote_end { tableId, passed, reason, yes, no, total, from, to,
 *                                                   animationMs }
 *
 * Krupiyeler: sunucu açılırken masalara rastgele (her masaya farklı) dağıtılır ve sunucu
 * yeniden başlayana ya da oylama kabul edilene kadar sabit kalır. Oylama: masadaki herkes oy
 * kullanabilir; "evet" oyu odadaki kişilerin yarısından fazlasına ulaşırsa krupiye değişir
 * (tek kişi varsa anında). Oy vermeyen "hayır" sayılır.
 */

require('dotenv').config();

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const { createPayoutHandler, getPlayerBalance } = require('./supabase-payout');
const { verifyAccessToken, getDailyRewardStatus, claimDailyReward } = require('./supabase-auth');

/* -------------------------------------------------------------------------- */
/* Sabitler                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * `constants.js` içinde varsa MIN_BET / MAX_BET değerleri kullanılır.
 * Dosya veya alanlar yoksa yalnızca güvenli üst sınırlar uygulanır; asıl
 * kurallar zaten motor tarafından denetlenir.
 */
const gameConstants = safeRequire('./constants');

const PLAYER_ACTIONS = Object.freeze(['hit', 'stand', 'double', 'split']);
const MIN_BET = Number.isFinite(gameConstants.MIN_BET) ? gameConstants.MIN_BET : 1;
const MAX_BET = Number.isFinite(gameConstants.MAX_BET) ? gameConstants.MAX_BET : Number.MAX_SAFE_INTEGER;
const MAX_SEAT_INDEX = 20; // sağlamlık sınırı; gerçek koltuk sayısını motor doğrular
const TABLE_ID_PATTERN = /^[\w:.-]{1,64}$/;
const PLAYER_ID_PATTERN = /^[\w:.@-]{1,128}$/;

/**
 * Açılabilecek masalar. `ALLOWED_TABLES` (virgülle ayrılmış) ile belirlenir.
 * Canlıda (NODE_ENV=production) tanımlı değilse yalnızca table-1, table-2, table-3.
 * Geliştirmede tanımlı değilse her masa ID'si kabul edilir.
 * Böylece kimse rastgele masa ID'leriyle sunucu belleğini dolduramaz.
 */
const ALLOWED_TABLES = (() => {
  const raw = process.env.ALLOWED_TABLES || (process.env.NODE_ENV === 'production' ? 'table-1,table-2,table-3,table-4,table-5' : '');
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
})();

/** Bir soketin saniyede gönderebileceği en çok olay sayısı. */
const MAX_EVENTS_PER_SECOND = 15;

/**
 * Masalara rastgele atanan krupiyeler. Adlar index.html içindeki DEALERS listesiyle
 * birebir aynı olmalıdır (görünüm ve konuşma tarzı orada tanımlı).
 */
const DEALER_NAMES = Object.freeze([
  'Kaan', 'Enes', 'Cenk', 'Emre', 'Burak', 'Mert', 'Arda', 'Selim', 'Tolga', 'Barış', 'Onur', 'Yiğit',
  'Gazanfer', 'Selma', 'Gürcan',
]);

/** Krupiye değiştirme oylaması. */
const DEALER_VOTE_DURATION_MS = 20_000;   // oylama süresi
const DEALER_VOTE_COOLDOWN_MS = 30_000;   // bir oylama bittikten sonra yenisi için bekleme
const DEALER_CHANGE_ANIMATION_MS = 2600;  // istemcideki değişim animasyonu süresi

/** Sohbet sınırları. */
const CHAT_MAX_LENGTH = 200;       // karakter
const CHAT_HISTORY_SIZE = 50;      // masa başına saklanan mesaj
const CHAT_MIN_INTERVAL_MS = 1200; // aynı oyuncunun iki mesajı arasındaki en kısa süre

/**
 * Giriş zorunlu mu? `REQUIRE_AUTH=true/false` ile belirlenir.
 * Tanımsızsa: canlıda (NODE_ENV=production) zorunlu, geliştirmede değil.
 */
const REQUIRE_AUTH = process.env.REQUIRE_AUTH
  ? process.env.REQUIRE_AUTH.toLowerCase() !== 'false'
  : process.env.NODE_ENV === 'production';

/* -------------------------------------------------------------------------- */
/* Hata türleri ve yardımcılar                                                */
/* -------------------------------------------------------------------------- */

/** İstemciye gösterilmesi güvenli hata. */
class ClientError extends Error {
  /**
   * @param {string} code Makine tarafından okunabilir kod
   * @param {string} message İstemciye gösterilecek mesaj
   */
  constructor(code, message) {
    super(message);
    this.name = 'ClientError';
    this.code = code;
  }
}

/**
 * Yalnızca modül yoksa sessizce `{}` döndürür; modül içindeki gerçek hatalar
 * yeniden fırlatılır.
 * @param {string} path
 * @returns {Record<string, any>}
 */
function safeRequire(path) {
  try {
    return require(path);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(path)) return {};
    throw err;
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {string} tableId */
const roomName = (tableId) => `table:${tableId}`;

/**
 * Hesap gerektiren işlemler için: yalnızca doğrulanmış (token ile giren) oyuncular.
 * @param {import('socket.io').Socket} socket
 */
function requireAccount(socket) {
  if (!socket.data.authed) throw new ClientError('AUTH_REQUIRED', 'Bu özellik için giriş yapmalısınız.');
}

/* -------------------------------------------------------------------------- */
/* Doğrulayıcılar                                                             */
/* -------------------------------------------------------------------------- */

const validate = {
  /** @param {unknown} v */
  tableId(v) {
    if (typeof v !== 'string' || !TABLE_ID_PATTERN.test(v)) {
      throw new ClientError('INVALID_TABLE_ID', 'Geçersiz masa kimliği.');
    }
    if (ALLOWED_TABLES && !ALLOWED_TABLES.has(v)) {
      throw new ClientError('TABLE_NOT_ALLOWED', 'Bu masa mevcut değil.');
    }
    return v;
  },
  /** @param {unknown} v */
  seatIndex(v) {
    if (!Number.isInteger(v) || v < 0 || v > MAX_SEAT_INDEX) {
      throw new ClientError('INVALID_SEAT', 'Geçersiz koltuk numarası.');
    }
    return v;
  },
  /** @param {unknown} v */
  amount(v) {
    if (!Number.isSafeInteger(v) || v <= 0) {
      throw new ClientError('INVALID_BET', 'Bahis pozitif bir tam sayı olmalıdır.');
    }
    if (v < MIN_BET || v > MAX_BET) {
      throw new ClientError('BET_OUT_OF_RANGE', `Bahis ${MIN_BET} ile ${MAX_BET} arasında olmalıdır.`);
    }
    return v;
  },
  /** @param {unknown} v */
  action(v) {
    if (typeof v !== 'string' || !PLAYER_ACTIONS.includes(v)) {
      throw new ClientError('INVALID_ACTION', `Geçersiz hamle. İzin verilenler: ${PLAYER_ACTIONS.join(', ')}.`);
    }
    return v;
  },
};

/* -------------------------------------------------------------------------- */
/* MOTOR ADAPTÖRÜ  (TableManager API'sine tek temas noktası)                  */
/* -------------------------------------------------------------------------- */
/*
 * UYARI / VARSAYIMLAR — table-manager.js dosyanızı görmeden yazıldı:
 *
 *  1. `table-manager.js` `TableManager` sınıfını (named, default veya
 *     module.exports olarak) dışa aktarır ve
 *     `new TableManager({ onPayoutBatch })` ile oluşturulur.
 *  2. (Düzeltildi) Motor metotları: joinTable(playerId, tableId, profile),
 *     sit(playerId, seatIndex, buyIn), standUp(playerId), placeBet(playerId, amount),
 *     playerAction(playerId, action), leaveTable(playerId), getTableState(tableId),
 *     getLegalActions(playerId), createTable(tableId, config).
 *  3. Motor hata durumunda ya `throw` eder ya da `{ ok: false, error }` döndürür.
 *  4. `getTableState(tableId, viewerPlayerId)` o oyuncuya gösterilecek
 *     durumu döndürür (krupiyenin kapalı kartı gizlenmiş olmalı). Motor
 *     ikinci argümanı yok sayarsa herkese aynı durum gider.
 *  5. Motor bir EventEmitter ise ve aşağıdaki olaylardan birini yayarsa
 *     (zamanlayıcı kaynaklı tur ilerlemeleri için) odaya otomatik yayın yapılır.
 *
 * Adlar farklıysa yalnızca `METHOD_CANDIDATES` ve `MANAGER_UPDATE_EVENTS`
 * tablolarını düzenlemeniz yeterlidir. Aday bulunamazsa sunucu açılışta
 * hangi adların denendiğini belirten bir hatayla durur.
 */

/** @type {Record<string, string[]>} */
const METHOD_CANDIDATES = {
  join: ['joinTable', 'join', 'addSpectator'], // opsiyonel
  sit: ['sitDown', 'sit', 'takeSeat'],
  stand: ['standUp', 'stand_up', 'leaveSeat'],
  bet: ['placeBet', 'bet'],
  action: ['playerAction', 'handleAction', 'act'],
  leave: ['leaveTable', 'leave', 'removePlayer'],
  state: ['getTableState', 'getState', 'getPublicState', 'serializeTable'],
};

/** `playerAction` yoksa denenecek hamle bazlı metotlar. */
const ACTION_METHOD_CANDIDATES = {
  hit: ['hit'],
  stand: ['stand'],
  double: ['double', 'doubleDown'],
  split: ['split'],
};

/** Motorun yayabileceği güncelleme olayı adayları. */
const MANAGER_UPDATE_EVENTS = ['tableState', 'tableUpdate', 'table_update', 'stateChanged', 'update'];

/**
 * @param {object} manager
 * @param {string[]} names
 * @returns {Function | null}
 */
function findMethod(manager, names) {
  for (const name of names) {
    if (typeof manager[name] === 'function') return manager[name].bind(manager);
  }
  return null;
}

/**
 * Motor çağrısının sonucunu normalleştirir; `{ ok:false }` ve fırlatılan
 * hataları `ClientError`'a çevirir. Programlama hataları (TypeError vb.) ve
 * ödeme hataları istemciye ham haliyle gösterilmez.
 *
 * @template T
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
async function callEngine(fn) {
  let result;
  try {
    result = await fn();
  } catch (err) {
    if (err instanceof ClientError) throw err;
    const isInternal =
      !(err instanceof Error) ||
      err instanceof TypeError ||
      err instanceof ReferenceError ||
      err instanceof RangeError ||
      err.name === 'PayoutError';
    if (isInternal) throw err;
    throw new ClientError('ENGINE_REJECTED', err.message || 'İstek reddedildi.');
  }

  if (isPlainObject(result) && result.ok === false) {
    const reason = result.error?.message ?? result.error ?? result.message;
    throw new ClientError('ENGINE_REJECTED', typeof reason === 'string' ? reason : 'İstek reddedildi.');
  }
  return result;
}

/**
 * TableManager örneğini sabit bir arayüze sarar.
 *
 * @param {object} manager
 * @returns {{
 *   join: (tableId: string, playerId: string) => Promise<unknown>,
 *   sit: (tableId: string, playerId: string, seatIndex: number, opts: { balance: number }) => Promise<unknown>,
 *   stand: (tableId: string, playerId: string) => Promise<unknown>,
 *   bet: (tableId: string, playerId: string, amount: number) => Promise<unknown>,
 *   action: (tableId: string, playerId: string, action: string) => Promise<unknown>,
 *   leave: (tableId: string, playerId: string) => Promise<unknown>,
 *   getState: (tableId: string, viewerPlayerId: string) => Promise<unknown>,
 * }}
 */
function createEngineAdapter(manager) {
  const resolved = {};
  const missing = [];
  for (const [key, names] of Object.entries(METHOD_CANDIDATES)) {
    resolved[key] = findMethod(manager, names);
    if (!resolved[key] && key !== 'join' && key !== 'action') {
      missing.push(`${key} (denenen: ${names.join(', ')})`);
    }
  }

  const perAction = {};
  for (const [action, names] of Object.entries(ACTION_METHOD_CANDIDATES)) {
    perAction[action] = findMethod(manager, names);
  }
  if (!resolved.action && Object.values(perAction).some((fn) => !fn)) {
    missing.push(
      `action (playerAction/handleAction/act veya hit/stand/double/split metotlarının hepsi bulunamadı)`
    );
  }

  if (missing.length > 0) {
    throw new Error(
      `[server] TableManager API uyumsuzluğu. Bulunamayan metotlar: ${missing.join('; ')}. ` +
        'METHOD_CANDIDATES tablosunu table-manager.js ile eşleştirin.'
    );
  }

  const createTable = findMethod(manager, ['createTable']);
  const legalActions = findMethod(manager, ['getLegalActions']);

  if (!resolved.join) {
    console.warn('[server] Uyarı: joinTable/join metodu bulunamadı; oyuncular masaya bağlanamayabilir.');
  }

  // NOT: Motorun sit/standUp/placeBet/playerAction/leaveTable metotları masa ID'si
  // ALMAZ; oyuncu hangi masada olduğunu joinTable ile öğrenir. Bu yüzden aşağıda
  // tableId yalnızca join ve getState için kullanılır.
  return {
    // joinTable(playerId, tableId, { name, wallet }): cüzdan = Supabase bakiyesi (tam sayıya indirilir)
    join: async (tableId, playerId, balance = 1000, name = playerId) => {
      if (createTable) {
        try {
          await createTable(tableId);
        } catch (e) {
          // Masa zaten varsa sorun yok; başka hatalar (örn. masa limiti) istemciye gider.
          if (e?.code !== 'TABLE_EXISTS') return callEngine(() => { throw e; });
        }
      }
      if (!resolved.join) return undefined;
      const wallet = Math.max(0, Math.floor(Number(balance) || 0));
      const profile = { name, wallet, balance: wallet };
      return callEngine(() => resolved.join(playerId, tableId, profile));
    },

    // sit(playerId, seatIndex[, buyIn]): buyIn verilmezse motor tüm cüzdanı masaya getirir
    sit: (_tableId, playerId, seatIndex) =>
      callEngine(() => resolved.sit(playerId, seatIndex)),

    // standUp(playerId)
    stand: (_tableId, playerId) => callEngine(() => resolved.stand(playerId)),

    // placeBet(playerId, amount)
    bet: (_tableId, playerId, amount) => callEngine(() => resolved.bet(playerId, amount)),

    // playerAction(playerId, action)
    action: (_tableId, playerId, action) =>
      callEngine(() => (resolved.action ? resolved.action(playerId, action) : perAction[action](playerId))),

    // leaveTable(playerId)
    leave: (_tableId, playerId) => callEngine(() => resolved.leave(playerId)),

    // getTableState(tableId) + (varsa) oyuncuya özel geçerli hamleler
    getState: async (tableId, viewerPlayerId) => {
      const state = await callEngine(() => resolved.state(tableId));
      if (!legalActions || !viewerPlayerId || !isPlainObject(state)) return state;
      try {
        const legal = await legalActions(viewerPlayerId);
        const list = Array.isArray(legal) ? legal : Array.isArray(legal?.actions) ? legal.actions : null;
        if (list) return { ...state, allowedActions: list };
      } catch {
        // Oyuncu oturmuyor ya da sırası değil: hamle listesi eklenmez.
      }
      return state;
    },
  };
}

/**
 * `TableManager`'ı oluşturur ve ödeme işleyicisini bağlar.
 * @returns {object}
 */
function createTableManager() {
  const mod = require('./table-manager');
  const TableManager = mod.TableManager ?? mod.default ?? mod;
  return new TableManager({ onPayoutBatch: createPayoutHandler() });
}

/* -------------------------------------------------------------------------- */
/* Kimlik                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Soket için oyuncu kimliğini çözer.
 *
 * VARSAYILAN (yalnızca geliştirme için): `handshake.auth.playerId` istemci
 * tarafından gönderildiği için sahtelenebilir. Üretimde burada
 * `handshake.auth.token` değerini (ör. Supabase JWT) doğrulayıp kimliği
 * ondan türetin.
 *
 * @param {import('socket.io').Socket} socket
 * @returns {string | null}
 */
function resolvePlayerId(socket) {
  const id = socket.handshake?.auth?.playerId;
  return typeof id === 'string' && PLAYER_ID_PATTERN.test(id) ? id : null;
}

/* -------------------------------------------------------------------------- */
/* Sunucu                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * `CLIENT_URL` (virgülle ayrılmış olabilir) için CORS origin değerini üretir.
 * Tanımsızsa: geliştirmede her origin'e izin verilir, üretimde engellenir.
 * @returns {string[] | boolean}
 */
function resolveCorsOrigin() {
  const raw = process.env.CLIENT_URL;
  if (raw) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (process.env.NODE_ENV === 'production') {
    console.warn('[server] CLIENT_URL tanımlı değil; çapraz kaynak istekleri engelleniyor.');
    return false;
  }
  return true;
}

/**
 * Express + Socket.io uygulamasını kurar (dinlemeyi başlatmaz).
 * @returns {{ app: import('express').Express, server: import('http').Server, io: import('socket.io').Server, manager: object }}
 */
function createApp() {
  const corsOrigin = resolveCorsOrigin();

  const app = express();
  app.use(cors({ origin: corsOrigin }));
  app.use(express.json({ limit: '10kb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', uptime: Math.round(process.uptime()), timestamp: new Date().toISOString() });
  });

  // Arayüzü aynı sunucudan yayınla (tek adres, CORS sorunu yok).
  // Bilerek yalnızca index.html sunulur; klasörün geri kalanı (.env dahil) dışarı açılmaz.
  app.get(['/', '/index.html'], (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
  // Gizlilik politikası sayfası (Google girişinin yayına alınması için gerekli).
  app.get('/privacy', (_req, res) => res.sendFile(path.join(__dirname, 'privacy.html')));

  // Arayüzün giriş ekranı için herkese açık ayarlar. (anon anahtar gizli DEĞİLDİR;
  // gizli olan service_role anahtarı asla buradan verilmez.)
  app.get('/config', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      supabaseUrl: process.env.SUPABASE_URL || null,
      supabaseAnonKey: process.env.SUPABASE_ANON_KEY || null,
      authRequired: REQUIRE_AUTH,
      tables: ALLOWED_TABLES ? [...ALLOWED_TABLES] : null,
    });
  });

  const server = http.createServer(app);
  const io = new Server(server, {
    maxHttpBufferSize: 1e5, // 100 KB: büyük yük gönderip belleği şişirmeyi önler
    cors: { origin: corsOrigin, methods: ['GET', 'POST'] },
  });

  const manager = createTableManager();
  const engine = createEngineAdapter(manager);

  /**
   * Odadaki her sokete, o soketin oyuncusuna özel masa durumunu yollar.
   * @param {string} tableId
   */
  async function broadcastTable(tableId) {
    try {
      const sockets = await io.in(roomName(tableId)).fetchSockets();
      await Promise.all(
        sockets.map(async (s) => {
          try {
            s.emit('table_update', await engine.getState(tableId, s.data.playerId));
          } catch (err) {
            console.error(`[server] table_update üretilemedi (masa: ${tableId}):`, err);
          }
        })
      );
    } catch (err) {
      console.error(`[server] Yayın başarısız (masa: ${tableId}):`, err);
    }
  }

  /**
   * Oyuncunun güncel bakiyesini okur. Önce bekleyen ödemeleri Supabase'e yazdırır
   * (aksi halde yeni katılan oyuncu eski bakiyeyle başlar). Geliştirme ortamında
   * okunamazsa 1000 kullanılır.
   * @param {string} pid
   * @returns {Promise<number>}
   */
  async function readBalance(pid, { flush = true } = {}) {
    if (flush && typeof manager.flushPayouts === 'function') {
      try {
        await manager.flushPayouts();
      } catch (err) {
        console.warn('[server] Bekleyen ödemeler yazılamadı:', err.message);
      }
    }
    try {
      return await getPlayerBalance(pid);
    } catch (err) {
      if (process.env.NODE_ENV === 'production') throw err;
      console.warn('[server] Bakiye okunamadı, test bakiyesi 1000 kullanılıyor:', err.message);
      return 1000;
    }
  }

  /** playerId -> o oyuncunun GÜNCEL soket kimliği (tek oturum kuralı için). */
  const activeSockets = new Map();

  /** Masa sohbeti: masa başına son CHAT_HISTORY_SIZE mesaj (bellekte, kalıcı değil). */
  const chatHistory = new Map();
  let chatSeq = 0;

  /**
   * Sohbet metnini temizler: kontrol karakterleri atılır, boşluklar sadeleşir, uzunluk sınırlanır.
   * (HTML kaçışı istemcide yapılır; burada metin olduğu gibi tutulur.)
   * @param {unknown} v
   * @returns {string}
   */
  function cleanChatText(v) {
    if (typeof v !== 'string') throw new ClientError('INVALID_CHAT', 'Mesaj metin olmalıdır.');
    const text = v
      .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) throw new ClientError('EMPTY_CHAT', 'Boş mesaj gönderilemez.');
    return [...text].slice(0, CHAT_MAX_LENGTH).join('');
  }

  /** masa kimliği -> o masanın krupiyesi (sunucu açılırken dağıtılır; oylamayla değişir). */
  const tableDealers = new Map();
  /** masa kimliği -> devam eden krupiye oylaması. */
  const dealerVotes = new Map();
  /** masa kimliği -> son oylamanın bittiği zaman (bekleme süresi için). */
  const dealerVoteCooldown = new Map();

  /** @template T @param {T[]} list @returns {T[]} */
  function shuffle(list) {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  /** Sunucu açılırken her masaya farklı bir krupiye rastgele atar. */
  function distributeDealers() {
    if (!ALLOWED_TABLES) return; // serbest masa modu: krupiye ilk katılımda seçilir
    const shuffled = shuffle(DEALER_NAMES);
    [...ALLOWED_TABLES].forEach((tableId, i) => tableDealers.set(tableId, shuffled[i % shuffled.length]));
  }

  /**
   * Masa için (mevcut krupiye hariç, mümkünse başka masalarda olmayan) rastgele bir krupiye seçer.
   * @param {string} tableId
   * @returns {string}
   */
  function pickDealer(tableId) {
    const current = tableDealers.get(tableId);
    const usedElsewhere = new Set();
    for (const [id, n] of tableDealers) if (id !== tableId) usedElsewhere.add(n);
    let pool = DEALER_NAMES.filter((n) => n !== current && !usedElsewhere.has(n));
    if (pool.length === 0) pool = DEALER_NAMES.filter((n) => n !== current);
    if (pool.length === 0) pool = [...DEALER_NAMES];
    return pool[Math.floor(Math.random() * pool.length)];
  }

  /**
   * Masanın krupiyesini döndürür; yoksa rastgele seçip kaydeder.
   * Aynı masadaki herkes aynı krupiyeyi görür.
   * @param {string} tableId
   * @returns {string}
   */
  function assignDealer(tableId) {
    let name = tableDealers.get(tableId);
    if (!name) {
      name = pickDealer(tableId);
      tableDealers.set(tableId, name);
    }
    return name;
  }

  /* ---- Krupiye değiştirme oylaması ---- */

  /**
   * Bir oyuncunun gördüğü oylama özeti.
   * @param {string} tableId
   * @param {string} pid
   */
  function dealerVoteSnapshot(tableId, pid) {
    const v = dealerVotes.get(tableId);
    if (!v) return null;
    return {
      tableId,
      requestedBy: v.requestedBy,
      yes: v.yes.size,
      no: v.no.size,
      total: v.eligible.size,
      needed: Math.floor(v.eligible.size / 2) + 1,
      endsAt: v.endsAt,
      canVote: v.eligible.has(pid) && !v.yes.has(pid) && !v.no.has(pid),
      myVote: v.yes.has(pid) ? 'yes' : v.no.has(pid) ? 'no' : null,
    };
  }

  /** @param {string} tableId */
  async function broadcastDealerVote(tableId) {
    try {
      const sockets = await io.in(roomName(tableId)).fetchSockets();
      for (const s of sockets) {
        const snap = dealerVoteSnapshot(tableId, s.data.playerId);
        if (snap) s.emit('dealer_vote_update', snap);
      }
    } catch (err) {
      console.error('[server] Oylama yayını başarısız:', err);
    }
  }

  /**
   * Oylamayı bitirir; kabul edildiyse yeni krupiyeyi seçer ve masaya bildirir.
   * @param {string} tableId
   * @param {boolean} passed
   * @param {string} [reason]
   */
  function finishDealerVote(tableId, passed, reason) {
    const v = dealerVotes.get(tableId);
    if (!v) return;
    clearTimeout(v.timer);
    dealerVotes.delete(tableId);
    dealerVoteCooldown.set(tableId, Date.now());

    const from = tableDealers.get(tableId) ?? null;
    let to = from;
    if (passed) {
      to = pickDealer(tableId);
      tableDealers.set(tableId, to);
    }
    io.in(roomName(tableId)).emit('dealer_vote_end', {
      tableId,
      passed,
      reason: passed ? 'accepted' : reason || 'rejected',
      yes: v.yes.size,
      no: v.no.size,
      total: v.eligible.size,
      from,
      to,
      animationMs: DEALER_CHANGE_ANIMATION_MS,
    });

    if (passed) {
      // Animasyon bittikten sonra herkesi kesin olarak güncel krupiyeyle eşitle
      // (animasyonu kaçıran / sonradan katılan istemciler için de güvenli).
      const t = setTimeout(() => {
        io.in(roomName(tableId)).emit('table_dealer', { tableId, name: tableDealers.get(tableId) });
      }, DEALER_CHANGE_ANIMATION_MS);
      t.unref?.();
    }
  }

  /**
   * Oylamanın sonucunu değerlendirir.
   * Kabul: evet oyları odadaki kişilerin yarısından fazla. Ret: artık yeterli evet toplanamaz.
   * @param {string} tableId
   * @param {boolean} [final] süre doldu
   */
  async function evaluateDealerVote(tableId, final = false) {
    const v = dealerVotes.get(tableId);
    if (!v) return;
    const total = v.eligible.size;
    if (total === 0) {
      clearTimeout(v.timer);
      dealerVotes.delete(tableId);
      return;
    }
    const needed = Math.floor(total / 2) + 1;
    if (v.yes.size >= needed) return finishDealerVote(tableId, true);
    if (final) return finishDealerVote(tableId, false, 'timeout');
    if (total - v.no.size < needed) return finishDealerVote(tableId, false, 'rejected');
    await broadcastDealerVote(tableId);
  }

  /**
   * Masadaki bir oyuncu krupiye değiştirme oylaması başlatır (başlatan otomatik "evet" sayılır).
   * @param {import('socket.io').Socket} socket
   */
  async function startDealerVote(socket) {
    const tableId = socket.data.tableId;
    const pid = socket.data.playerId;
    if (dealerVotes.has(tableId)) {
      throw new ClientError('VOTE_IN_PROGRESS', 'Zaten devam eden bir krupiye oylaması var.');
    }
    const wait = (dealerVoteCooldown.get(tableId) ?? 0) + DEALER_VOTE_COOLDOWN_MS - Date.now();
    if (wait > 0) {
      throw new ClientError('VOTE_COOLDOWN', `Krupiyeyi tekrar değiştirmek için ${Math.ceil(wait / 1000)} sn beklemelisiniz.`);
    }

    const sockets = await io.in(roomName(tableId)).fetchSockets();
    if (dealerVotes.has(tableId)) {
      throw new ClientError('VOTE_IN_PROGRESS', 'Zaten devam eden bir krupiye oylaması var.');
    }
    const vote = {
      requestedBy: socket.data.name,
      eligible: new Set(sockets.map((s) => s.data.playerId)),
      yes: new Set([pid]),
      no: new Set(),
      endsAt: Date.now() + DEALER_VOTE_DURATION_MS,
      timer: null,
    };
    vote.timer = setTimeout(() => void evaluateDealerVote(tableId, true), DEALER_VOTE_DURATION_MS);
    vote.timer.unref?.();
    dealerVotes.set(tableId, vote);
    await evaluateDealerVote(tableId); // tek kişi varsa burada anında kabul edilir
  }

  /**
   * Oylama sırasında masadan ayrılan oyuncuyu oy hakkından çıkarır.
   * @param {string} tableId
   * @param {string} pid
   */
  async function onVoterLeft(tableId, pid) {
    const v = dealerVotes.get(tableId);
    if (!v || !v.eligible.has(pid)) return;
    v.eligible.delete(pid);
    v.yes.delete(pid);
    v.no.delete(pid);
    await evaluateDealerVote(tableId);
  }

  /**
   * Masada kimse kalmadıysa sohbeti ve açık oylamayı sıfırlar.
   * Krupiye değişmez (sunucu açılırken atanan krupiye yeniden başlatmaya kadar masada kalır).
   * @param {string} tableId
   */
  async function resetTableIfEmpty(tableId) {
    try {
      const sockets = await io.in(roomName(tableId)).fetchSockets();
      if (sockets.length === 0) {
        const v = dealerVotes.get(tableId);
        if (v) {
          clearTimeout(v.timer);
          dealerVotes.delete(tableId);
        }
        chatHistory.delete(tableId);
        if (!ALLOWED_TABLES) tableDealers.delete(tableId); // serbest modda bellek şişmesin
      }
    } catch (err) {
      console.warn('[server] Masa boş mu kontrolü başarısız:', err.message);
    }
  }

  distributeDealers();

  /**
   * İstemciye hesap özetini (ad, misafir mi, bakiye) gönderir.
   * @param {import('socket.io').Socket} socket
   * @param {{ flush?: boolean }} [opts] true ise önce bekleyen ödemeler yazılır
   */
  async function sendSession(socket, { flush = false } = {}) {
    try {
      const balance = await readBalance(socket.data.playerId, { flush });
      socket.emit('session', {
        playerId: socket.data.playerId,
        name: socket.data.name,
        isGuest: !!socket.data.isGuest,
        authed: !!socket.data.authed,
        balance,
      });
    } catch (err) {
      console.error('[server] Hesap özeti gönderilemedi:', err.message);
    }
  }

  // Motorun kendi ürettiği güncellemeler (zamanlayıcılar, kurpiyer sırası vb.)
  if (typeof manager.on === 'function') {
    for (const eventName of MANAGER_UPDATE_EVENTS) {
      manager.on(eventName, (payload) => {
        const tableId = typeof payload === 'string' ? payload : payload?.tableId ?? payload?.id;
        if (typeof tableId === 'string') void broadcastTable(tableId);
      });
    }
    // Zamanlayıcıda (yeni el, otomatik stand vb.) çıkan hatalar sessiz kalmasın.
    manager.on('timerError', (err) => console.error('[server] Motor zamanlayıcı hatası:', err));
  }

  /**
   * @param {import('socket.io').Socket} socket
   * @param {string} event
   * @param {unknown} err
   */
  function emitError(socket, event, err) {
    if (err instanceof ClientError) {
      socket.emit('error_message', { event, code: err.code, message: err.message });
      return;
    }
    console.error(`[server] "${event}" işlenirken beklenmeyen hata:`, err);
    socket.emit('error_message', { event, code: 'INTERNAL_ERROR', message: 'Beklenmeyen bir hata oluştu.' });
  }

  /**
   * Olay işleyicisini kimlik/yük doğrulaması ve hata yönetimiyle sarar.
   *
   * @param {import('socket.io').Socket} socket
   * @param {string} event
   * @param {(ctx: { playerId: string, payload: Record<string, any> }) => Promise<void>} handler
   * @param {{ requireTable?: boolean }} [opts] `requireTable`: oyuncu bir masaya katılmış olmalı
   */
  function on(socket, event, handler, { requireTable = true } = {}) {
    socket.on(event, async (payload) => {
      try {
        const playerId = socket.data.playerId;
        if (!playerId) throw new ClientError('UNAUTHORIZED', 'Kimlik doğrulaması gerekli.');

        // Basit hız sınırı: saniyede en çok MAX_EVENTS_PER_SECOND olay.
        const now = Date.now();
        const rl = socket.data.rate ?? (socket.data.rate = { t: now, n: 0 });
        if (now - rl.t > 1000) { rl.t = now; rl.n = 0; }
        if (++rl.n > MAX_EVENTS_PER_SECOND) {
          throw new ClientError('RATE_LIMITED', 'Çok hızlı istek gönderiyorsunuz, lütfen yavaşlayın.');
        }

        const body = payload === undefined || payload === null ? {} : payload;
        if (!isPlainObject(body)) throw new ClientError('INVALID_PAYLOAD', 'Geçersiz istek gövdesi.');

        if (requireTable) {
          const current = socket.data.tableId;
          if (!current) throw new ClientError('NOT_IN_TABLE', 'Önce bir masaya katılmalısınız.');
          if (body.tableId !== undefined && body.tableId !== current) {
            throw new ClientError('FORBIDDEN', 'Bu masada işlem yapma yetkiniz yok.');
          }
        }

        await handler({ playerId, payload: body });
      } catch (err) {
        emitError(socket, event, err);
      }
    });
  }

  /**
   * Soketi mevcut masadan ayırır (motor + oda + soket durumu).
   * @param {import('socket.io').Socket} socket
   * @returns {Promise<string | null>} Ayrılınan masanın kimliği
   */
  async function detachFromTable(socket) {
    const tableId = socket.data.tableId;
    if (!tableId) return null;
    // Yalnızca oyuncunun GÜNCEL soketi motordan çıkarabilir. Eski/kopmuş bir soketin geç
    // gelen "disconnect"i, aynı oyuncunun yeni bağlantısını masadan atmasın.
    const isOwner = activeSockets.get(socket.data.playerId) === socket.id;
    try {
      if (isOwner) await engine.leave(tableId, socket.data.playerId);
    } finally {
      socket.leave(roomName(tableId));
      socket.data.tableId = null;
      if (isOwner) void onVoterLeft(tableId, socket.data.playerId);
    }
    return isOwner ? tableId : null;
  }

  // Bağlantı kurulurken kimlik doğrulama
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token === 'string' && token) {
        const user = await verifyAccessToken(token);
        if (!user) return next(new Error('INVALID_TOKEN'));
        Object.assign(socket.data, { playerId: user.id, name: user.name, isGuest: user.isGuest, authed: true });
        return next();
      }
      if (REQUIRE_AUTH) return next(new Error('AUTH_REQUIRED'));
      return next(); // geliştirme: eski playerId yöntemi
    } catch (err) {
      console.error('[server] Kimlik doğrulama hatası:', err);
      // GEÇİCİ TEŞHİS: sebebi istemciye de gösterir. Sorun çözülünce `data` satırı silinebilir.
      const failure = new Error('AUTH_FAILED');
      failure.data = { detail: String(err && err.message ? err.message : err).slice(0, 200) };
      return next(failure);
    }
  });

  io.on('connection', (socket) => {
    if (!socket.data.authed) {
      // Geliştirme modu: istemcinin söylediği playerId (doğrulanmaz!)
      const legacyId = resolvePlayerId(socket);
      socket.data.playerId = legacyId;
      socket.data.name = legacyId;
      socket.data.isGuest = false;
    }
    const playerId = socket.data.playerId;
    socket.data.tableId = null;

    if (!playerId) {
      socket.emit('error_message', {
        event: 'connection',
        code: 'UNAUTHORIZED',
        message: 'Geçerli bir playerId ile bağlanmalısınız.',
      });
    } else {
      // Tek oturum: aynı hesapla yeni bağlantı gelirse eskisi kapatılır.
      const previousId = activeSockets.get(playerId);
      activeSockets.set(playerId, socket.id);
      if (previousId && previousId !== socket.id) {
        const old = io.sockets?.sockets?.get?.(previousId);
        if (old) {
          old.emit('error_message', {
            event: 'connection',
            code: 'SESSION_REPLACED',
            message: 'Hesabınıza başka bir yerden giriş yapıldı.',
          });
          old.disconnect(true);
        }
      }
      void sendSession(socket);
    }

    on(
      socket,
      'join_table',
      async ({ playerId: pid, payload }) => {
        const tableId = validate.tableId(payload.tableId);

        if (socket.data.tableId && socket.data.tableId !== tableId) {
          const previous = await detachFromTable(socket);
          if (previous) {
            await resetTableIfEmpty(previous);
            await broadcastTable(previous);
          }
        }

        await engine.join(tableId, pid, await readBalance(pid), socket.data.name);
        socket.join(roomName(tableId));
        socket.data.tableId = tableId;
        socket.emit('table_dealer', { tableId, name: assignDealer(tableId) });
        socket.emit('chat_history', chatHistory.get(tableId) ?? []);
        const voteSnap = dealerVoteSnapshot(tableId, pid);
        if (voteSnap) socket.emit('dealer_vote_update', voteSnap);
        await broadcastTable(tableId);
      },
      { requireTable: false }
    );

    // Oyun içi sohbet: yalnızca masadaki herkese gider.
    on(socket, 'chat_send', async ({ payload }) => {
      const tableId = socket.data.tableId;
      const text = cleanChatText(payload.text);

      const now = Date.now();
      if (now - (socket.data.lastChatAt ?? 0) < CHAT_MIN_INTERVAL_MS) {
        throw new ClientError('CHAT_TOO_FAST', 'Çok hızlı mesaj gönderiyorsunuz.');
      }
      socket.data.lastChatAt = now;

      const msg = {
        id: ++chatSeq,
        playerId: socket.data.playerId,
        name: socket.data.name,
        text,
        ts: now,
      };
      const list = chatHistory.get(tableId) ?? [];
      list.push(msg);
      if (list.length > CHAT_HISTORY_SIZE) list.splice(0, list.length - CHAT_HISTORY_SIZE);
      chatHistory.set(tableId, list);

      io.in(roomName(tableId)).emit('chat_message', msg);
    });

    // Krupiye değiştirme oylaması (masadaki herkes oy kullanır).
    on(socket, 'dealer_change_request', async () => {
      await startDealerVote(socket);
    });

    on(socket, 'dealer_vote', async ({ playerId: pid, payload }) => {
      const tableId = socket.data.tableId;
      const v = dealerVotes.get(tableId);
      if (!v) throw new ClientError('NO_VOTE', 'Şu an devam eden bir oylama yok.');
      if (typeof payload.accept !== 'boolean') throw new ClientError('INVALID_PAYLOAD', 'Geçersiz oy.');
      if (!v.eligible.has(pid)) throw new ClientError('NOT_ELIGIBLE', 'Bu oylamaya sonradan katıldığınız için oy kullanamazsınız.');
      if (v.yes.has(pid) || v.no.has(pid)) throw new ClientError('ALREADY_VOTED', 'Zaten oy kullandınız.');
      (payload.accept ? v.yes : v.no).add(pid);
      await evaluateDealerVote(tableId);
    });

    on(socket, 'sit_down', async ({ playerId: pid, payload }) => {
      const tableId = socket.data.tableId;
      const seatIndex = validate.seatIndex(payload.seatIndex);
      await engine.sit(tableId, pid, seatIndex);
      await broadcastTable(tableId);
    });

    on(socket, 'stand_up', async ({ playerId: pid }) => {
      const tableId = socket.data.tableId;
      await engine.stand(tableId, pid);
      await broadcastTable(tableId);
    });

    on(socket, 'place_bet', async ({ playerId: pid, payload }) => {
      const tableId = socket.data.tableId;
      const amount = validate.amount(payload.amount);
      await engine.bet(tableId, pid, amount);
      await broadcastTable(tableId);
    });

    on(socket, 'player_action', async ({ playerId: pid, payload }) => {
      const tableId = socket.data.tableId;
      const action = validate.action(payload.action);
      await engine.action(tableId, pid, action);
      await broadcastTable(tableId);
    });

    on(socket, 'leave_table', async () => {
      const tableId = await detachFromTable(socket);
      if (tableId) {
        await resetTableIfEmpty(tableId);
        await broadcastTable(tableId);
      }
    });

    // --- Hesap özeti ve günlük ödül (masada olmak gerekmez) ---
    on(socket, 'get_session', async () => { await sendSession(socket, { flush: true }); }, { requireTable: false });

    on(
      socket,
      'get_daily_reward',
      async () => {
        requireAccount(socket);
        socket.emit('daily_reward', await getDailyRewardStatus(socket.data.playerId));
      },
      { requireTable: false }
    );

    on(
      socket,
      'claim_daily_reward',
      async () => {
        requireAccount(socket);
        // Ödül Supabase'deki bakiyeye eklenir; masada oturan oyuncunun cüzdanı etkilenmez.
        if (socket.data.tableId) throw new ClientError('IN_TABLE', 'Ödülü almak için önce masadan ayrılın.');
        const result = await claimDailyReward(socket.data.playerId);
        socket.emit('daily_reward', result);
        if (result?.status === 'claimed') await sendSession(socket, { flush: true });
      },
      { requireTable: false }
    );

    socket.on('disconnect', async () => {
      try {
        const tableId = await detachFromTable(socket);
        if (activeSockets.get(socket.data.playerId) === socket.id) activeSockets.delete(socket.data.playerId);
        if (tableId) {
          await resetTableIfEmpty(tableId);
          await broadcastTable(tableId);
        }
      } catch (err) {
        console.error('[server] Bağlantı kopması temizliği başarısız:', err);
      }
    });
  });

  return { app, server, io, manager };
}

/* -------------------------------------------------------------------------- */
/* Başlatma                                                                   */
/* -------------------------------------------------------------------------- */

/** Sunucuyu başlatır ve kapanış sinyallerini bağlar. */
function start() {
  const { server, io, manager } = createApp();
  const port = Number(process.env.PORT) || 3000;

  server.listen(port, () => {
    console.log(`[server] ${port} portunda dinleniyor.`);
    if (!REQUIRE_AUTH && process.env.NODE_ENV === 'production') {
      console.warn(
        '[server] UYARI: REQUIRE_AUTH=false iken oyuncu kimliği (playerId) istemciden geldiği gibi ' +
          'kabul ediliyor, doğrulanmıyor. Herkese açık yayında REQUIRE_AUTH kapatılmamalı.'
      );
    }
    if (REQUIRE_AUTH && !process.env.SUPABASE_ANON_KEY) {
      console.warn('[server] UYARI: SUPABASE_ANON_KEY tanımlı değil; giriş ekranı çalışmayacak.');
    }
    console.log(`[server] Giriş zorunlu: ${REQUIRE_AUTH ? 'evet' : 'hayır (geliştirme modu)'}`);
  });

  const shutdown = (signal) => {
    console.log(`[server] ${signal} alındı, kapatılıyor...`);
    for (const name of ['shutdown', 'destroy', 'dispose']) {
      if (typeof manager[name] === 'function') {
        try {
          manager[name]();
        } catch (err) {
          console.error('[server] Motor kapatılırken hata:', err);
        }
        break;
      }
    }
    io.close(() => server.close(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) start();

module.exports = { createApp, createEngineAdapter, ClientError };
