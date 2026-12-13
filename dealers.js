'use strict';
/**
 * Krupiye sistemi (DEALER_SYSTEM.md): altı karakterli kadro, süreç açılışında rastgele dağıtım ve
 * masa bazlı değiştirme oylaması. Saf mantık: soket/Express bilmez; RNG, saat ve zamanlayıcı
 * enjekte edilebilir, bu yüzden dealers.test.js ile test edilir.
 *
 * Tek süreç varsayımı: atama ve oylamalar bu sürecin belleğindedir. Birden çok sunucu örneği
 * çalıştırılacaksa dağıtım merkezi bir kaynakta (DB/kilit) yapılmalıdır; burada uygulanmadı.
 */

const ROSTER = Object.freeze([
  Object.freeze({ id: 'cenk', name: 'Cenk', portraitKey: 'cenk' }),
  Object.freeze({ id: 'kaan', name: 'Kaan', portraitKey: 'kaan' }),
  Object.freeze({ id: 'enes', name: 'Enes', portraitKey: 'enes' }),
  Object.freeze({ id: 'gazanfer', name: 'Gazanfer', portraitKey: 'gazanfer' }),
  Object.freeze({ id: 'selma', name: 'Selma', portraitKey: 'selma' }),
  Object.freeze({ id: 'gurcan', name: 'Gürcan', portraitKey: 'gurcan' }),
  Object.freeze({ id: 'necla', name: 'Necla', portraitKey: 'necla' }),
]);

class DealerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DealerError';
    this.code = code;
  }
}

/**
 * @param {{
 *  roster?: readonly {id:string,name:string,portraitKey:string}[], rng?: () => number, now?: () => number,
 *  setTimer?: Function, clearTimer?: Function, voteDurationMs?: number, cooldownMs?: number,
 *  animationMs?: number, emit?: (event: string, tableId: string, payload: object) => void
 * }} [opts]
 */
function createDealerManager({
  roster = ROSTER, rng = Math.random, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  voteDurationMs = 15_000, cooldownMs = 30_000, animationMs = 2600, emit = () => {},
} = {}) {
  const byId = new Map(roster.map((d) => [d.id, d]));
  const dealers = new Map();   // tableId -> dealerId
  const pending = new Map();   // tableId -> dealerId (kabul edildi, el bitince uygulanır)
  const votes = new Map();     // tableId -> aktif oylama
  const cooldownUntil = new Map();
  const previous = new Map();  // tableId -> bir önceki krupiye (iki kişi arasında gidip gelmeyi önler)
  let seq = 0;

  const shuffle = (list) => {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };

  /** Süreç açılışında rosteri karıştırıp masalara farklı krupiye atar; kalan yedekte kalır. */
  function assignStartup(tableIds) {
    const shuffled = shuffle(roster);
    [...tableIds].forEach((tableId, i) => dealers.set(tableId, shuffled[i % shuffled.length].id));
    return { reserve: shuffled.slice(tableIds.length).map((d) => d.id) };
  }

  /** Mevcut krupiyeden farklı; mümkünse başka masalarda kullanılmayan bir krupiye seçer. */
  function pickDealer(tableId) {
    const current = dealers.get(tableId);
    const used = new Set();
    for (const [id, d] of dealers) if (id !== tableId) used.add(d);
    for (const [id, d] of pending) if (id !== tableId) used.add(d);
    const free = roster.filter((d) => d.id !== current && !used.has(d.id));
    // Boştakiler arasında, mümkünse bir önceki krupiyeye geri dönme: kadro içinde dönerek ilerler.
    let pool = free.filter((d) => d.id !== previous.get(tableId));
    if (pool.length === 0) pool = free;
    if (pool.length === 0) pool = roster.filter((d) => d.id !== current && d.id !== previous.get(tableId));
    if (pool.length === 0) pool = roster.filter((d) => d.id !== current);
    if (pool.length === 0) pool = [...roster];
    return pool[Math.floor(rng() * pool.length)].id;
  }

  const getDealer = (tableId) => {
    if (!dealers.has(tableId)) dealers.set(tableId, pickDealer(tableId));
    return byId.get(dealers.get(tableId));
  };
  const getPending = (tableId) => (pending.has(tableId) ? byId.get(pending.get(tableId)) : null);
  const hasPending = (tableId) => pending.has(tableId);

  function voteView(tableId, userId) {
    const v = votes.get(tableId);
    if (!v) return null;
    const myVote = v.yes.has(userId) ? 'yes' : v.no.has(userId) ? 'no' : null;
    return {
      tableId, voteId: v.voteId, requestedBy: v.initiatorName, eligibleCount: v.eligible.size,
      requiredYes: v.requiredYes, yesCount: v.yes.size, noCount: v.no.size, expiresAt: v.expiresAt,
      remainingMs: Math.max(0, v.expiresAt - now()), durationMs: voteDurationMs, myVote,
      canVote: v.eligible.has(userId) && myVote === null,
    };
  }

  function finish(v, status, reason) {
    clearTimer(v.timer);
    votes.delete(v.tableId);
    cooldownUntil.set(v.tableId, now() + cooldownMs);
    const accepted = status === 'accepted';
    if (accepted) pending.set(v.tableId, pickDealer(v.tableId));
    emit('vote_result', v.tableId, {
      tableId: v.tableId, voteId: v.voteId, status, reason, yesCount: v.yes.size, noCount: v.no.size,
      eligibleCount: v.eligible.size, requiredYes: v.requiredYes, pendingApply: accepted,
    });
  }

  function evaluate(v) {
    if (v.yes.size >= v.requiredYes) finish(v, 'accepted', 'majority');
    else if (v.eligible.size - v.no.size < v.requiredYes) finish(v, 'rejected', 'majority_against');
  }

  /**
   * @param {string} tableId
   * @param {string} initiatorId doğrulanmış kullanıcı kimliği
   * @param {Iterable<string>} eligibleIds başlangıçta masada oturan ve bağlı oyuncular (sabitlenir)
   */
  function startVote(tableId, initiatorId, eligibleIds, { initiatorName = '' } = {}) {
    const eligible = new Set(eligibleIds);
    if (!eligible.has(initiatorId)) throw new DealerError('NOT_ELIGIBLE', 'Krupiye oylaması için masada oturuyor olmalısınız.');
    if (votes.has(tableId)) throw new DealerError('VOTE_IN_PROGRESS', 'Zaten devam eden bir krupiye oylaması var.');
    if (pending.has(tableId)) throw new DealerError('CHANGE_PENDING', 'Krupiye değişimi kabul edildi, el bitince uygulanacak.');
    const wait = (cooldownUntil.get(tableId) ?? 0) - now();
    if (wait > 0) throw new DealerError('VOTE_COOLDOWN', `Krupiyeyi tekrar değiştirmek için ${Math.ceil(wait / 1000)} sn beklemelisiniz.`);

    const voteId = `${tableId}#${++seq}`;
    const v = {
      voteId, tableId, initiatorName: initiatorName || initiatorId, eligible,
      requiredYes: Math.floor(eligible.size / 2) + 1, yes: new Set([initiatorId]), no: new Set(),
      expiresAt: now() + voteDurationMs, timer: null,
    };
    v.timer = setTimer(() => { if (votes.get(tableId) === v) finish(v, 'expired', 'timeout'); }, voteDurationMs);
    v.timer?.unref?.();
    votes.set(tableId, v);
    emit('vote_started', tableId, {});
    evaluate(v);
  }

  function castVote(tableId, voteId, userId, choice) {
    const v = votes.get(tableId);
    if (!v || v.voteId !== voteId) throw new DealerError('NO_VOTE', 'Bu oylama artık geçerli değil.');
    if (choice !== 'yes' && choice !== 'no') throw new DealerError('INVALID_CHOICE', 'Geçersiz oy.');
    if (!v.eligible.has(userId)) throw new DealerError('NOT_ELIGIBLE', 'Bu oylamada oy hakkınız yok.');
    if (v.yes.has(userId) || v.no.has(userId)) throw new DealerError('ALREADY_VOTED', 'Zaten oy kullandınız.');
    if (now() >= v.expiresAt) { finish(v, 'expired', 'timeout'); throw new DealerError('NO_VOTE', 'Oylama süresi doldu.'); }
    (choice === 'yes' ? v.yes : v.no).add(userId);
    emit('vote_update', tableId, {});
    evaluate(v);
  }

  /** Güvenli noktada (bahis/bekleme) çağrılır; bekleyen krupiyeyi uygular. */
  function applyPending(tableId) {
    const nextId = pending.get(tableId);
    if (!nextId) return null;
    const prevDealer = getDealer(tableId);
    previous.set(tableId, prevDealer.id);
    dealers.set(tableId, nextId);
    pending.delete(tableId);
    const payload = { tableId, dealer: byId.get(nextId), previous: prevDealer, transitionId: ++seq, animationMs };
    emit('dealer_changed', tableId, payload);
    return payload;
  }

  /** Masa boşalınca / kapanışta: açık oylamayı iptal eder (cooldown başlatmaz). */
  function cancelTable(tableId) {
    const v = votes.get(tableId);
    if (v) { clearTimer(v.timer); votes.delete(tableId); }
  }
  const cancelAll = () => [...votes.keys()].forEach(cancelTable);

  return { assignStartup, getDealer, getPending, hasPending, voteView, startVote, castVote, applyPending, cancelTable, cancelAll, pickDealer };
}

/* ---- Motor durumundan okuma yardımcıları (state şekli bilinmediği için esnek) ---- */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function unwrap(state) {
  let r = isObj(state) ? state : {};
  if (isObj(r.table)) r = r.table;
  if (isObj(r.state)) r = r.state;
  return r;
}
const SAFE_PHASE = /^(WAIT|IDLE|BET|LOBBY)/i;
const UNSAFE_PHASE = /DEAL|PLAYER|PLAYING|ACTION|TURN|PAYOUT|SETTL|RESULT|OVER|FINISH|COMPLETE|ROUND_END|INITIAL/i;
/** Faz alanı bulunamazsa (null) güvenli sayılmaz: el ortasında geçiş yapılmaz. */
function isSafePhase(state) {
  const r = unwrap(state);
  const p = [r.phase, r.stage, r.status, r.gamePhase, r.roundState, r.state].find((x) => typeof x === 'string');
  if (p === undefined) return false;
  return SAFE_PHASE.test(p) || !UNSAFE_PHASE.test(p);
}
/** Koltukta oturan oyuncuların kimlikleri. */
function seatedPlayerIds(state) {
  const raw = unwrap(state).seats ?? unwrap(state).players ?? [];
  const list = Array.isArray(raw) ? raw : isObj(raw) ? Object.values(raw) : [];
  const ids = [];
  for (const s of list) {
    if (!isObj(s)) continue;
    const pid = s.playerId ?? s.player_id ?? s.player?.id ?? s.userId ?? (typeof s.player === 'string' ? s.player : null) ?? s.id;
    if (pid !== null && pid !== undefined && pid !== '') ids.push(String(pid));
  }
  return ids;
}

module.exports = { ROSTER, DealerError, createDealerManager, isSafePhase, seatedPlayerIds };
