'use strict';
// Çalıştırma: node --test moderation.test.js
// Bağımlılık gerektirmez (express/socket.io yok): sahte rpc ve sahte soketlerle sunucu tarafı kuralları doğrular.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createModeration, checkContent, dupKey, luhnValid, ibanValid } = require('./moderation');

class ClientError extends Error {
  constructor(code, message) { super(message); this.name = 'ClientError'; this.code = code; }
}
const throwsCode = (fn, code) => assert.throws(fn, (e) => e instanceof ClientError && e.code === code);
const rejectsCode = (p, code) => assert.rejects(p, (e) => e instanceof ClientError && e.code === code);

/* ------------------------------------------------------------------ */
/* 1) İçerik kontrolü: yakalananlar ve (daha önemlisi) yakalanmayanlar  */
/* ------------------------------------------------------------------ */

test('normal sohbet ve oyun konuşması engellenmez (yanlış pozitif yok)', () => {
  const ok = [
    'selam nasılsın', 'bu eli kazandım', 'kasa beni öldürdü', 'bol şans herkese', '5k koydum, 10k double', 'gg wp', 'evet evet evet',
    'sık sık geliyorum', 'sik sik geliyorum', 'got it', 'pic atar mısın', 'seni çok seviyorum', 'kendini öldürme, konuşalım',
    'beni sıktırma', 'SIKTIR'.toLocaleLowerCase('tr-TR'), '1.000.000.000 bakiyem oldu', 'versiyon 1.2.3.4 çıktı', 'ahahahahahaha',
    'wp.gg', 'ali@gmail.com yaz bana', 'bak youtube.com/watch?v=abc', 'tamam.sonra konuşuruz', 'kamçık', 'ibrahim geldi', 'amcam geldi',
    'seni yeneceğim bu elde', 'kıracağım kasayı', '0532 123 45 67', '1234 5678 9012 3456', 'çok güzel oynadın 😀',
  ];
  for (const t of ok) assert.equal(checkContent(t).ok, true, `yanlış pozitif: "${t}"`);
});

test('tehdit, küfür, şüpheli bağlantı, ödeme bilgisi ve spam yakalanır', () => {
  const bad = {
    insult: ['siktir git', 'S1KT1R', 's.i.k.t.i.r', 'siiiiiiktir', 'orospu çocuğu', 'amk', 'AMK', 'aq', 'piç', 'amına koyayım', 'götveren', 'yarrak gibi'],
    threat: ['seni öldüreceğim', 'öldüreceğim seni', 'sizi gebertirim', 'seni döverim', 'evini biliyorum', 'kendini öldür', 'seni boğarım'],
    payment: ['kartım 4111 1111 1111 1111', '4111-1111-1111-1111', 'iban TR33 0006 1005 1978 6457 8413 26', 'TR330006100519786457841326'],
    spam: ['a'.repeat(15), 'selam '.repeat(8).trim(), '!'.repeat(20)],
  };
  for (const [rule, list] of Object.entries(bad)) {
    for (const t of list) {
      const r = checkContent(t);
      assert.equal(r.ok, false, `yakalanmadı: "${t}"`);
      assert.equal(r.rule, rule, `"${t}" için beklenen kural ${rule}, gelen ${r.rule}`);
      assert.ok(r.message.length > 10);
    }
  }
  const links = ['https://bit.ly/abc', 't.me/kanal', 'wa.me/905551112233', 'discord.gg/xyz', 'http://192.168.1.1/login', 'https://kolay-para.xyz', 'https://user@evil.com/x', 'bedava bakiye için ornek.com', 'https://xn--pple-43d.com', 'bit.ly/3xyz'];
  for (const t of links) {
    const r = checkContent(t);
    assert.equal(r.ok, false, `bağlantı yakalanmadı: "${t}"`);
    assert.match(r.rule, /^link:/);
  }
});

test('kart/IBAN denetimi: yalnızca geçerli Luhn / mod-97 olanları yakalar', () => {
  assert.equal(luhnValid('4111111111111111'), true);
  assert.equal(luhnValid('1234567890123456'), false);
  assert.equal(ibanValid('TR33 0006 1005 1978 6457 8413 26'), true);
  assert.equal(ibanValid('TR00 0006 1005 1978 6457 8413 26'), false);
  assert.equal(checkContent('TR00 0006 1005 1978 6457 8413 26').ok, true);
});

test('tekrar anahtarı: büyük/küçük harf, noktalama ve uzatmalar aynı sayılır', () => {
  assert.equal(dupKey('Selaaaaam!!!'), dupKey('selam'));
});

/* ------------------------------------------------------------------ */
/* 2) Sunucu ortamı: sahte veritabanı, soket ve masa sohbeti            */
/* ------------------------------------------------------------------ */

const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);

function makeWorld({ sqlInstalled = true } = {}) {
  const clock = { t: T0 };
  const db = {
    blocks: [], privacy: new Map(), reports: [], hidden: new Set(), notice: new Set(), events: [], reads: [],
    players: { pa: { code: 'AAAA1111', name: 'Ali' }, pb: { code: 'BBBB2222', name: 'Veli' }, pc: { code: 'CCCC3333', name: 'Can' } },
    friends: { pa: ['pb', 'pc'], pb: ['pa'], pc: ['pa'] },
    thread: [
      { id: '101', from: 'pb', to: 'pa', text: 'selam Ali', at: '2026-12-15T10:00:00Z' },
      { id: '102', from: 'pa', to: 'pb', text: 'selam Veli', at: '2026-12-15T10:01:00Z' },
      { id: '103', from: 'pb', to: 'pa', text: 'kötü bir mesaj', at: '2026-12-15T10:02:00Z' },
    ],
  };
  const blocksOf = (id) => db.blocks.filter((b) => b.blocker === id);
  const calls = [];
  const rpc = async (name, a) => {
    calls.push(name);
    const ok = (data) => ({ data, error: null });
    if (name.startsWith('mod_') && !sqlInstalled) return { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.' + name } };
    switch (name) {
      case 'get_friends': return ok({ status: 'ok', incoming: [], outgoing: [], friends: (db.friends[a.p_player_id] ?? []).map((id) => ({ player_id: id, code: db.players[id].code, name: db.players[id].name, unread: 0 })) });
      case 'get_friend_messages': {
        const peer = Object.keys(db.players).find((id) => db.players[id].code === a.p_code);
        if (!peer || !(db.friends[a.p_player_id] ?? []).includes(peer)) return ok({ status: 'not_friends' });
        const msgs = db.thread.filter((m) => (m.from === a.p_player_id && m.to === peer) || (m.from === peer && m.to === a.p_player_id));
        return ok({ status: 'ok', name: db.players[peer].name, messages: msgs.map((m) => ({ id: m.id, mine: m.from === a.p_player_id, text: m.text, at: m.at })) });
      }
      case 'mark_friend_read': db.reads.push(a.p_code); return ok(null);
      case 'mod_get_blocks': return ok(blocksOf(a.p_player_id).map((b) => ({ player_id: b.blocked, name: b.name, at: '2026-12-15T11:00:00Z' })));
      case 'mod_block_user': {
        if (a.p_blocker === a.p_blocked) return ok({ status: 'self' });
        if (db.blocks.some((b) => b.blocker === a.p_blocker && b.blocked === a.p_blocked)) return ok({ status: 'already' });
        db.blocks.push({ blocker: a.p_blocker, blocked: a.p_blocked, name: a.p_name });
        return ok({ status: 'blocked' });
      }
      case 'mod_unblock_user': {
        const n = db.blocks.length;
        db.blocks = db.blocks.filter((b) => !(b.blocker === a.p_blocker && b.blocked === a.p_blocked));
        return ok({ status: db.blocks.length < n ? 'unblocked' : 'not_blocked' });
      }
      case 'mod_block_state': return ok({
        a_blocked_b: db.blocks.some((b) => b.blocker === a.p_a && b.blocked === a.p_b),
        b_blocked_a: db.blocks.some((b) => b.blocker === a.p_b && b.blocked === a.p_a),
      });
      case 'mod_get_privacy': return ok(db.privacy.get(a.p_player_id) === true);
      case 'mod_set_privacy': db.privacy.set(a.p_player_id, a.p_hide); return ok({ hide_presence: a.p_hide });
      case 'mod_hidden_presence': return ok(a.p_ids.filter((id) => db.privacy.get(id) === true));
      case 'mod_report_message': {
        if (a.p_reporter === a.p_reported) return ok({ status: 'self' });
        if (db.reports.some((r) => r.p_reporter === a.p_reporter && r.p_channel === a.p_channel && r.p_message_id === a.p_message_id)) return ok({ status: 'duplicate' });
        db.reports.push({ ...a });
        return ok({ status: 'reported' });
      }
      case 'mod_hide_message': db.hidden.add(a.p_message_id); return ok({ status: 'hidden' });
      case 'mod_hidden_ids': return ok(a.p_ids.filter((id) => db.hidden.has(id)));
      case 'mod_dm_context': {
        const key = `${a.p_player_id}>${a.p_peer_id}`;
        const first = !db.notice.has(key);
        db.notice.add(key);
        return ok({
          hidden_ids: a.p_ids.filter((id) => db.hidden.has(id)),
          a_blocked_b: db.blocks.some((b) => b.blocker === a.p_player_id && b.blocked === a.p_peer_id),
          b_blocked_a: db.blocks.some((b) => b.blocker === a.p_peer_id && b.blocked === a.p_player_id),
          first_notice: first,
        });
      }
      case 'mod_log_event': db.events.push({ ...a }); return ok(null);
      default: return { data: null, error: { message: `bilinmeyen rpc: ${name}` } };
    }
  };

  // Masa sohbeti (server.js'teki bellek içi yapının aynısı)
  const chat = [];
  const deleted = [];
  const sockets = new Map();
  const activeSessions = new Map();
  const tableChat = {
    find: (tableId, id) => chat.find((m) => m.id === id) ?? null,
    before: (tableId, id, n) => { const i = chat.findIndex((m) => m.id === id); return i <= 0 ? [] : chat.slice(Math.max(0, i - n), i); },
    remove: (tableId, id) => { const i = chat.findIndex((m) => m.id === id); if (i === -1) return false; chat.splice(i, 1); deleted.push({ tableId, id }); return true; },
    occupant: (tableId, playerId) => [...sockets.values()].find((s) => s.data.playerId === playerId && s.data.tableId === tableId) ?? null,
  };
  const on = (socket, event, handler) => { socket.handlers.set(event, handler); };
  const logger = { warn: () => {}, error: () => {} };
  const mod = createModeration({ rpc, ClientError, on, activeSessions, tableChat, now: () => clock.t, logger });

  const player = (id, tableId = 'table-1') => {
    const s = {
      data: { playerId: id, name: db.players[id].name, tableId }, connected: true, handlers: new Map(), emitted: [],
      emit(ev, p) { this.emitted.push([ev, p]); },
      last(ev) { return [...this.emitted].reverse().find((e) => e[0] === ev)?.[1]; },
    };
    sockets.set(id, s); activeSessions.set(id, s);
    mod.registerSocket(s);
    return s;
  };
  const fire = (s, ev, payload = {}) => s.handlers.get(ev)({ playerId: s.data.playerId, payload });
  const say = (id, text) => { const m = { id: `m${chat.length + 1}`, tableId: 'table-1', playerId: id, name: db.players[id].name, text, ts: clock.t }; chat.push(m); return m; };
  return { clock, db, calls, mod, chat, deleted, player, fire, say, sockets };
}

/* ---------------------------- guard (spam / tekrar / hız) --------------------------- */

test('guard: aynı mesaj kısa sürede tekrar gönderilemez, süre dolunca gönderilir; çok kısa mesajlar tekrar sayılmaz', () => {
  const w = makeWorld(); const a = w.player('pa');
  w.mod.guard(a, { channel: 'table', key: 'table-1', text: 'herkese iyi akşamlar' });
  w.clock.t += 1000;
  throwsCode(() => w.mod.guard(a, { channel: 'table', key: 'table-1', text: 'Herkese iyi akşamlar!!' }), 'DUPLICATE_MESSAGE');
  w.mod.guard(a, { channel: 'table', key: 'table-2', text: 'herkese iyi akşamlar' }); // başka masa: serbest
  w.mod.guard(a, { channel: 'table', key: 'table-1', text: 'gg' }); w.clock.t += 700;
  w.mod.guard(a, { channel: 'table', key: 'table-1', text: 'gg' }); // kısa mesaj tekrarı serbest
  w.clock.t += 21_000;
  w.mod.guard(a, { channel: 'table', key: 'table-1', text: 'herkese iyi akşamlar' });
});

test('guard: kayan pencere sınırı (masa 8 mesaj / 15 sn) ve süre dolunca açılma', () => {
  const w = makeWorld(); const a = w.player('pa');
  for (let i = 0; i < 8; i++) { w.mod.guard(a, { channel: 'table', key: 't', text: `mesaj numara ${i} geldi` }); w.clock.t += 500; }
  throwsCode(() => w.mod.guard(a, { channel: 'table', key: 't', text: 'dokuzuncu mesaj burada' }), 'RATE_LIMITED');
  w.clock.t += 15_000;
  w.mod.guard(a, { channel: 'table', key: 't', text: 'dokuzuncu mesaj burada' });
});

test('guard: reddedilen mesaj hata verir; özel mesajda metin kaydedilmez, masada kısa alıntı kaydedilir', async () => {
  const w = makeWorld(); const a = w.player('pa');
  throwsCode(() => w.mod.guard(a, { channel: 'table', key: 't', text: 'seni öldüreceğim' }), 'MESSAGE_REJECTED');
  throwsCode(() => w.mod.guard(a, { channel: 'dm', key: 'pb', text: 'siktir git' }), 'MESSAGE_REJECTED');
  await new Promise((r) => setImmediate(r));
  assert.equal(w.db.events.length, 2);
  assert.deepEqual(w.db.events.map((e) => [e.p_channel, e.p_rule]), [['table', 'threat'], ['dm', 'insult']]);
  assert.equal(w.db.events[0].p_excerpt, 'seni öldüreceğim');
  assert.equal(w.db.events[1].p_excerpt, null);
});

/* ------------------------------------ engelleme ------------------------------------- */

test('masa sohbetinde engelle: kalıcı kaydedilir, mesajlar alıcı için süzülür, engel kaldırılınca geri gelir', async () => {
  const w = makeWorld(); const a = w.player('pa'); const b = w.player('pb');
  const m1 = w.say('pb', 'merhaba'); w.say('pa', 'selam'); w.say('pc', 'naber');
  await w.mod.warm('pa');
  await w.fire(a, 'block_user', { channel: 'table', messageId: m1.id });
  assert.deepEqual(a.last('block_result'), { status: 'blocked', name: 'Veli', playerId: 'pb' });
  assert.equal(w.db.blocks.length, 1);
  assert.equal(w.mod.isBlocked('pa', 'pb'), true);
  assert.equal(w.mod.isBlocked('pb', 'pa'), false, 'engel tek yönlüdür (masa sohbeti)');
  assert.deepEqual(w.mod.filterTableHistory('pa', w.chat).map((m) => m.playerId), ['pa', 'pc']);
  assert.equal(w.mod.filterTableHistory('pb', w.chat).length, 3);
  assert.deepEqual(a.last('blocks').blocks.map((x) => x.name), ['Veli']);

  await w.fire(a, 'unblock_user', { playerId: 'pb' });
  assert.equal(w.mod.isBlocked('pa', 'pb'), false);
  assert.equal(w.db.blocks.length, 0);
  assert.equal(w.mod.filterTableHistory('pa', w.chat).length, 3);
  void b;
});

test('kendini engelleme ve geçersiz istekler reddedilir', async () => {
  const w = makeWorld(); const a = w.player('pa');
  const mine = w.say('pa', 'ben');
  await w.fire(a, 'block_user', { channel: 'table', messageId: mine.id });
  assert.equal(a.last('block_result').status, 'self');
  assert.equal(w.db.blocks.length, 0);
  await rejectsCode(w.fire(a, 'block_user', { channel: 'table', messageId: 'yok' }), 'MESSAGE_NOT_FOUND');
  await rejectsCode(w.fire(a, 'block_user', { channel: 'dm', code: '???' }), 'INVALID_CODE');
  await rejectsCode(w.fire(a, 'unblock_user', { playerId: 'x y' }), 'INVALID_PAYLOAD');
});

test('mesaj geçmişten düşmüş olsa da gönderen hâlâ masadaysa engellenebilir', async () => {
  const w = makeWorld(); const a = w.player('pa'); w.player('pb');
  await w.fire(a, 'block_user', { channel: 'table', messageId: 'eski', playerId: 'pb' });
  assert.equal(a.last('block_result').status, 'blocked');
  assert.equal(w.db.blocks[0].name, 'Veli', 'ad istemciden değil sunucudan alınır');
});

test('DM: engellenen gönderemez (sunucuda), engelleyen de önce engeli kaldırmalı; engellenene engel bildirilmez', async () => {
  const w = makeWorld(); const a = w.player('pa'); const b = w.player('pb');
  await w.mod.guardDmSend(b, 'AAAA1111', 'selam, nasılsın bugün'); // engel yokken serbest
  await w.fire(a, 'block_user', { channel: 'dm', code: 'BBBB2222' });
  assert.deepEqual(w.db.reads, ['BBBB2222'], 'engellenenin okunmamış rozeti temizlenir');

  const err = await w.mod.guardDmSend(b, 'AAAA1111', 'beni neden engelledin ki').catch((e) => e);
  assert.equal(err.code, 'DM_UNAVAILABLE');
  assert.doesNotMatch(err.message, /engel/i, 'engellenene "engellendin" denmez');
  await rejectsCode(w.mod.guardDmSend(a, 'BBBB2222', 'peki tamam dostum'), 'USER_BLOCKED');

  await w.fire(a, 'unblock_user', { code: 'BBBB2222' }); // DM penceresinden arkadaş koduyla
  assert.equal(w.db.blocks.length, 0);
  await w.mod.guardDmSend(b, 'AAAA1111', 'teşekkürler, barıştık mı');
  await rejectsCode(w.fire(a, 'unblock_user', { code: 'CCCC9999' }), 'NOT_FRIENDS');
});

test('DM: arkadaş olmayan kişiye gönderim sunucuda reddedilir', async () => {
  const w = makeWorld(); const b = w.player('pb');
  await rejectsCode(w.mod.guardDmSend(b, 'CCCC3333', 'merhaba arkadaşım'), 'NOT_FRIENDS');
});

test('DM: engellediğim kişinin mesajları geçmişte gösterilmez, kendi mesajlarım kalır', async () => {
  const w = makeWorld(); const a = w.player('pa');
  await w.fire(a, 'block_user', { channel: 'dm', code: 'BBBB2222' });
  const data = { status: 'ok', messages: w.db.thread.map((m) => ({ id: m.id, mine: m.from === 'pa', text: m.text, at: m.at })) };
  const view = await w.mod.prepareDmHistory(a, 'BBBB2222', data);
  assert.equal(view.blocked, 'me');
  assert.deepEqual(view.messages.map((m) => m.id), ['102']);
});

/* ------------------------------------ şikâyet --------------------------------------- */

test('masa mesajı şikâyeti: sunucuda kaydedilir, bağlam eklenir, tekrar şikâyet "duplicate" döner', async () => {
  const w = makeWorld(); const a = w.player('pa'); w.player('pb');
  w.say('pc', 'önceki mesaj 1'); w.say('pa', 'önceki mesaj 2');
  const bad = w.say('pb', 'rahatsız edici mesaj');
  await w.fire(a, 'chat_report', { channel: 'table', messageId: bad.id, reason: 'harassment' });
  assert.equal(a.last('report_result').status, 'reported');
  const rep = w.db.reports[0];
  assert.equal(rep.p_reporter, 'pa'); assert.equal(rep.p_reported, 'pb'); assert.equal(rep.p_reason, 'harassment');
  assert.equal(rep.p_text, 'rahatsız edici mesaj'); assert.equal(rep.p_table_id, 'table-1'); assert.equal(rep.p_channel, 'table');
  assert.equal(rep.p_context.length, 2);

  await w.fire(a, 'chat_report', { channel: 'table', messageId: bad.id, reason: 'spam' });
  assert.equal(a.last('report_result').status, 'duplicate');
  assert.equal(w.db.reports.length, 1);
});

test('şikâyet doğrulamaları: geçersiz neden, kendi mesajı, olmayan mesaj, masada olmayan', async () => {
  const w = makeWorld(); const a = w.player('pa');
  const mine = w.say('pa', 'benim mesajım'); const theirs = w.say('pb', 'onların mesajı');
  await rejectsCode(w.fire(a, 'chat_report', { channel: 'table', messageId: theirs.id, reason: 'bilinmeyen' }), 'INVALID_REASON');
  await rejectsCode(w.fire(a, 'chat_report', { channel: 'table', messageId: theirs.id }), 'INVALID_REASON');
  await rejectsCode(w.fire(a, 'chat_report', { channel: 'table', messageId: mine.id, reason: 'spam' }), 'SELF_REPORT');
  await rejectsCode(w.fire(a, 'chat_report', { channel: 'table', messageId: 'yok', reason: 'spam' }), 'MESSAGE_NOT_FOUND');
  a.data.tableId = null;
  await rejectsCode(w.fire(a, 'chat_report', { channel: 'table', messageId: theirs.id, reason: 'spam' }), 'NOT_IN_TABLE');
  assert.equal(w.db.reports.length, 0);
});

test('şikâyet neden listesi: altı neden de kabul edilir; not 200 karaktere kırpılır', async () => {
  const w = makeWorld(); const a = w.player('pa');
  const reasons = ['harassment', 'threat', 'fraud', 'illegal', 'spam', 'other'];
  for (const reason of reasons) {
    const m = w.say('pb', `mesaj ${reason}`);
    await w.fire(a, 'chat_report', { channel: 'table', messageId: m.id, reason, note: 'x'.repeat(500) });
    w.clock.t += 20_000; // dakikada 5 şikâyet sınırına takılmamak için
  }
  assert.deepEqual(w.db.reports.map((r) => r.p_reason), reasons);
  assert.equal(w.db.reports[0].p_note.length, 200);
});

test('şikâyet sıklığı sınırlanır (dakikada 5)', async () => {
  const w = makeWorld(); const a = w.player('pa');
  for (let i = 0; i < 5; i++) { const m = w.say('pb', `m${i}`); await w.fire(a, 'chat_report', { channel: 'table', messageId: m.id, reason: 'spam' }); }
  const m = w.say('pb', 'altıncı');
  await rejectsCode(w.fire(a, 'chat_report', { channel: 'table', messageId: m.id, reason: 'spam' }), 'RATE_LIMITED');
});

test('DM şikâyeti: yalnızca kendi konuşmasındaki karşı taraf mesajı; sonradan silinse bile kayıt kalır', async () => {
  const w = makeWorld(); const a = w.player('pa'); const b = w.player('pb');
  await w.fire(a, 'chat_report', { channel: 'dm', code: 'BBBB2222', messageId: '103', reason: 'threat' });
  assert.equal(a.last('report_result').status, 'reported');
  const rep = w.db.reports[0];
  assert.equal(rep.p_reported, 'pb'); assert.equal(rep.p_text, 'kötü bir mesaj'); assert.equal(rep.p_table_id, null);
  assert.deepEqual(rep.p_context.map((c) => [c.from, c.text]), [['reporter', 'selam Veli'], ['reported', 'selam Ali']].reverse());

  // gönderen mesajı siler: moderasyon kaydı yerinde durur
  await w.fire(b, 'chat_delete', { channel: 'dm', code: 'AAAA1111', messageId: '103' });
  assert.equal(w.db.reports.length, 1);
  assert.equal(w.db.reports[0].p_text, 'kötü bir mesaj');

  await rejectsCode(w.fire(a, 'chat_report', { channel: 'dm', code: 'BBBB2222', messageId: '102', reason: 'spam' }), 'SELF_REPORT');
  await rejectsCode(w.fire(a, 'chat_report', { channel: 'dm', code: 'BBBB2222', messageId: '103', reason: 'spam' }), 'MESSAGE_NOT_FOUND'); // silinmiş mesaj artık görünmez
  const c = w.player('pc');
  await rejectsCode(w.fire(c, 'chat_report', { channel: 'dm', code: 'BBBB2222', messageId: '101', reason: 'spam' }), 'NOT_FRIENDS'); // başkasının konuşmasını şikâyet edemez
});

/* ------------------------------------ mesaj silme ----------------------------------- */

test('masa mesajı silme: yalnızca kendi mesajı; oda bilgilendirilir; şikâyet kaydı korunur', async () => {
  const w = makeWorld(); const a = w.player('pa'); const b = w.player('pb');
  const mine = w.say('pa', 'benim mesajım'); const theirs = w.say('pb', 'onun mesajı');
  await rejectsCode(w.fire(a, 'chat_delete', { channel: 'table', messageId: theirs.id }), 'FORBIDDEN');
  await w.fire(b, 'chat_report', { channel: 'table', messageId: mine.id, reason: 'spam' });
  await w.fire(a, 'chat_delete', { channel: 'table', messageId: mine.id });
  assert.deepEqual(w.deleted, [{ tableId: 'table-1', id: mine.id }]);
  assert.equal(w.chat.some((m) => m.id === mine.id), false);
  assert.equal(w.db.reports.length, 1);
  assert.equal(w.db.reports[0].p_text, 'benim mesajım', 'silinse de inceleme kopyası durur');
  await rejectsCode(w.fire(a, 'chat_delete', { channel: 'table', messageId: mine.id }), 'MESSAGE_NOT_FOUND');
});

test('DM mesajı silme: iki tarafa bildirilir, geçmişten çıkar; başkasının mesajı silinemez', async () => {
  const w = makeWorld(); const a = w.player('pa'); const b = w.player('pb');
  await rejectsCode(w.fire(a, 'chat_delete', { channel: 'dm', code: 'BBBB2222', messageId: '101' }), 'FORBIDDEN');
  await w.fire(a, 'chat_delete', { channel: 'dm', code: 'BBBB2222', messageId: '102' });
  assert.deepEqual(a.last('dm_deleted'), { id: '102' });
  assert.deepEqual(b.last('dm_deleted'), { id: '102' });
  assert.ok(w.db.hidden.has('102'));
  assert.equal(w.db.thread.some((m) => m.id === '102'), true, 'DM satırı fiziksel olarak silinmez');
  const data = { status: 'ok', messages: w.db.thread.map((m) => ({ id: m.id, mine: m.from === 'pa', text: m.text, at: m.at })) };
  const view = await w.mod.prepareDmHistory(a, 'BBBB2222', data);
  assert.deepEqual(view.messages.map((m) => m.id), ['101', '103']);
});

/* ------------------------------ ilk DM uyarısı --------------------------------------- */

test('ilk özel mesaj uyarısı yalnızca ilk açılışta gösterilir, ikinci taraf için ayrıca bir kez', async () => {
  const w = makeWorld(); const a = w.player('pa'); const b = w.player('pb');
  const data = { status: 'ok', messages: [] };
  assert.equal((await w.mod.prepareDmHistory(a, 'BBBB2222', data)).firstNotice, true);
  assert.equal((await w.mod.prepareDmHistory(a, 'BBBB2222', data)).firstNotice, false);
  assert.equal((await w.mod.prepareDmHistory(b, 'AAAA1111', data)).firstNotice, true);
  assert.equal((await w.mod.prepareDmHistory(b, 'AAAA1111', data)).firstNotice, false);
});

/* ------------------------------ çevrimiçi gizliliği ---------------------------------- */

test('gizlilik: ayar kapalıyken arkadaşlar çevrimiçi/masa bilgisini görmez; açılınca görür; engelleyene de görünmez', async () => {
  const w = makeWorld(); const a = w.player('pa'); const b = w.player('pb'); w.player('pc');
  const live = { online: true, tableId: 'table-3' };
  await w.mod.warmPrivacy(['pb']);
  assert.deepEqual(w.mod.presenceFor('pa', 'pb', live), live, 'varsayılan: görünür');

  await w.fire(b, 'set_privacy', { hidePresence: true });
  assert.deepEqual(b.last('privacy'), { hidePresence: true });
  assert.deepEqual(w.mod.presenceFor('pa', 'pb', live), { online: false, tableId: null });
  assert.deepEqual(w.mod.presenceFor('pa', 'pb', { online: false, tableId: null }), { online: false, tableId: null });
  await new Promise((r) => setImmediate(r)); // friends_changed arka planda yayınlanır
  assert.ok(a.emitted.some(([ev]) => ev === 'friends_changed'), 'çevrimiçi arkadaşın listesi hemen yenilenir');

  await w.fire(b, 'set_privacy', { hidePresence: false });
  assert.deepEqual(w.mod.presenceFor('pa', 'pb', live), live);

  await w.fire(b, 'block_user', { channel: 'dm', code: 'AAAA1111' }); // pb, pa'yı engelledi -> pa artık pb'yi çevrimiçi göremez
  assert.deepEqual(w.mod.presenceFor('pa', 'pb', live), { online: false, tableId: null });
  assert.deepEqual(w.mod.presenceFor('pc', 'pb', live), live);

  await rejectsCode(w.fire(b, 'set_privacy', { hidePresence: 'evet' }), 'INVALID_PAYLOAD');
  await w.fire(b, 'get_privacy');
  assert.deepEqual(b.last('privacy'), { hidePresence: false });
});

/* --------------------- SQL kurulmadan önce mevcut sohbet bozulmamalı ---------------- */

test('supabase-moderation.sql kurulu değilse: sohbet ve DM çalışır, yeni özellikler "kullanılamıyor" der', async () => {
  const w = makeWorld({ sqlInstalled: false }); const a = w.player('pa'); const b = w.player('pb');
  await w.mod.warm('pa');
  assert.equal(w.mod.isBlocked('pa', 'pb'), false);
  assert.equal(w.mod.filterTableHistory('pa', [{ playerId: 'pb' }]).length, 1);
  w.mod.guard(a, { channel: 'table', key: 't', text: 'normal bir mesaj geldi' }); // içerik/spam kuralları SQL gerektirmez
  throwsCode(() => w.mod.guard(a, { channel: 'table', key: 't', text: 'seni öldüreceğim' }), 'MESSAGE_REJECTED');
  await w.mod.guardDmSend(b, 'AAAA1111', 'merhaba, nasılsın bugün'); // DM engellenmez
  const view = await w.mod.prepareDmHistory(a, 'BBBB2222', { status: 'ok', messages: [{ id: '1', mine: false, text: 'x' }] });
  assert.equal(view.messages.length, 1); assert.equal(view.firstNotice, false);
  await w.mod.warmPrivacy(['pb']);
  assert.deepEqual(w.mod.presenceFor('pa', 'pb', { online: true, tableId: null }), { online: true, tableId: null });
  await rejectsCode(w.fire(a, 'block_user', { channel: 'dm', code: 'BBBB2222' }), 'MODERATION_UNAVAILABLE');
  const m = w.say('pb', 'bir mesaj');
  await rejectsCode(w.fire(a, 'chat_report', { channel: 'table', messageId: m.id, reason: 'spam' }), 'MODERATION_UNAVAILABLE');
});

test('veritabanı hatasında engel kontrolü sohbet akışını durdurmaz (önbellek), DM gönderimi ise güvenli tarafta kalır', async () => {
  const w = makeWorld(); const a = w.player('pa'); const b = w.player('pb');
  await w.fire(a, 'block_user', { channel: 'dm', code: 'BBBB2222' });
  const realCalls = w.calls.length; void realCalls;
  // veritabanı bozulur
  const broken = createModeration({
    rpc: async (name) => (name === 'get_friends' ? { data: { status: 'ok', friends: [{ player_id: 'pa', code: 'AAAA1111', name: 'Ali', unread: 0 }] }, error: null } : { data: null, error: { message: 'bağlantı koptu' } }),
    ClientError, on: () => {}, activeSessions: new Map(), tableChat: {}, logger: { warn() {}, error() {} },
  });
  await broken.warm('pb');
  assert.equal(broken.isBlocked('pb', 'pa'), false, 'önbellek yüklenemezse masa sohbeti kesilmez');
  await rejectsCode(broken.guardDmSend(b, 'AAAA1111', 'veritabanı hatasında gönderme'), 'MODERATION_UNAVAILABLE');
});

test('masa sohbeti: engel önbelleği süresi dolunca arka planda yenilenir', async () => {
  const w = makeWorld(); const a = w.player('pa');
  await w.mod.warm('pa');
  w.db.blocks.push({ blocker: 'pa', blocked: 'pc', name: 'Can' }); // başka bir süreçte/panelde eklendi
  assert.equal(w.mod.isBlocked('pa', 'pc'), false);
  w.clock.t += 61_000;
  w.mod.isBlocked('pa', 'pc'); // yenilemeyi tetikler
  await w.mod.warm('pa');
  assert.equal(w.mod.isBlocked('pa', 'pc'), true);
  void a;
});
