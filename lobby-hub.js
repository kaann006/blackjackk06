'use strict';

/**
 * Masa seçim ekranı için canlı bilgi: her masanın aktif krupiyesi ve dolu koltuk sayısı.
 *
 * Mevcut sunucu koduna dokunmadan çalışır: oyunculara giden `table_update` ve `dealer_changed`
 * mesajlarını dinler, son durumu tutar, değişiklik olunca herkese `lobby_update` yollar ve
 * `GET /tables` ile okunabilir hale getirir.
 *
 * Kullanım (server.js'te `app` ve `io` oluşturulduktan sonra):
 *   require('./lobby-hub').attachLobbyHub(app, io);
 *
 * Not: hiç kimsenin girmediği masanın krupiyesi bilinmez; sayfa bu masaları bir kez
 * yoklayıp bilgiyi ısıtır. İsterseniz `seed` ile başlangıç krupiyelerini verebilirsiniz.
 */
function attachLobbyHub(app, io, { seed } = {}) {
  const tables = new Map();      // tableId -> { tableId, dealer, seated, players }
  const socketTable = new Map(); // socket.id -> tableId (son görülen)
  const dirty = new Set();
  let timer = null;

  const publicEntry = (t) => ({ tableId: t.tableId, dealer: t.dealer, seated: t.seated, players: t.seated });

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      for (const id of dirty) { const t = tables.get(id); if (t) io.emit('lobby_update', publicEntry(t)); }
      dirty.clear();
    }, 150);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function touch(tableId, patch) {
    const cur = tables.get(tableId) || { tableId, dealer: null, seated: 0 };
    const next = { ...cur, ...patch, tableId };
    const changed = (cur.dealer?.id ?? null) !== (next.dealer?.id ?? null) || cur.seated !== next.seated;
    tables.set(tableId, next);
    if (changed) { dirty.add(tableId); schedule(); }
  }

  function dealerOf(p) {
    const d = [p.activeDealer, p.dealerProfile].find((x) => x && typeof x === 'object' && (x.id || x.name));
    return d ? { id: d.id, name: d.name } : null;
  }

  // Masadaki son oyuncu da ayrıldıysa kimseye table_update gitmez; boşaldığını buradan anlarız.
  function checkEmpty(tableId) {
    if (!tableId) return;
    for (const t of socketTable.values()) if (t === tableId) return;
    touch(tableId, { seated: 0 });
  }

  io.on('connection', (socket) => {
    socket.onAnyOutgoing((event, p) => {
      if (!p || typeof p !== 'object') return;
      if (event === 'table_update') {
        const id = typeof p.tableId === 'string' ? p.tableId : socket.data?.tableId;
        if (typeof id !== 'string') return;
        socketTable.set(socket.id, id);
        const patch = {};
        const d = dealerOf(p);
        if (d) patch.dealer = d;
        if (Array.isArray(p.seats)) patch.seated = p.seats.filter(Boolean).length;
        touch(id, patch);
      } else if (event === 'dealer_changed' && typeof p.tableId === 'string' && p.dealer && (p.dealer.id || p.dealer.name)) {
        touch(p.tableId, { dealer: { id: p.dealer.id, name: p.dealer.name } });
      }
    });
    socket.onAny((event) => {
      if (event !== 'leave_table') return;
      const id = socketTable.get(socket.id);
      socketTable.delete(socket.id);
      setTimeout(() => checkEmpty(id), 400).unref?.();
    });
    socket.on('disconnect', () => {
      const id = socketTable.get(socket.id);
      socketTable.delete(socket.id);
      setTimeout(() => checkEmpty(id), 400).unref?.();
    });
  });

  if (typeof seed === 'function') {
    try { for (const t of seed() || []) touch(t.tableId, { dealer: t.dealer ?? null }); } catch { /* seed hatası önemsiz */ }
    dirty.clear();
  }

  app.get('/tables', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json([...tables.values()].sort((a, b) => a.tableId.localeCompare(b.tableId, 'en', { numeric: true })).map(publicEntry));
  });

  return { tables };
}

module.exports = { attachLobbyHub };
