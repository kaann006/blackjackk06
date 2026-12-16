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
 *   chat_send     { text }   (en fazla 200 karakter; sunucuda içerik/spam/hız denetimi yapılır)
 *   chat_report, chat_delete, block_user, unblock_user, get_blocks, get_privacy, set_privacy  (moderation.js)
 *   get_session   {}         -> 'session'
 *   get_daily_reward {}      -> 'daily_reward'
 *   claim_daily_reward {}    -> 'daily_reward' (+ 'session')  (yalnızca masada değilken)
 *   leave_table   {}
 *
 * Sunucu -> istemci:
 *   chat_message  { id, tableId, playerId, name, text, ts }  (yalnızca o masanın odasına; gönderenini engelleyen oyunculara gitmez)
 *   chat_deleted  { tableId, id }  (gönderen kendi mesajını silince o masanın odasına)
 *   chat_history  { tableId, messages: [...] }  (masaya katılan sokete, son 50 mesaj; alıcının engellediklerinin mesajları çıkarılır)
 *   session       { name, isGuest, balance }
 *   daily_reward  { status: available|wait|completed|guest|claimed, ... }
 *   table_update  masa durumu (odadaki her sokete, o oyuncunun görünümüyle)
 *   error_message { event, code, message } (yalnızca ilgili sokete)
 *
 * Kimlik: SUPABASE_URL + SUPABASE_ANON_KEY tanımlıysa her bağlantı `handshake.auth.token`
 * (Supabase erişim token'ı) ile doğrulanır; oyuncu kimliği token'daki kullanıcı kimliğidir.
 * Tanımlı değilse yalnızca geliştirmede `handshake.auth.playerId` kabul edilir.
 * Tarayıcı `GET /config` ile Supabase adresini ve anon anahtarı alıp giriş ekranını açar.
 */

require('dotenv').config();

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const { createPayoutHandler, getPlayerBalance, getSupabase } = require('./supabase-payout');
const { attachLobbyHub } = require('./lobby-hub');
const { attachSocial } = require('./social');
const { createAdmin } = require('./admin');
const { createModeration } = require('./moderation');
const { createDealerManager, isSafePhase, seatedPlayerIds, DealerError } = require('./dealers');
const { AuthError, RewardError, createTokenVerifier, createAccountService } = require('./account');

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
 * Canlıda (NODE_ENV=production) tanımlı değilse table-1 ... table-5 (5 masa hedefi).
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

/* Masa sohbeti sınırları */
const CHAT_MAX_LENGTH = 200; // tek mesajın en çok karakter sayısı
const CHAT_HISTORY_SIZE = 50; // masa başına bellekte tutulan son mesaj sayısı
const CHAT_MIN_INTERVAL_MS = 600; // bir soketin iki mesajı arasındaki en kısa süre
const CHAT_MAX_TABLES = 100; // geliştirmede sınırsız masa ID'siyle belleğin şişmesini önler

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
    join: async (tableId, playerId, balance = 1000, displayName = playerId) => {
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
      const profile = { name: displayName, wallet, balance: wallet };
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
function createTableManager(onPayoutBatch) {
  const mod = require('./table-manager');
  const TableManager = mod.TableManager ?? mod.default ?? mod;
  return new TableManager({ onPayoutBatch: onPayoutBatch ?? createPayoutHandler() });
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
 * @param {{ verifyToken?: Function, rpc?: Function, onPayoutBatch?: Function }} [overrides] Testler için bağımlılık enjeksiyonu.
 * @returns {{ app: import('express').Express, server: import('http').Server, io: import('socket.io').Server, manager: object, authEnabled: boolean }}
 */
function createApp(overrides = {}) {
  const corsOrigin = resolveCorsOrigin();

  // Giriş: Supabase adresi + anon anahtar varsa (ya da test doğrulayıcısı verildiyse) token zorunlu.
  const authEnabled = !!(overrides.verifyToken || (process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY));
  const allowUnverified = process.env.ALLOW_UNVERIFIED_PLAYER_ID === '1';
  // Üretimde giriş yapılandırılmamışsa bağlantılar reddedilir (ALLOW_UNVERIFIED_PLAYER_ID=1 ile geçici olarak açılabilir).
  const authRequired = !allowUnverified && (authEnabled || process.env.NODE_ENV === 'production');
  const verifyToken = overrides.verifyToken ?? (authEnabled ? createTokenVerifier(getSupabase) : null);
  const account = createAccountService(overrides.rpc ?? ((name, args) => getSupabase().rpc(name, args)));

  const app = express();
  let admin = null; // yönetici paneli (aşağıda kurulur); /config ve giriş denetimi buna bakar
  app.use(cors({ origin: corsOrigin }));
  app.use(express.json({ limit: '10kb' }));

  // Tarayıcının giriş ekranını açması için gerekli herkese açık ayarlar (anon anahtar gizli değildir).
  app.get('/config', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      authRequired,
      supabaseUrl: authEnabled ? process.env.SUPABASE_URL || null : null,
      supabaseAnonKey: authEnabled ? process.env.SUPABASE_ANON_KEY || null : null,
      tables: ALLOWED_TABLES ? [...ALLOWED_TABLES] : undefined,
      ...(admin ? admin.publicState() : {}), // bakım modu + duyuru (herkese açık, sır içermez)
    });
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', uptime: Math.round(process.uptime()), timestamp: new Date().toISOString() });
  });

  // Arayüzü aynı sunucudan yayınla (tek adres, CORS sorunu yok).
  // Bilerek yalnızca index.html sunulur; klasörün geri kalanı (.env dahil) dışarı açılmaz.
  app.get(['/', '/index.html'], (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

  const server = http.createServer(app);
  const io = new Server(server, {
    maxHttpBufferSize: 1e5, // 100 KB: büyük yük gönderip belleği şişirmeyi önler
    cors: { origin: corsOrigin, methods: ['GET', 'POST'] },
  });

  const manager = createTableManager(overrides.onPayoutBatch);
  const engine = createEngineAdapter(manager);

  /* ------------------------------- Krupiyeler ------------------------------ */
  // Süreç açılışında 6 kişilik kadro karıştırılıp masalara dağıtılır (restartta yeniden).
  // Tek süreç varsayımı: birden çok sunucu örneğinde dağıtım merkezi olmalıdır.
  const dealers = createDealerManager({
    rng: overrides.dealerRng,
    voteDurationMs: overrides.voteDurationMs,
    cooldownMs: overrides.voteCooldownMs,
    emit: (event, tableId, payload) => {
      if (event === 'vote_result') io.to(roomName(tableId)).emit('dealer_vote_result', payload);

      // Masa seçim ekranındaki herkese de bildir (lobi anında güncellensin).
      if (event === 'dealer_changed') io.emit('lobby_update', { tableId, dealer: { id: payload.dealer.id, name: payload.dealer.name } });
      void broadcastTable(tableId);
    },
  });
  dealers.assignStartup(
    ALLOWED_TABLES ? [...ALLOWED_TABLES] : ['table-1', 'table-2', 'table-3', 'table-4', 'table-5']
  );

  /* ----------------------------- Masa sohbeti ----------------------------- */
  /** tableId -> son mesajlar (en eskiden en yeniye). Yalnızca bellekte tutulur. */
  const chatHistory = new Map();
  let chatSeq = 0;

  /**
   * Mesaj metnini temizler: kontrol karakterlerini atar, boşlukları sadeleştirir.
   * @param {unknown} v
   * @returns {string}
   */
  function sanitizeChatText(v) {
    if (typeof v !== 'string') throw new ClientError('INVALID_MESSAGE', 'Mesaj metin olmalıdır.');
    // eslint-disable-next-line no-control-regex
    const text = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) throw new ClientError('INVALID_MESSAGE', 'Boş mesaj gönderilemez.');
    if (text.length > CHAT_MAX_LENGTH) {
      throw new ClientError('MESSAGE_TOO_LONG', `Mesaj en fazla ${CHAT_MAX_LENGTH} karakter olabilir.`);
    }
    return text;
  }

  /**
   * Mesajı masanın geçmişine ekler ve kaydı döndürür.
   * @param {string} tableId
   * @param {string} playerId
   * @param {string} text
   * @param {string} [name] Görünen ad
   */
  function pushChat(tableId, playerId, text, name = playerId) {
    let list = chatHistory.get(tableId);
    if (!list) {
      if (chatHistory.size >= CHAT_MAX_TABLES) chatHistory.delete(chatHistory.keys().next().value);
      list = [];
      chatHistory.set(tableId, list);
    }
    chatSeq += 1;
    const message = { id: `${Date.now().toString(36)}-${chatSeq}`, tableId, playerId, name, text, ts: Date.now() };
    list.push(message);
    if (list.length > CHAT_HISTORY_SIZE) list.shift();
    return message;
  }

  /**
   * Masa mesajını odadaki her sokete AYRI AYRI yollar; mesajın göndereni o alıcı tarafından engellenmişse
   * o sokete gitmez (engel kontrolü sunucuda yapılır, istemcinin süzmesine bırakılmaz).
   * @param {string} tableId
   * @param {{playerId:string}} message
   */
  function emitChat(tableId, message) {
    const room = io.sockets.adapter.rooms.get(roomName(tableId));
    if (!room) return;
    for (const sid of room) {
      const s = io.sockets.sockets.get(sid);
      if (!s) continue;
      if (s.data.playerId !== message.playerId && moderation.isBlocked(s.data.playerId, message.playerId)) continue;
      s.emit('chat_message', message);
    }
  }

  /** moderation.js'in bellek içi masa sohbetine eriştiği dar arayüz. */
  const tableChat = {
    find: (tableId, id) => (chatHistory.get(tableId) ?? []).find((m) => m.id === id) ?? null,
    before: (tableId, id, n) => {
      const list = chatHistory.get(tableId) ?? [];
      const i = list.findIndex((m) => m.id === id);
      return i <= 0 ? [] : list.slice(Math.max(0, i - n), i);
    },
    /** Mesajı geçmişten siler ve odaya bildirir. */
    remove: (tableId, id) => {
      const list = chatHistory.get(tableId);
      const i = list ? list.findIndex((m) => m.id === id) : -1;
      if (i === -1) return false;
      list.splice(i, 1);
      io.to(roomName(tableId)).emit('chat_deleted', { tableId, id });
      return true;
    },
    occupant: (tableId, playerId) => {
      const room = io.sockets.adapter.rooms.get(roomName(tableId));
      for (const sid of room ?? []) {
        const s = io.sockets.sockets.get(sid);
        if (s && s.data.playerId === playerId) return s;
      }
      return null;
    },
  };

  /**
   * Odadaki her sokete, o soketin oyuncusuna özel masa durumunu yollar.
   * @param {string} tableId
   */
  async function broadcastTable(tableId) {
    try {
      const sockets = await io.in(roomName(tableId)).fetchSockets();
      // Masa boşaldıysa açık oylama iptal; kabul edilen değişim güvenli fazda (bahis/bekleme) uygulanır.
      const base = await engine.getState(tableId, null);
      if (seatedPlayerIds(base).length === 0) dealers.cancelTable(tableId);
      if (dealers.hasPending(tableId) && isSafePhase(base)) dealers.applyPending(tableId);
      await Promise.all(
        sockets.map(async (s) => {
          try {
            const state = await engine.getState(tableId, s.data.playerId);
            s.emit('table_update', {
              ...state,
              activeDealer: dealers.getDealer(tableId),
              pendingDealer: dealers.getPending(tableId),
              dealerVote: dealers.voteView(tableId, s.data.playerId),
            });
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
  async function readBalance(pid) {
    const withTimeout = (promise, ms, label) => {
      let t;
      return Promise.race([
        promise,
        new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label} ${ms} ms içinde yanıt vermedi`)), ms); }),
      ]).finally(() => clearTimeout(t));
    };
    if (typeof manager.flushPayouts === 'function') {
      try {
        await withTimeout(manager.flushPayouts(), 5000, 'flushPayouts');
      } catch (err) {
        console.warn('[server] Bekleyen ödemeler yazılamadı:', err.message);
      }
    }
    try {
      return await withTimeout(
        authEnabled ? account.ensureBalance(pid) : getPlayerBalance(pid),
        6000,
        'Bakiye okuma'
      );
    } catch (err) {
      console.error('[server] Bakiye okunamadı:', err.message);
      if (process.env.NODE_ENV === 'production') {
        throw new ClientError('BALANCE_UNAVAILABLE', 'Bakiye okunamadı. Supabase ayarlarını ve supabase-schema.sql kurulumunu kontrol edin.');
      }
      console.warn('[server] Test bakiyesi 1000 kullanılıyor.');
      return 1000;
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
    // Koltuktan kalkan oyuncunun cüzdanı değişti: güncel bakiyeyi o oyuncunun bağlantısına ilet.
    manager.on('walletChanged', ({ playerId: pid, wallet }) => {
      for (const sock of io.sockets.sockets.values()) {
        if (sock.data.playerId === pid && !sock.data.replaced && sock.data.user) {
          sock.emit('session', { name: sock.data.user.name, isGuest: sock.data.user.isGuest, balance: wallet });
        }
      }
    });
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
        if (socket.data.ready) await socket.data.ready; // eski oturum temizlenene kadar bekle
        if (socket.data.replaced) throw new ClientError('SESSION_REPLACED', 'Bu hesap başka bir yerde açıldı. Bu sekmeyi yenileyin.');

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
    try {
      await engine.leave(tableId, socket.data.playerId);
    } finally {
      socket.leave(roomName(tableId));
      socket.data.tableId = null;
    }
    return tableId;
  }

  // Giriş: token'ı doğrula. Başarısızsa istemcinin beklediği koddan (message) bağlantı hatası verilir.
  io.use(async (socket, next) => {
    if (!verifyToken) return authRequired ? next(new Error('AUTH_REQUIRED')) : next();
    try {
      socket.data.user = await verifyToken(socket.handshake?.auth?.token);
    } catch (err) {
      if (!(err instanceof AuthError)) console.error('[server] Token doğrulama hatası:', err);
      return next(new Error(err instanceof AuthError ? err.code : 'AUTH_UNAVAILABLE'));
    }
    // Yasaklı / uzaklaştırılmış hesap ve bakım modu denetimi (yönetici paneli).
    try {
      if (admin) await admin.checkConnect(socket.data.user);
      next();
    } catch (err) {
      next(Object.assign(new Error(err.message), err.data ? { data: err.data } : {}));
    }
  });

  /** playerId -> aktif soket (yalnızca girişli hesaplar: bir hesap = tek oturum). */
  const activeSessions = new Map();

  /** Aynı hesabın eski oturumunu masadan alır ve bilgilendirir (bağlantıyı kapatmaz: istemci yeniden bağlanıp döngüye girmesin). */
  async function replaceOldSession(old) {
    old.data.replaced = true;
    old.emit('error_message', { event: 'connection', code: 'SESSION_REPLACED', message: 'Bu hesap başka bir sekmede ya da cihazda açıldı.' });
    try {
      const tableId = await detachFromTable(old);
      if (tableId) await broadcastTable(tableId);
    } catch (err) {
      console.error('[server] Eski oturum temizlenemedi:', err);
    }
  }

  /** Oturum bilgisini (ad, misafir mi, güncel bakiye) gönderir. */
  async function sendSession(socket) {
    const user = socket.data.user;
    if (!user) return;
    let balance = null;
    try {
      balance = await readBalance(user.id);
    } catch (err) {
      console.error('[server] Oturum bakiyesi okunamadı:', err.message);
    }
    socket.emit('session', { name: user.name, isGuest: user.isGuest, balance });
  }

  /** Veritabanı hatalarını istemciye ham göstermeden ClientError'a çevirir. */
  async function rewardCall(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof RewardError) {
        console.error('[server] Ödül işlemi başarısız:', err.message);
        throw new ClientError('REWARD_UNAVAILABLE', 'Ödül şu an kullanılamıyor, lütfen sonra tekrar deneyin.');
      }
      throw err;
    }
  }

  const rpc = overrides.rpc ?? ((name, args) => getSupabase().rpc(name, args));

  // Sohbet güvenliği: engelleme, şikâyet, spam/içerik denetimi, gizlilik, mesaj silme (supabase-moderation.sql gerekir).
  // Yönetici paneli: /admin sayfası + API (supabase-admin.sql gerekir). Ceza/bakım denetimini de sağlar.
  admin = createAdmin({
    app, io, rpc, activeSessions,
    listTables: () => manager.listTables(),
    detachPlayer: async (s) => { const t = await detachFromTable(s); if (t) await broadcastTable(t); },
    verifyAdminToken: overrides.verifyAdminToken,
    refreshSession: (s) => sendSession(s),
    tableAfter: (tableId, id) => {
      const list = chatHistory.get(tableId) ?? [];
      const i = list.findIndex((m) => m.id === id);
      return i === -1 ? [] : list.slice(i + 1, i + 6).map((m) => ({ id: m.id, name: m.name, text: m.text, at: m.at ?? m.ts ?? null }));
    },
  });

  // Şikâyet gelince yöneticilere canlı bildirim (rpc'yi sarmalar; davranışı değiştirmez).
  const modRpc = async (name, args) => {
    const out = await rpc(name, args);
    if (name === 'mod_report_message' && out && !out.error) admin.onReport(out.data, args);
    return out;
  };
  const moderation = createModeration({ rpc: modRpc, ClientError, on, activeSessions, tableChat, sanctions: admin });

  // Ana menü: sıralama, profil, görevler, arkadaşlar (supabase-social.sql gerekir).
  const social = attachSocial({ manager, io, on, ClientError, activeSessions, sendSession, rpc, moderation });

  io.on('connection', (socket) => {
    const user = socket.data.user ?? null;
    const playerId = user ? user.id : resolvePlayerId(socket);
    socket.data.playerId = playerId;
    socket.data.name = user ? user.name : playerId;
    socket.data.tableId = null;

    if (user) {
      const old = activeSessions.get(playerId);
      activeSessions.set(playerId, socket);
      socket.data.ready = old && old.id !== socket.id ? replaceOldSession(old) : Promise.resolve();
      socket.data.ready.then(() => sendSession(socket));
    }

    if (!playerId) {
      socket.emit('error_message', {
        event: 'connection',
        code: 'UNAUTHORIZED',
        message: 'Geçerli bir playerId ile bağlanmalısınız.',
      });
    }

    on(
      socket,
      'join_table',
      async ({ playerId: pid, payload }) => {
        const tableId = validate.tableId(payload.tableId);
        if (admin.publicState().maintenance.on && !(await admin.isStaff(pid))) {
          throw new ClientError('MAINTENANCE', admin.publicState().maintenance.message || 'Site bakımda.');
        }

        if (socket.data.tableId && socket.data.tableId !== tableId) {
          const previous = await detachFromTable(socket);
          if (previous) await broadcastTable(previous);
        }

        await engine.join(tableId, pid, await readBalance(pid), socket.data.name);
        socket.join(roomName(tableId));
        socket.data.tableId = tableId;
        // Yalnızca bu masanın geçmişi, yalnızca katılan sokete (masalar karışmaz). Engellediklerinin mesajları çıkarılır.
        await moderation.warm(pid);
        socket.emit('chat_history', { tableId, messages: moderation.filterTableHistory(pid, chatHistory.get(tableId) ?? []) });
        await broadcastTable(tableId);
      },
      { requireTable: false }
    );

    social.registerSocket(socket);
    moderation.registerSocket(socket);

    on(socket, 'get_session', async () => { await sendSession(socket); }, { requireTable: false });

    on(socket, 'get_daily_reward', async ({ playerId: pid }) => {
      const u = socket.data.user;
      if (!u) return void socket.emit('daily_reward', { status: 'unknown_user' });
      if (u.isGuest) return void socket.emit('daily_reward', { status: 'guest' });
      socket.emit('daily_reward', await rewardCall(() => account.rewardStatus(pid)));
    }, { requireTable: false });

    on(socket, 'claim_daily_reward', async ({ playerId: pid }) => {
      const u = socket.data.user;
      if (!u) return void socket.emit('daily_reward', { status: 'unknown_user' });
      if (u.isGuest) return void socket.emit('daily_reward', { status: 'guest' });
      // Masadaki bakiye bellekte tutulur; ödül yalnızca masa dışındayken cüzdana eklenir.
      if (socket.data.tableId) throw new ClientError('LEAVE_TABLE_FIRST', 'Ödülü almak için önce masadan ayrılın.');
      const result = await rewardCall(() => account.claimReward(pid));
      socket.emit('daily_reward', result);
      if (result.status === 'claimed') await sendSession(socket);
    }, { requireTable: false });

    on(socket, 'chat_send', async ({ playerId: pid, payload }) => {
      const tableId = socket.data.tableId;
      const text = sanitizeChatText(payload.text);

      const now = Date.now();
      if (now - (socket.data.lastChatAt ?? 0) < CHAT_MIN_INTERVAL_MS) {
        throw new ClientError('RATE_LIMITED', 'Çok hızlı mesaj yazıyorsunuz, lütfen yavaşlayın.');
      }
      socket.data.lastChatAt = now;

      // Sunucu tarafı denetim: içerik (tehdit/küfür/şüpheli bağlantı/ödeme bilgisi), tekrar ve gönderim sıklığı.
      moderation.guard(socket, { channel: 'table', key: tableId, text });

      // Yalnızca gönderenin masa odasına yayınlanır (engelleyenlere gitmez); gönderen de kendi mesajını buradan alır.
      emitChat(tableId, pushChat(tableId, pid, text, socket.data.name));
    });

    // Krupiye değiştirme oylaması: sayım, eşik ve sonuç yalnızca sunucuda belirlenir.
    const dealerCall = async (fn) => {
      try { fn(); } catch (err) {
        if (err instanceof DealerError) throw new ClientError(err.code, err.message);
        throw err;
      }
    };

    on(socket, 'dealer_vote_start', async ({ playerId: pid }) => {
      const tableId = socket.data.tableId;
      const state = await engine.getState(tableId, pid);
      const connected = new Set((await io.in(roomName(tableId)).fetchSockets()).map((s) => s.data.playerId));
      const eligible = seatedPlayerIds(state).filter((id) => connected.has(id));
      await dealerCall(() => dealers.startVote(tableId, pid, eligible, { initiatorName: socket.data.name }));
    });

    on(socket, 'dealer_vote_cast', async ({ playerId: pid, payload }) => {
      const tableId = socket.data.tableId;
      if (typeof payload.voteId !== 'string') throw new ClientError('INVALID_PAYLOAD', 'Geçersiz oy isteği.');
      await dealerCall(() => dealers.castVote(tableId, payload.voteId, pid, payload.choice));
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
      if (tableId) await broadcastTable(tableId);
      await sendSession(socket); // masadan çıkınca bakiye veritabanından tazelenir
    });

    socket.on('disconnect', async () => {
      if (activeSessions.get(playerId) === socket) activeSessions.delete(playerId);
      try {
        const tableId = await detachFromTable(socket);
        if (tableId) await broadcastTable(tableId);
      } catch (err) {
        console.error('[server] Bağlantı kopması temizliği başarısız:', err);
      }
    });
  });

  // Masa seçim ekranı: aktif krupiye ve dolu koltuk sayısı (GET /tables + canlı 'lobby_update').
  attachLobbyHub(app, io, {
    seed: () => (ALLOWED_TABLES ? [...ALLOWED_TABLES] : ['table-1', 'table-2', 'table-3', 'table-4', 'table-5'])
      .map((id) => { const d = dealers.getDealer(id); return { tableId: id, dealer: { id: d.id, name: d.name } }; }),
  });

  return { app, server, io, manager, authEnabled, dealers, admin };
}

/* -------------------------------------------------------------------------- */
/* Başlatma                                                                   */
/* -------------------------------------------------------------------------- */

/** Sunucuyu başlatır ve kapanış sinyallerini bağlar. */
function start() {
  const { server, io, manager, authEnabled } = createApp();
  const port = Number(process.env.PORT) || 3000;

  server.listen(port, () => {
    console.log(`[server] ${port} portunda dinleniyor.`);
    if (!authEnabled && process.env.NODE_ENV === 'production') {
      console.warn(
        process.env.ALLOW_UNVERIFIED_PLAYER_ID === '1'
          ? '[server] UYARI: ALLOW_UNVERIFIED_PLAYER_ID=1 — oyuncu kimliği doğrulanmıyor. SUPABASE_URL ve SUPABASE_ANON_KEY tanımlayın.'
          : '[server] UYARI: SUPABASE_URL / SUPABASE_ANON_KEY tanımlı değil; giriş yapılandırılana kadar bağlantılar reddedilir.'
      );
    }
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
