'use strict';
/* Yönetici paneli istemcisi. Tüm veriler sunucu API'sinden gelir; yetki sunucuda denetlenir (buradaki gizleme yalnızca kolaylıktır). */
(() => {
  const cfg = JSON.parse(document.getElementById('cfg').textContent || '{}');
  const $ = (id) => document.getElementById(id);
  const state = { me: null, csrf: null, sock: null, pendingReports: 0, sb: null, email: null, viaPassword: false };

  /* ------------------------------ yardımcılar ------------------------------ */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const fmt = (d) => (d ? new Date(d).toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul', dateStyle: 'short', timeStyle: 'short' }) : '—');
  const num = (n) => (n == null ? '—' : Number(n).toLocaleString('tr-TR'));
  const L = {
    status: { open: 'Açık', reviewing: 'İncelemede', actioned: 'Çözüldü', dismissed: 'Reddedildi', active: 'Aktif', expired: 'Süresi doldu', revoked: 'Kaldırıldı' },
    reason: { harassment: 'Taciz/hakaret', threat: 'Tehdit', fraud: 'Dolandırıcılık', illegal: 'Yasa dışı', spam: 'Spam', other: 'Diğer' },
    kind: { mute: 'Susturma', suspend: 'Uzaklaştırma', ban: 'Kalıcı ban' },
    channel: { table: 'Masa sohbeti', dm: 'Özel mesaj' },
    role: { owner: 'Owner', admin: 'Admin', moderator: 'Moderatör' },
    action: {
      report_review: 'Şikâyet incelemeye alındı', report_resolve: 'Şikâyet çözüldü', report_dismiss: 'Şikâyet reddedildi', report_reopen: 'Şikâyet yeniden açıldı',
      sanction_mute: 'Susturma', sanction_suspend: 'Uzaklaştırma', sanction_ban: 'Kalıcı ban', sanction_expire: 'Ceza süresi doldu',
      sanction_revoke_mute: 'Susturma kaldırıldı', sanction_revoke_suspend: 'Uzaklaştırma kaldırıldı', sanction_revoke_ban: 'Ban kaldırıldı',
      balance_add: 'Bakiye eklendi', balance_remove: 'Bakiye düşüldü', review_flag_on: 'İncelemeye alındı', review_flag_off: 'İncelemeden çıkarıldı', note_add: 'Not eklendi', view_dm_context: 'Özel mesaj bağlamı görüntülendi',
      staff_add: 'Yetkili eklendi', staff_role_change: 'Rol değişti', staff_remove: 'Yetkili kaldırıldı', owner_bootstrap: 'Owner tanımlandı',
      maintenance_set: 'Bakım modu', announcement_set: 'Duyuru', login: 'Giriş', logout: 'Çıkış', login_denied: 'Yetkisiz giriş denemesi', reauth: 'Yeniden doğrulama', reauth_required: 'Yeniden doğrulama istendi',
    },
  };
  const badge = (cls, text) => h('span', { class: `badge ${cls}` }, text ?? L.status[cls] ?? cls);

  function toast(msg, kind) {
    const t = h('div', { class: `toast ${kind || ''}` }, msg);
    $('toasts').append(t);
    setTimeout(() => t.remove(), 4500);
  }

  async function api(path, { method = 'GET', body, query } = {}) {
    const qs = query ? '?' + new URLSearchParams(Object.entries(query).filter(([, v]) => v !== '' && v != null)).toString() : '';
    const res = await fetch(`/admin/api${path}${qs}`, {
      method, credentials: 'same-origin',
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(method !== 'GET' ? { 'X-Admin-CSRF': state.csrf || '' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* boş */ }
    if (!res.ok) {
      const err = new Error(data?.message || 'İstek başarısız.');
      err.code = data?.error; err.status = res.status;
      if (res.status === 401 && path !== '/login') { showLogin('Oturum süresi doldu, tekrar giriş yapın.'); }
      throw err;
    }
    return data;
  }

  /* ------------------------------- modal / form ---------------------------- */
  function modal(title, build, { wide } = {}) {
    return new Promise((resolve) => {
      const box = h('div', { class: `modal-box ${wide ? 'wide' : ''}` });
      const close = (v) => { $('modal').classList.add('hidden'); $('modal').replaceChildren(); document.removeEventListener('keydown', esc); resolve(v); };
      const esc = (e) => { if (e.key === 'Escape') close(null); };
      document.addEventListener('keydown', esc);
      box.append(h('h2', {}, title), build(close));
      $('modal').replaceChildren(box);
      $('modal').classList.remove('hidden');
      box.querySelector('input,select,textarea,button')?.focus();
    });
  }

  /** fields: [{name,label,type:'text'|'textarea'|'select'|'number'|'password',options:[[v,l]],required,value}] */
  function askForm(title, fields, { ok = 'Onayla', danger = false, intro = '' } = {}) {
    return modal(title, (close) => {
      const form = h('form', {});
      if (intro) form.append(h('p', { class: 'muted' }, intro));
      const els = {};
      for (const f of fields) {
        let el;
        if (f.type === 'select') el = h('select', {}, f.options.map(([v, l]) => h('option', { value: v }, l)));
        else if (f.type === 'textarea') el = h('textarea', { maxlength: f.max || 500, placeholder: f.placeholder || '' });
        else el = h('input', { type: f.type || 'text', maxlength: f.max || 200, min: f.min, max: f.maxv, placeholder: f.placeholder || '', autocomplete: f.type === 'password' ? 'current-password' : 'off' });
        if (f.value != null) el.value = f.value;
        els[f.name] = el;
        form.append(h('label', {}, f.label, el));
      }
      const err = h('p', { class: 'err', role: 'alert' });
      form.append(err, h('div', { class: 'actions' },
        h('button', { type: 'button', class: 'btn', onclick: () => close(null) }, 'Vazgeç'),
        h('button', { type: 'submit', class: `btn ${danger ? 'danger' : 'primary'}` }, ok)));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const out = {};
        for (const f of fields) {
          out[f.name] = els[f.name].value.trim();
          if (f.required && !out[f.name]) { err.textContent = `${f.label} zorunludur.`; return; }
        }
        close(out);
      });
      return form;
    });
  }

  /** Kritik işlem: onay penceresi + gerekirse şifreyle yeniden doğrulama. */
  async function reauthIfNeeded() {
    const me = await api('/me');
    state.me = me.me;
    if (state.me.reauthOk) return true;
    if (!state.viaPassword || !state.sb) { toast('Bu işlem için şifreyle yeniden doğrulama gerekir; e-posta/şifre ile giriş yapın.', 'err'); return false; }
    const v = await askForm('Şifrenizi doğrulayın', [{ name: 'pw', label: 'Şifre', type: 'password', required: true }], { ok: 'Doğrula', intro: 'Bu kritik işlem için kimliğiniz yeniden doğrulanır.' });
    if (!v) return false;
    const r = await state.sb.auth.signInWithPassword({ email: state.email, password: v.pw });
    if (r.error || !r.data?.session) { toast('Şifre yanlış.', 'err'); return false; }
    await api('/reauth', { method: 'POST', body: { token: r.data.session.access_token } });
    state.me.reauthOk = true;
    return true;
  }

  async function run(fn, okMsg) {
    try { const r = await fn(); if (okMsg) toast(okMsg, 'ok'); return r; } catch (e) { toast(e.message, 'err'); return null; }
  }

  /* --------------------------------- tablo -------------------------------- */
  function table(cols, rows, { onRow, empty = 'Kayıt yok.' } = {}) {
    if (!rows.length) return h('div', { class: 'tbl-wrap' }, h('div', { class: 'empty' }, empty));
    return h('div', { class: 'tbl-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, cols.map((c) => h('th', {}, c.h)))),
      h('tbody', {}, rows.map((r) => h('tr', onRow ? { class: 'click', tabindex: 0, onclick: () => onRow(r), onkeydown: (e) => { if (e.key === 'Enter') onRow(r); } } : {},
        cols.map((c) => h('td', {}, c.f(r))))))));
  }
  function pager(total, offset, limit, go) {
    return h('div', { class: 'pager' },
      h('span', {}, `${total ? offset + 1 : 0}–${Math.min(total, offset + limit)} / ${num(total)}`),
      h('button', { class: 'btn small', disabled: offset <= 0, onclick: () => go(Math.max(0, offset - limit)) }, '‹ Önceki'),
      h('button', { class: 'btn small', disabled: offset + limit >= total, onclick: () => go(offset + limit) }, 'Sonraki ›'));
  }
  const userLink = (id, name) => h('a', { href: `#/users/${encodeURIComponent(id)}` }, name || id);

  /* --------------------------------- sayfalar ----------------------------- */
  const pages = {};

  pages.overview = async (root) => {
    const o = await api('/overview');
    state.pendingReports = o.pending_reports; updateCounts();
    const st = (label, v, cls) => h('div', { class: `stat ${cls || ''}` }, h('b', {}, num(v)), h('span', {}, label));
    root.append(h('h1', {}, 'Genel Bakış'), h('div', { class: 'grid' },
      st('Toplam kullanıcı', o.total_users), st('Çevrimiçi', o.online_users), st('Bugünkü kayıt', o.today_signups), st('Toplam oynanan el', o.total_hands),
      st('Aktif masa', `${o.active_tables}`), st('Bekleyen şikâyet', o.pending_reports, o.pending_reports ? 'warn' : ''), st('Banlı/uzaklaştırılmış', o.banned), st('Susturulmuş', o.muted)));
    if (o.maintenance?.on) root.append(h('div', { class: 'card' }, badge('warn', 'Bakım modu AÇIK'), ' ', o.maintenance.message || ''));
    root.append(h('div', { class: 'cols' },
      h('div', { class: 'card' }, h('h2', {}, 'Son yönetici işlemleri'),
        table([{ h: 'Zaman', f: (r) => fmt(r.at) }, { h: 'Yetkili', f: (r) => r.actor_name }, { h: 'İşlem', f: (r) => L.action[r.action] || r.action }, { h: 'Hedef', f: (r) => r.target_name || '—' }], o.recent_actions, { empty: 'Henüz işlem yok.' })),
      h('div', { class: 'card' }, h('h2', {}, 'Son moderasyon olayları (otomatik engeller)'),
        table([{ h: 'Zaman', f: (r) => fmt(r.created_at) }, { h: 'Oyuncu', f: (r) => r.player_name }, { h: 'Kanal', f: (r) => L.channel[r.channel] || r.channel }, { h: 'Kural', f: (r) => r.rule }], o.recent_events, { empty: 'Olay yok.' }))));
    const s = await api('/stats').catch(() => null);
    if (s) {
      const bars = (title, obj, labels) => {
        const ent = Object.entries(obj || {}); const max = Math.max(1, ...ent.map(([, v]) => v));
        return h('div', { class: 'card' }, h('h2', {}, title), ent.length ? h('div', { class: 'bars' }, ent.map(([k, v]) => h('div', {}, h('span', {}, labels?.[k] || k), h('i', { style: null, 'data-w': Math.round((v / max) * 100) }), h('b', {}, v)))) : h('div', { class: 'muted' }, 'Veri yok.'));
      };
      const cards = h('div', { class: 'cols' },
        bars('Şikâyet nedenleri (30 gün)', s.reports_by_reason, L.reason),
        bars('Şikâyet durumları', s.reports_by_status, L.status),
        bars('Cezalar (30 gün)', s.sanctions_by_kind, L.kind),
        bars('Otomatik engellenen mesajlar (30 gün)', s.auto_blocked_by_rule));
      cards.querySelectorAll('i[data-w]').forEach((i) => { i.style.width = `${i.dataset.w}%`; });
      root.append(h('p', { class: 'muted' }, `Ortalama çözüm süresi (30 gün): ${s.avg_resolution_hours == null ? '—' : s.avg_resolution_hours + ' saat'}`), cards);
    }
  };

  pages.reports = async (root, arg, q) => {
    const f = { status: q.get('status') || 'open', reason: q.get('reason') || '', channel: q.get('channel') || '', from: q.get('from') || '', to: q.get('to') || '', q: q.get('q') || '', offset: Number(q.get('offset')) || 0 };
    const go = (patch) => { const n = { ...f, ...patch }; location.hash = '#/reports?' + new URLSearchParams(Object.entries(n).filter(([, v]) => v !== '' && v != null && v !== 0)).toString(); };
    if (arg) return reportDetail(root, arg);
    const data = await api('/reports', { query: { ...f, limit: 25 } });
    const tabs = [['open', 'Açık'], ['reviewing', 'İncelemede'], ['closed', 'Kapalı'], ['all', 'Tümü']];
    const sel = (name, opts) => h('select', { onchange: (e) => go({ [name]: e.target.value, offset: 0 }) }, opts.map(([v, l]) => h('option', { value: v, selected: f[name] === v }, l)));
    const search = h('input', { type: 'search', placeholder: 'Kullanıcı, ID ya da mesaj ara', value: f.q, onkeydown: (e) => { if (e.key === 'Enter') go({ q: e.target.value.trim(), offset: 0 }); } });
    root.append(h('h1', {}, 'Şikâyetler'),
      h('div', { class: 'tabs' }, tabs.map(([v, l]) => h('button', { class: `btn small ${f.status === v ? 'on' : ''}`, onclick: () => go({ status: v, offset: 0 }) }, l))),
      h('div', { class: 'bar' }, search,
        h('label', {}, 'Neden', sel('reason', [['', 'Hepsi'], ...Object.entries(L.reason)])),
        h('label', {}, 'Kanal', sel('channel', [['', 'Hepsi'], ...Object.entries(L.channel)])),
        h('label', {}, 'Başlangıç', h('input', { type: 'date', value: f.from, onchange: (e) => go({ from: e.target.value, offset: 0 }) })),
        h('label', {}, 'Bitiş', h('input', { type: 'date', value: f.to, onchange: (e) => go({ to: e.target.value, offset: 0 }) }))),
      table([
        { h: '#', f: (r) => r.id }, { h: 'Tarih', f: (r) => fmt(r.created_at) }, { h: 'Durum', f: (r) => badge(r.status) }, { h: 'Neden', f: (r) => L.reason[r.reason] || r.reason },
        { h: 'Şikâyet eden', f: (r) => r.reporter.name }, { h: 'Şikâyet edilen', f: (r) => r.reported.name }, { h: 'Kanal', f: (r) => L.channel[r.channel] },
        { h: 'Mesaj', f: (r) => r.message + (r.same_message_reports > 1 ? `  (${r.same_message_reports} şikâyet)` : '') },
      ], data.rows, { onRow: (r) => { location.hash = `#/reports/${r.id}`; }, empty: 'Bu filtrelerle şikâyet yok.' }),
      pager(data.total, f.offset, 25, (o) => go({ offset: o })));
  };

  async function reportDetail(root, id) {
    const d = await api(`/reports/${id}`);
    const r = d.report; const rank = state.me.rank;
    const reload = () => render();
    const ctxMsg = (m, cls) => h('div', { class: `msg ${cls || ''}` }, h('small', {}, `${m.name || (m.from === 'reported' ? r.reported.name : r.reporter.name)} · ${fmt(m.at || m.ts)}${m.hidden ? ' · gizlenmiş' : ''}`), m.text);
    const before = d.dm_context?.length ? null : (r.context_before || []);
    const ctx = h('div', {},
      h('h3', {}, 'Mesaj bağlamı'),
      r.channel === 'dm'
        ? (d.dm_context.length ? d.dm_context.map((m) => ctxMsg(m, `${m.target ? 'target' : ''} ${m.from === 'reported' ? '' : 'me-side'}`)) : h('div', { class: 'muted' }, 'Bağlam bulunamadı.'))
        : [
          (before || []).map((m) => ctxMsg(m)),
          h('div', { class: 'msg target' }, h('small', {}, `${r.reported.name} · ${fmt(r.message_sent_at)} (şikâyet edilen mesaj)`), r.message_text),
          (d.table_after || []).map((m) => ctxMsg(m)),
          (d.table_after || []).length ? null : h('div', { class: 'muted' }, 'Mesaj sonrası bağlam: masa sohbeti kalıcı saklanmadığı için yalnızca sunucu belleğinde duruyorsa gösterilir.'),
        ]);
    const act = (action, label, cls, needNote) => h('button', { class: `btn ${cls || ''}`, onclick: async () => {
      let note = '';
      if (needNote) { const v = await askForm(label, [{ name: 'note', label: 'Karar notu (zorunlu)', type: 'textarea', required: true }], { ok: label }); if (!v) return; note = v.note; }
      if (await run(() => api(`/reports/${id}/action`, { method: 'POST', body: { action, note } }), 'Kaydedildi.')) reload();
    } }, label);
    const sanctionBtn = (kind, label, cls) => h('button', { class: `btn ${cls}`, onclick: () => sanctionDialog(r.reported.id, r.reported.name, kind, Number(id), reload) }, label);

    root.append(
      h('p', {}, h('a', { href: '#/reports' }, '‹ Şikâyetler')),
      h('h1', {}, `Şikâyet #${r.id} `, badge(r.status)),
      h('div', { class: 'cols' },
        h('div', { class: 'card' }, h('dl', { class: 'kv' },
          h('dt', {}, 'Neden'), h('dd', {}, L.reason[r.reason] || r.reason), h('dt', {}, 'Kanal'), h('dd', {}, L.channel[r.channel] + (r.table_id ? ` (${r.table_id})` : '')),
          h('dt', {}, 'Şikâyet eden'), h('dd', {}, userLink(r.reporter.id, r.reporter.name)), h('dt', {}, 'Şikâyet edilen'), h('dd', {}, userLink(r.reported.id, r.reported.name)),
          h('dt', {}, 'Tarih'), h('dd', {}, fmt(r.created_at)), h('dt', {}, 'Oyuncu notu'), h('dd', {}, r.note || '—'),
          h('dt', {}, 'İnceleyen'), h('dd', {}, r.reviewed_by ? `${r.reviewed_by} · ${fmt(r.reviewed_at)}` : '—'), h('dt', {}, 'Karar notu'), h('dd', {}, r.resolution_note || '—')),
          d.active_sanctions.length ? h('p', {}, 'Aktif ceza: ', d.active_sanctions.map((s) => badge(s.kind, L.kind[s.kind]))) : null,
          h('div', { class: 'actions' },
            r.status === 'open' ? act('review', 'İncelemeye al', 'gold') : null,
            ['open', 'reviewing'].includes(r.status) ? [act('resolve', 'Çözüldü', 'primary', true), act('dismiss', 'Reddet', '', true)] : null,
            ['actioned', 'dismissed'].includes(r.status) && rank >= 2 ? act('reopen', 'Yeniden aç', '', true) : null),
          h('div', { class: 'actions' }, sanctionBtn('mute', 'Sustur', ''), rank >= 2 ? [sanctionBtn('suspend', 'Uzaklaştır', 'gold'), sanctionBtn('ban', 'Kalıcı ban', 'danger')] : null)),
        h('div', { class: 'card' }, ctx)),
      h('div', { class: 'cols' },
        h('div', { class: 'card' }, h('h2', {}, 'Aynı mesaja diğer şikâyetler'), d.same_message_reports.length ? d.same_message_reports.map((s) => h('div', { class: 'note' }, `#${s.id} · ${L.reason[s.reason] || s.reason} · ${s.reporter} · ${fmt(s.created_at)}${s.note ? ' — ' + s.note : ''}`)) : h('div', { class: 'muted' }, 'Yok.')),
        h('div', { class: 'card' }, h('h2', {}, `${r.reported.name} hakkındaki geçmiş şikâyetler`),
          table([{ h: '#', f: (x) => x.id }, { h: 'Tarih', f: (x) => fmt(x.created_at) }, { h: 'Durum', f: (x) => badge(x.status) }, { h: 'Neden', f: (x) => L.reason[x.reason] || x.reason }], d.history_about_reported, { onRow: (x) => { location.hash = `#/reports/${x.id}`; }, empty: 'Başka şikâyet yok.' }))),
      notesCard('report', String(r.id), d.notes, reload));
  }

  function notesCard(type, target, notes, reload) {
    const box = h('textarea', { maxlength: 1000, placeholder: 'Yönetici notu (yalnızca yetkililer görür)' });
    return h('div', { class: 'card' }, h('h2', {}, 'Yönetici notları'),
      notes.length ? notes.map((n) => h('div', { class: 'note' }, h('small', { class: 'muted' }, `${n.by} · ${fmt(n.at)}`), h('div', {}, n.note))) : h('div', { class: 'muted' }, 'Not yok.'),
      box, h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: async () => {
        if (!box.value.trim()) return;
        if (await run(() => api('/notes', { method: 'POST', body: { type, target, note: box.value } }), 'Not eklendi.')) reload();
      } }, 'Not ekle')));
  }

  async function sanctionDialog(playerId, name, kind, reportId, after) {
    const needsDur = kind !== 'ban';
    const fields = [{ name: 'reason', label: 'Gerekçe (zorunlu)', type: 'textarea', required: true }];
    if (needsDur) fields.unshift({ name: 'dur', label: 'Süre', type: 'select', options: [['10', '10 dakika'], ['60', '1 saat'], ['360', '6 saat'], ['1440', '1 gün'], ['4320', '3 gün'], ['10080', '7 gün'], ...(state.me.rank >= 2 ? [['43200', '30 gün'], ['129600', '90 gün'], ['525600', '1 yıl']] : [])] });
    const title = { mute: 'Sohbetten sustur', suspend: 'Geçici uzaklaştır', ban: 'Kalıcı ban' }[kind];
    const v = await askForm(`${title}: ${name}`, fields, { ok: title, danger: kind !== 'mute', intro: kind === 'ban' ? 'Bu hesap siteye bir daha giremez. Bu işlem kayıt altına alınır ve şifre doğrulaması ister.' : kind === 'suspend' ? 'Süre boyunca hesap siteye giremez; oyuncu masadan alınır.' : 'Süre boyunca hiçbir sohbet kanalına yazamaz.' });
    if (!v) return;
    if (kind === 'ban' && !(await reauthIfNeeded())) return;
    if (await run(() => api(`/users/${encodeURIComponent(playerId)}/sanction`, { method: 'POST', body: { kind, reason: v.reason, minutes: needsDur ? Number(v.dur) : undefined, reportId, confirm: true } }), 'Ceza uygulandı.')) after?.();
  }

  pages.users = async (root, arg, q) => {
    if (arg) return userDetail(root, arg);
    const f = { q: q.get('q') || '', offset: Number(q.get('offset')) || 0 };
    const go = (p) => { const n = { ...f, ...p }; location.hash = '#/users?' + new URLSearchParams(Object.entries(n).filter(([, v]) => v !== '' && v !== 0)).toString(); };
    const data = await api('/users', { query: { q: f.q, limit: 25, offset: f.offset } });
    root.append(h('h1', {}, 'Kullanıcılar'),
      h('div', { class: 'bar' }, h('input', { type: 'search', placeholder: 'Ad, kullanıcı ID ya da arkadaş kodu', value: f.q, onkeydown: (e) => { if (e.key === 'Enter') go({ q: e.target.value.trim(), offset: 0 }); } })),
      table([
        { h: 'Kullanıcı', f: (r) => r.name || r.player_id }, { h: 'Tür', f: (r) => (r.is_guest ? 'Misafir' : 'Kayıtlı') }, { h: 'Kayıt', f: (r) => fmt(r.created_at) }, { h: 'Bakiye', f: (r) => num(r.balance) },
        { h: 'Durum', f: (r) => h('span', {}, r.sanctions.map((k) => badge(k, L.kind[k])), r.under_review ? badge('reviewing', 'İncelemede') : null, r.staff_role ? badge(r.staff_role, L.role[r.staff_role]) : null) },
      ], data.rows, { onRow: (r) => { location.hash = `#/users/${encodeURIComponent(r.player_id)}`; }, empty: 'Kullanıcı bulunamadı.' }),
      pager(data.total, f.offset, 25, (o) => go({ offset: o })));
  };

  async function userDetail(root, id) {
    const d = await api(`/users/${encodeURIComponent(id)}`);
    const u = d.user; const rank = state.me.rank; const reload = () => render();
    const active = d.sanctions.filter((s) => s.status === 'active');
    const has = (k) => active.some((s) => s.kind === k);
    const btn = (label, cls, fn) => h('button', { class: `btn ${cls || ''}`, onclick: fn }, label);
    const revoke = (s) => btn(`${L.kind[s.kind]} kaldır`, '', async () => {
      const v = await askForm(`${L.kind[s.kind]} kaldır`, [{ name: 'reason', label: 'Gerekçe (zorunlu)', type: 'textarea', required: true }], { ok: 'Kaldır', intro: `${u.name}` });
      if (v && await run(() => api(`/sanctions/${s.id}/revoke`, { method: 'POST', body: { reason: v.reason } }), 'Ceza kaldırıldı.')) reload();
    });
    const canMod = !u.staff_role || rank > ({ moderator: 1, admin: 2, owner: 3 }[u.staff_role]);
    root.append(h('p', {}, h('a', { href: '#/users' }, '‹ Kullanıcılar')),
      h('h1', {}, u.name || u.player_id, ' ', d.online ? badge('actioned', 'Çevrimiçi') : badge('dismissed', 'Çevrimdışı'), ' ', u.staff_role ? badge(u.staff_role, L.role[u.staff_role]) : null),
      h('div', { class: 'cols' },
        h('div', { class: 'card' }, h('dl', { class: 'kv' },
          h('dt', {}, 'Kullanıcı ID'), h('dd', {}, u.player_id), h('dt', {}, 'Tür'), h('dd', {}, u.is_guest ? 'Misafir' : 'Kayıtlı'), h('dt', {}, 'Kayıt tarihi'), h('dd', {}, fmt(u.created_at)),
          h('dt', {}, 'Bakiye'), h('dd', {}, num(u.balance)), h('dt', {}, 'Oynanan el'), h('dd', {}, num(u.hands_played)), h('dt', {}, 'Kazanılan el'), h('dd', {}, num(u.hands_won)),
          h('dt', {}, 'Masa'), h('dd', {}, d.table || '—'), h('dt', {}, 'Şikâyet (hakkında/yapan)'), h('dd', {}, `${d.reports_about.length} / ${d.reports_by_count}`),
          h('dt', {}, 'İnceleme'), h('dd', {}, d.review_flag ? `Evet — ${d.review_flag.reason}` : 'Hayır')),
          canMod ? h('div', { class: 'actions' },
            !has('mute') ? btn('Sustur', '', () => sanctionDialog(u.player_id, u.name, 'mute', null, reload)) : null,
            rank >= 2 && !has('suspend') && !has('ban') ? btn('Geçici uzaklaştır', 'gold', () => sanctionDialog(u.player_id, u.name, 'suspend', null, reload)) : null,
            rank >= 2 && !has('ban') ? btn('Kalıcı ban', 'danger', () => sanctionDialog(u.player_id, u.name, 'ban', null, reload)) : null,
            active.filter((s) => s.kind === 'mute' || rank >= 2).map(revoke),
            rank >= 3 ? btn('💰 Bakiye ekle / düzelt', 'gold', async () => {
              const v = await askForm(`Bakiye: ${u.name}`, [{ name: 'amount', label: 'Tutar (eklemek için +, düşmek için −; en çok 1.000.000)', type: 'number', required: true, placeholder: '5000' }, { name: 'reason', label: 'Gerekçe (zorunlu)', type: 'textarea', required: true }],
                { ok: 'Uygula', danger: true, intro: `Mevcut bakiye: ${num(u.balance)}. Bu işlem kayıt altına alınır ve şifre doğrulaması ister.` });
              if (!v) return;
              const amount = Number(v.amount);
              if (!Number.isInteger(amount) || amount === 0) { toast('Tutar geçerli bir tam sayı olmalı.', 'err'); return; }
              if (await reauthIfNeeded() && await run(() => api(`/users/${encodeURIComponent(u.player_id)}/balance`, { method: 'POST', body: { amount, reason: v.reason, confirm: true } }), 'Bakiye güncellendi.')) reload();
            }) : null,
            btn(d.review_flag ? 'İncelemeden çıkar' : 'İncelemeye al', '', async () => {
              const v = await askForm(d.review_flag ? 'İncelemeden çıkar' : 'İncelemeye al', [{ name: 'reason', label: 'Gerekçe (zorunlu)', type: 'textarea', required: true }]);
              if (v && await run(() => api(`/users/${encodeURIComponent(u.player_id)}/review`, { method: 'POST', body: { on: !d.review_flag, reason: v.reason } }), 'Kaydedildi.')) reload();
            })) : h('p', { class: 'muted' }, 'Eşit ya da daha yüksek yetkili hesaba işlem yapılamaz.')),
        h('div', { class: 'card' }, h('h2', {}, 'Ceza geçmişi'),
          table([{ h: 'Tür', f: (s) => badge(s.kind, L.kind[s.kind]) }, { h: 'Durum', f: (s) => badge(s.status) }, { h: 'Gerekçe', f: (s) => s.reason }, { h: 'Bitiş', f: (s) => (s.ends_at ? fmt(s.ends_at) : 'Süresiz') }, { h: 'Veren', f: (s) => s.by }], d.sanctions, { empty: 'Ceza yok.' }))),
      h('div', { class: 'cols' },
        h('div', { class: 'card' }, h('h2', {}, 'Hakkındaki şikâyetler'), table([{ h: '#', f: (r) => r.id }, { h: 'Tarih', f: (r) => fmt(r.created_at) }, { h: 'Durum', f: (r) => badge(r.status) }, { h: 'Neden', f: (r) => L.reason[r.reason] || r.reason }], d.reports_about, { onRow: (r) => { location.hash = `#/reports/${r.id}`; }, empty: 'Şikâyet yok.' })),
        h('div', { class: 'card' }, h('h2', {}, 'Otomatik engellenen mesajlar'), table([{ h: 'Zaman', f: (e) => fmt(e.at) }, { h: 'Kanal', f: (e) => L.channel[e.channel] || e.channel }, { h: 'Kural', f: (e) => e.rule }], d.events, { empty: 'Olay yok.' }))),
      notesCard('user', u.player_id, d.notes, reload));
  }

  pages.sanctions = async (root, arg, q) => {
    const f = { state: q.get('state') || 'active', kind: q.get('kind') || '', q: q.get('q') || '', offset: Number(q.get('offset')) || 0 };
    const go = (p) => { const n = { ...f, ...p }; location.hash = '#/sanctions?' + new URLSearchParams(Object.entries(n).filter(([, v]) => v !== '' && v !== 0)).toString(); };
    const data = await api('/sanctions', { query: { ...f, limit: 25 } });
    root.append(h('h1', {}, 'Cezalar'),
      h('div', { class: 'tabs' }, [['active', 'Aktif'], ['history', 'Geçmiş'], ['all', 'Tümü']].map(([v, l]) => h('button', { class: `btn small ${f.state === v ? 'on' : ''}`, onclick: () => go({ state: v, offset: 0 }) }, l))),
      h('div', { class: 'bar' }, h('input', { type: 'search', placeholder: 'Kullanıcı ara', value: f.q, onkeydown: (e) => { if (e.key === 'Enter') go({ q: e.target.value.trim(), offset: 0 }); } }),
        h('select', { onchange: (e) => go({ kind: e.target.value, offset: 0 }) }, [['', 'Tüm türler'], ...Object.entries(L.kind)].map(([v, l]) => h('option', { value: v, selected: f.kind === v }, l)))),
      table([{ h: 'Kullanıcı', f: (s) => userLink(s.player_id, s.name) }, { h: 'Tür', f: (s) => badge(s.kind, L.kind[s.kind]) }, { h: 'Durum', f: (s) => badge(s.status) }, { h: 'Gerekçe', f: (s) => s.reason },
        { h: 'Başlangıç', f: (s) => fmt(s.starts_at) }, { h: 'Bitiş', f: (s) => (s.ends_at ? fmt(s.ends_at) : 'Süresiz') }, { h: 'Veren', f: (s) => s.by },
        { h: 'Kaldıran', f: (s) => (s.revoked_by ? `${s.revoked_by} — ${s.revoke_reason || ''}` : '—') }], data.rows, { empty: 'Ceza kaydı yok.' }),
      pager(data.total, f.offset, 25, (o) => go({ offset: o })));
  };

  function auditTable(rows) {
    return table([{ h: 'Zaman', f: (r) => fmt(r.at) }, { h: 'Yetkili', f: (r) => `${r.actor}${r.actor_role && r.actor_role !== 'system' ? ` (${L.role[r.actor_role] || r.actor_role})` : ''}` }, { h: 'İşlem', f: (r) => L.action[r.action] || r.action },
      { h: 'Hedef', f: (r) => r.target || r.target_id || '—' }, { h: 'Gerekçe', f: (r) => r.reason || '—' },
      { h: 'Önce → Sonra', f: (r) => h('span', { class: 'diff' }, r.before || r.after ? `${JSON.stringify(r.before ?? null)} → ${JSON.stringify(r.after ?? null)}` : '—') }, { h: 'IP', f: (r) => r.ip || '—' }], rows, { empty: 'Kayıt yok.' });
  }

  pages.history = async (root, arg, q) => {
    const f = { actor: q.get('actor') || '', target: q.get('target') || '', offset: Number(q.get('offset')) || 0 };
    const go = (p) => { const n = { ...f, ...p }; location.hash = '#/history?' + new URLSearchParams(Object.entries(n).filter(([, v]) => v !== '' && v !== 0)).toString(); };
    const [data, ev] = await Promise.all([api('/audit', { query: { scope: 'moderation', actor: f.actor, target: f.target, limit: 25, offset: f.offset } }), api('/events', { query: { limit: 10 } })]);
    root.append(h('h1', {}, 'Moderasyon Geçmişi'),
      h('div', { class: 'bar' }, h('input', { type: 'search', placeholder: 'Kullanıcı (hedef) ara', value: f.target, onkeydown: (e) => { if (e.key === 'Enter') go({ target: e.target.value.trim(), offset: 0 }); } }),
        h('input', { type: 'search', placeholder: 'Yetkili ara', value: f.actor, onkeydown: (e) => { if (e.key === 'Enter') go({ actor: e.target.value.trim(), offset: 0 }); } })),
      auditTable(data.rows), pager(data.total, f.offset, 25, (o) => go({ offset: o })),
      h('h2', {}, 'Otomatik engellenen mesajlar (son 10)'),
      table([{ h: 'Zaman', f: (e) => fmt(e.at) }, { h: 'Oyuncu', f: (e) => userLink(e.player_id, e.player) }, { h: 'Kanal', f: (e) => L.channel[e.channel] || e.channel }, { h: 'Kural', f: (e) => e.rule }, { h: 'Alıntı', f: (e) => e.excerpt || '—' }], ev.rows, { empty: 'Olay yok.' }));
  };

  pages.admins = async (root, arg, q) => {
    if (state.me.rank < 2) return root.append(h('div', { class: 'card' }, 'Bu bölüm için yetkiniz yok.'));
    const offset = Number(q.get('offset')) || 0;
    const [staff, audit] = await Promise.all([api('/staff'), api('/audit', { query: { scope: 'all', limit: 25, offset } })]);
    const reload = () => render();
    root.append(h('h1', {}, 'Yönetici İşlemleri'),
      h('div', { class: 'card' }, h('h2', {}, 'Yetkili ekip'),
        table([{ h: 'Ad', f: (s) => s.name }, { h: 'Rol', f: (s) => badge(s.role, L.role[s.role]) }, { h: 'Kaynak', f: (s) => (s.source === 'env' ? 'Sunucu ayarı' : 'Panel') }, { h: 'Durum', f: (s) => (s.disabled ? 'Pasif' : 'Aktif') },
          { h: '', f: (s) => (state.me.can.staffManage && s.role !== 'owner' && !s.disabled ? h('button', { class: 'btn small danger', onclick: async () => {
            const v = await askForm('Yetkiyi kaldır', [], { ok: 'Kaldır', danger: true, intro: `${s.name} yönetici yetkisini kaybedecek.` });
            if (v && await reauthIfNeeded() && await run(() => api(`/staff/${encodeURIComponent(s.player_id)}/remove`, { method: 'POST', body: { confirm: true } }), 'Yetki kaldırıldı.')) reload();
          } }, 'Kaldır') : '') }], staff, { empty: 'Ekip boş.' }),
        state.me.can.staffManage ? h('div', { class: 'actions' }, h('button', { class: 'btn primary', onclick: async () => {
          const v = await askForm('Yetkili ekle / rol değiştir', [{ name: 'playerId', label: 'Kullanıcı ID (Kullanıcılar sayfasından kopyalayın)', required: true }, { name: 'role', label: 'Rol', type: 'select', options: [['moderator', 'Moderatör'], ['admin', 'Admin']] }], { ok: 'Kaydet', danger: true, intro: 'Owner rolü panelden verilemez; yalnızca sunucu ortam değişkeniyle tanımlanır.' });
          if (v && await reauthIfNeeded() && await run(() => api('/staff', { method: 'POST', body: { playerId: v.playerId, role: v.role, confirm: true } }), 'Kaydedildi.')) reload();
        } }, 'Yetkili ekle / rol değiştir')) : null),
      h('h2', {}, 'Tüm yönetici işlemleri (silinemez kayıt)'), auditTable(audit.rows),
      pager(audit.total, offset, 25, (o) => { location.hash = `#/admins?offset=${o}`; }));
  };

  pages.settings = async (root) => {
    const rank = state.me.rank; const reload = () => render();
    const st = await api('/settings');
    const sys = rank >= 2 ? await api('/system') : null;
    const ann = st.announcement || {}; const mnt = st.maintenance || {};
    root.append(h('h1', {}, 'Sistem Ayarları'));
    if (rank >= 2) {
      const text = h('textarea', { maxlength: 300, placeholder: 'Tüm oyunculara gösterilecek duyuru' }); text.value = ann.active ? ann.text || '' : '';
      const lvl = h('select', {}, [['info', 'Bilgi'], ['warn', 'Uyarı']].map(([v, l]) => h('option', { value: v, selected: ann.level === v }, l)));
      const mins = h('select', {}, [['0', 'Elle kapatana kadar'], ['60', '1 saat'], ['1440', '1 gün'], ['10080', '7 gün']].map(([v, l]) => h('option', { value: v }, l)));
      root.append(h('div', { class: 'card' }, h('h2', {}, 'Site duyurusu'), ann.active ? h('p', {}, badge('warn', 'Yayında')) : h('p', { class: 'muted' }, 'Şu an duyuru yok.'),
        text, h('div', { class: 'bar' }, h('label', {}, 'Tür', lvl), h('label', {}, 'Süre', mins)),
        h('div', { class: 'actions' },
          h('button', { class: 'btn primary', onclick: async () => { if (await run(() => api('/settings/announcement', { method: 'POST', body: { text: text.value, level: lvl.value, minutes: Number(mins.value), active: true } }), 'Duyuru yayında.')) reload(); } }, 'Yayınla'),
          ann.active ? h('button', { class: 'btn', onclick: async () => { if (await run(() => api('/settings/announcement', { method: 'POST', body: { text: ann.text, active: false } }), 'Duyuru kaldırıldı.')) reload(); } }, 'Duyuruyu kaldır') : null)));
    }
    if (rank >= 3) {
      root.append(h('div', { class: 'card' }, h('h2', {}, 'Bakım modu'), h('p', {}, mnt.on ? badge('open', 'AÇIK') : badge('dismissed', 'Kapalı'), ' ', h('span', { class: 'muted' }, 'Açıkken yetkili ekip dışındaki oyuncular bağlanamaz ve masaya katılamaz.')),
        h('button', { class: `btn ${mnt.on ? 'primary' : 'danger'}`, onclick: async () => {
          const v = await askForm(mnt.on ? 'Bakım modunu kapat' : 'Bakım modunu aç', mnt.on ? [] : [{ name: 'message', label: 'Oyunculara gösterilecek mesaj', type: 'text', value: 'Kısa bir bakım yapıyoruz, birazdan döneceğiz.' }], { ok: 'Onayla', danger: !mnt.on });
          if (v && await reauthIfNeeded() && await run(() => api('/settings/maintenance', { method: 'POST', body: { on: !mnt.on, message: v.message || '', confirm: true } }), 'Kaydedildi.')) reload();
        } }, mnt.on ? 'Bakım modunu kapat' : 'Bakım modunu aç')));
    }
    if (sys) {
      root.append(h('div', { class: 'cols' },
        h('div', { class: 'card' }, h('h2', {}, 'Sunucu'), h('dl', { class: 'kv' }, h('dt', {}, 'Çevrimiçi (kayıtlı)'), h('dd', {}, num(sys.online)), h('dt', {}, 'Misafir'), h('dd', {}, num(sys.guests)), h('dt', {}, 'Çalışma süresi'), h('dd', {}, `${Math.floor(sys.uptime / 3600)} sa ${Math.floor((sys.uptime % 3600) / 60)} dk`), h('dt', {}, 'Bellek'), h('dd', {}, `${sys.memoryMb} MB`))),
        h('div', { class: 'card' }, h('h2', {}, 'Masalar'), table([{ h: 'Masa', f: (t) => t.tableId }, { h: 'Evre', f: (t) => t.phase }, { h: 'Koltuk', f: (t) => t.seated }, { h: 'Oyuncu', f: (t) => t.players }], sys.tables, { empty: 'Aktif masa yok.' }))),
        h('div', { class: 'card' }, h('h2', {}, 'Çevrimiçi oyuncular'), table([{ h: 'Oyuncu', f: (p) => userLink(p.id, p.name) }, { h: 'Masa', f: (p) => p.table || 'Lobi' }], sys.players, { empty: 'Kimse çevrimiçi değil.' })),
        h('div', { class: 'card' }, h('h2', {}, 'Son sunucu hataları'), h('p', { class: 'muted' }, 'Yalnızca bu sunucu sürecinin belleğinde tutulur; yeniden başlatınca sıfırlanır.'), table([{ h: 'Zaman', f: (e) => fmt(e.at) }, { h: 'Tür', f: (e) => e.kind }, { h: 'Mesaj', f: (e) => e.message }], sys.errors, { empty: 'Kayıtlı hata yok.' })));
    }
  };

  /* ------------------------------- yönlendirme ----------------------------- */
  const MENU = [['overview', 'Genel Bakış', '📊'], ['reports', 'Şikâyetler', '🚩'], ['users', 'Kullanıcılar', '👥'], ['sanctions', 'Cezalar', '⛔'], ['history', 'Moderasyon Geçmişi', '🧾'], ['admins', 'Yönetici İşlemleri', '🛡️', 2], ['settings', 'Sistem Ayarları', '⚙️']];

  function route() {
    const raw = location.hash.replace(/^#\/?/, '');
    const [p, query] = raw.split('?');
    const [name, ...rest] = (p || 'overview').split('/');
    return { name: pages[name] ? name : 'overview', arg: rest.length ? decodeURIComponent(rest.join('/')) : null, q: new URLSearchParams(query || '') };
  }

  function buildMenu(active) {
    const side = $('side'); side.replaceChildren();
    for (const [key, label, icon, min] of MENU) {
      if (min && state.me.rank < min) continue;
      const a = h('a', { href: `#/${key}`, class: key === active ? 'on' : '' }, h('span', {}, icon), label);
      if (key === 'reports' && state.pendingReports) a.append(h('span', { class: 'cnt' }, state.pendingReports));
      side.append(a);
    }
  }
  function updateCounts() { buildMenu(route().name); const n = $('bellN'); n.textContent = state.pendingReports; n.classList.toggle('hidden', !state.pendingReports); }

  let token = 0;
  async function render() {
    if (!state.me) return;
    const mine = ++token; const { name, arg, q } = route();
    buildMenu(name); closeMenu();
    const root = h('div', {}); $('view').replaceChildren(root);
    try { await pages[name](root, arg, q); } catch (e) { if (mine === token) root.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'Yüklenemedi'), h('p', { class: 'err' }, e.message))); }
    if (mine !== token) return;
    $('view').focus({ preventScroll: true });
  }

  function openMenu() { $('side').classList.add('open'); $('scrim').classList.remove('hidden'); $('menuBtn').setAttribute('aria-expanded', 'true'); }
  function closeMenu() { $('side').classList.remove('open'); $('scrim').classList.add('hidden'); $('menuBtn').setAttribute('aria-expanded', 'false'); }

  /* ------------------------------ giriş / oturum --------------------------- */
  function showLogin(msg) {
    state.me = null; state.csrf = null; state.sock?.disconnect(); state.sock = null;
    $('app').classList.add('hidden'); $('login').classList.remove('hidden');
    $('lErr').textContent = msg || '';
  }

  function connectLive() {
    if (typeof io !== 'function') return;
    state.sock?.disconnect();
    const s = io('/admin', { transports: ['websocket', 'polling'], withCredentials: true });
    state.sock = s;
    s.on('pulse', (p) => { $('live').textContent = `● ${p.online}`; });
    s.on('report_new', (r) => { state.pendingReports += 1; updateCounts(); toast(`Yeni şikâyet: ${L.reason[r.reason] || r.reason || ''} — ${r.reported || ''}`); if (route().name === 'reports' && !route().arg) render(); });
    s.on('report_changed', () => { api('/overview').then((o) => { state.pendingReports = o.pending_reports; updateCounts(); }).catch(() => {}); });
  }

  function enter(me, csrf) {
    state.me = me; state.csrf = csrf;
    $('login').classList.add('hidden'); $('app').classList.remove('hidden');
    $('meName').textContent = me.name; $('meRole').textContent = L.role[me.role]; $('meRole').className = `badge ${me.role}`;
    connectLive();
    api('/overview').then((o) => { state.pendingReports = o.pending_reports; updateCounts(); }).catch(() => {});
    render();
  }

  async function serverLogin(accessToken) {
    const r = await api('/login', { method: 'POST', body: { token: accessToken } });
    enter(r.me, r.csrf);
  }

  async function boot() {
    // Önce var olan sunucu oturumu, sonra (Google dönüşü) Supabase oturumu.
    if (window.supabase && cfg.supabaseUrl) state.sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: true } });
    try { const m = await api('/me'); enter(m.me, m.csrf); return; } catch { /* oturum yok */ }
    if (!state.sb) { showLogin('Giriş servisi yüklenemedi (Supabase ayarı yok ya da internet bağlantısı).'); return; }
    try {
      const { data } = await state.sb.auth.getSession();
      if (data?.session) { history.replaceState(null, '', location.pathname); state.email = data.session.user.email; await serverLogin(data.session.access_token); await state.sb.auth.signOut(); return; }
    } catch (e) { showLogin(e.message); return; }
    showLogin();
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault(); $('lErr').textContent = ''; $('lGo').disabled = true;
    try {
      const email = $('lEmail').value.trim();
      const r = await state.sb.auth.signInWithPassword({ email, password: $('lPass').value });
      if (r.error || !r.data?.session) throw new Error('E-posta ya da şifre hatalı.');
      state.email = email; state.viaPassword = true;
      await serverLogin(r.data.session.access_token);
      $('lPass').value = '';
    } catch (err) { $('lErr').textContent = err.message; } finally { $('lGo').disabled = false; }
  });
  $('lGoogle').addEventListener('click', async () => {
    const r = await state.sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: `${location.origin}/admin/` } });
    if (r.error) $('lErr').textContent = r.error.message;
  });
  $('logout').addEventListener('click', async () => { try { await api('/logout', { method: 'POST', body: {} }); } catch { /* yoksay */ } showLogin('Çıkış yapıldı.'); });
  $('menuBtn').addEventListener('click', () => ($('side').classList.contains('open') ? closeMenu() : openMenu()));
  $('scrim').addEventListener('click', closeMenu);
  $('bell').addEventListener('click', () => { location.hash = '#/reports?status=open'; });
  window.addEventListener('hashchange', render);
  boot();
})();
