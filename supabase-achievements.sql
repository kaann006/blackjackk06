-- Blackjack: başarımlar, rozetler, XP/seviye ve profil kişiselleştirme altyapısı.
-- Supabase > SQL Editor'de BİR KEZ çalıştırın (tekrar çalıştırmak güvenlidir; başarım listesi güncellenir, ilerleme silinmez).
--
-- Kurallar (supabase-schema.sql / supabase-moderation.sql ile aynı):
--  * Tüm tablolara ve fonksiyonlara YALNIZCA sunucu (service_role) erişir; anon/authenticated hiçbirini okuyamaz/yazamaz.
--  * Oyuncu kimliği (player_id) `text`'tir (Supabase kullanıcı kimliği).
--  * Bu dosya mevcut tablolarınıza (player_balances, profil, arkadaşlık, DM, moderasyon) DOKUNMAZ.
--    Bakiye değiştirmez: başarım ve seviye ödülleri yalnızca XP ve kozmetiktir.
--  * İlerleme YALNIZCA sunucunun doğruladığı verilerden gelir: tamamlanan turların ödeme raporu (el sonuçları),
--    giriş (oturum açma) ve sunucunun okuduğu arkadaş sayısı. İstemci bu fonksiyonlara hiçbir şekilde erişemez.
--
-- Tablolar: ach_defs, ach_stats, ach_unlocked, ach_batches, px_cosmetics, px_profile.

/* -------------------------------------------------------------------------- */
/* Tablolar                                                                   */
/* -------------------------------------------------------------------------- */

-- Başarım kataloğu (veri olarak tutulur; yeni başarım eklemek bir satır eklemektir).
create table if not exists public.ach_defs (
  id          text primary key,
  name        text not null,
  description text not null,
  icon        text not null,
  category    text not null check (category in ('oyun', 'seri', 'sosyal', 'sadakat', 'gizli')),
  metric      text not null check (metric in ('hands', 'wins', 'blackjacks', 'best_streak', 'best_win', 'login_days',
                                              'friends', 'sessions', 'best_loss_streak', 'night_hands')),
  target      bigint not null check (target > 0),
  xp          integer not null default 50 check (xp >= 0),
  hidden      boolean not null default false,   -- gizli başarım: kilidi açılana kadar adı/hedefi gösterilmez
  sort        integer not null default 0
);

-- Oyuncu başına sunucu doğrulamalı sayaçlar.
create table if not exists public.ach_stats (
  player_id        text primary key,
  hands            bigint not null default 0,
  wins             bigint not null default 0,
  losses           bigint not null default 0,
  blackjacks       bigint not null default 0,
  best_win         bigint not null default 0,    -- tek elde en yüksek net kazanç
  win_streak       integer not null default 0,   -- süren seri (beraberlik seriyi bozmaz)
  best_streak      integer not null default 0,
  loss_streak      integer not null default 0,
  best_loss_streak integer not null default 0,
  night_hands      bigint not null default 0,    -- 03:00-04:59 (Türkiye saati) arasında oynanan eller
  sessions         integer not null default 0,   -- el oynanan farklı masa oturumu sayısı
  last_session     text,
  login_days       integer not null default 0,
  last_login_day   date,
  friends          integer not null default 0,   -- ulaşılan en yüksek arkadaş sayısı
  xp               bigint not null default 0,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

-- Kazanılan başarımlar. (oyuncu, başarım) birincil anahtar: aynı başarım ikinci kez ödül veremez.
create table if not exists public.ach_unlocked (
  player_id   text not null,
  ach_id      text not null references public.ach_defs (id) on update cascade,
  unlocked_at timestamptz not null default now(),
  primary key (player_id, ach_id)
);
create index if not exists ach_unlocked_player_idx on public.ach_unlocked (player_id, unlocked_at desc);

-- İşlenmiş ödeme paketleri: aynı paket (batchId) iki kez sayılmaz. Eski satırlar temizlenir.
create table if not exists public.ach_batches (
  batch_id   text primary key,
  created_at timestamptz not null default now()
);

-- Seviye ile açılan kozmetikler (unvan ve avatar çerçevesi).
create table if not exists public.px_cosmetics (
  id        text primary key,
  kind      text not null check (kind in ('title', 'frame')),
  name      text not null,
  min_level integer not null check (min_level >= 1),
  sort      integer not null default 0
);

-- Profil tercihleri. Satır yoksa varsayılanlar: otomatik unvan, çerçevesiz, öne çıkan rozet yok,
-- profil masadaki herkese açık ('everyone'), davet almaya açık.
-- visibility: 'everyone' (masadaki oyuncular ve arkadaşlar), 'friends' (yalnızca arkadaşlar), 'private' (yalnızca seviye/unvan).
create table if not exists public.px_profile (
  player_id    text primary key,
  title        text references public.px_cosmetics (id) on update cascade on delete set null,
  frame        text references public.px_cosmetics (id) on update cascade on delete set null,
  featured     text[] not null default '{}',
  visibility   text not null default 'everyone',
  allow_invites boolean not null default true,
  updated_at   timestamptz not null default now(),
  check (coalesce(array_length(featured, 1), 0) <= 3)
);

-- Eski kurulumlardan geçiş: görünürlük 3 değerli, varsayılan 'everyone'.
alter table public.px_profile drop constraint if exists px_profile_visibility_check;
alter table public.px_profile add constraint px_profile_visibility_check check (visibility in ('everyone', 'friends', 'private'));
alter table public.px_profile alter column visibility set default 'everyone';

alter table public.ach_defs      enable row level security;
alter table public.ach_stats     enable row level security;
alter table public.ach_unlocked  enable row level security;
alter table public.ach_batches   enable row level security;
alter table public.px_cosmetics  enable row level security;
alter table public.px_profile    enable row level security;
revoke all on public.ach_defs      from anon, authenticated;
revoke all on public.ach_stats     from anon, authenticated;
revoke all on public.ach_unlocked  from anon, authenticated;
revoke all on public.ach_batches   from anon, authenticated;
revoke all on public.px_cosmetics  from anon, authenticated;
revoke all on public.px_profile    from anon, authenticated;

/* -------------------------------------------------------------------------- */
/* Katalog (tekrar çalıştırınca güncellenir; oyuncu ilerlemesine dokunmaz)      */
/* -------------------------------------------------------------------------- */

insert into public.ach_defs (id, name, description, icon, category, metric, target, xp, hidden, sort) values
  ('first_step',   'İlk Adım',          'İlk elini oyna.',                              '🎴', 'oyun',    'hands',            1,    25,  false, 10),
  ('veteran',      'Tecrübeli Oyuncu',  '100 el oyna.',                                 '🃏', 'oyun',    'hands',            100,  100, false, 20),
  ('thousand',     'Bin Elin Ustası',   '1000 el oyna.',                                '👑', 'oyun',    'hands',            1000, 400, false, 30),
  ('bj_master',    'Blackjack Ustası',  '10 kez Blackjack yap.',                        '♠️', 'oyun',    'blackjacks',       10,   150, false, 40),
  ('big_win',      'Büyük Zafer',       'Tek elde en az 1.000 net kazanç elde et.',     '💰', 'oyun',    'best_win',         1000, 150, false, 50),
  ('streak5',      'Kazanma Serisi',    'Üst üste 5 el kazan.',                         '🔥', 'seri',    'best_streak',      5,    120, false, 60),
  ('loyal',        'Sadık Oyuncu',      '7 farklı günde giriş yap.',                    '📅', 'sadakat', 'login_days',       7,    100, false, 70),
  ('social5',      'Sosyal Oyuncu',     '5 arkadaş edin.',                              '🤝', 'sosyal',  'friends',          5,    100, false, 80),
  ('regular',      'Masa Müdavimi',     '50 farklı oyun oturumuna katıl.',              '🪑', 'sadakat', 'sessions',         50,   200, false, 90),
  ('never_give_up','Pes Etmem',         'Üst üste 10 el kaybet ve oynamaya devam et.',  '🪨', 'gizli',   'best_loss_streak', 10,   75,  true,  100),
  ('night_owl',    'Gece Kuşu',         'Gece 03:00 ile 05:00 arasında el oyna.',       '🦉', 'gizli',   'night_hands',      1,    75,  true,  110)
on conflict (id) do update set
  name = excluded.name, description = excluded.description, icon = excluded.icon, category = excluded.category,
  metric = excluded.metric, target = excluded.target, xp = excluded.xp, hidden = excluded.hidden, sort = excluded.sort;

insert into public.px_cosmetics (id, kind, name, min_level, sort) values
  ('t_rookie',  'title', 'Çaylak',      1,  10),
  ('t_regular', 'title', 'Müdavim',     3,  20),
  ('t_sharp',   'title', 'Keskin Göz',  5,  30),
  ('t_veteran', 'title', 'Kıdemli',     8,  40),
  ('t_master',  'title', 'Usta',        12, 50),
  ('t_legend',  'title', 'Efsane',      20, 60),
  ('f_bronze',  'frame', 'Bronz çerçeve',   3,  10),
  ('f_silver',  'frame', 'Gümüş çerçeve',   6,  20),
  ('f_gold',    'frame', 'Altın çerçeve',   10, 30),
  ('f_emerald', 'frame', 'Zümrüt çerçeve',  15, 40)
on conflict (id) do update set kind = excluded.kind, name = excluded.name, min_level = excluded.min_level, sort = excluded.sort;

/* -------------------------------------------------------------------------- */
/* Yardımcılar                                                                */
/* -------------------------------------------------------------------------- */

-- Seviye eğrisi: seviye n, 50*(n-1)^2 XP'de başlar (2: 50, 3: 200, 5: 800, 10: 4050, 20: 18050).
create or replace function public.ach_level(p_xp bigint)
returns integer language sql immutable as $$
  select floor(sqrt(greatest(p_xp, 0) / 50.0))::integer + 1
$$;

-- Bir sayaç satırından metriğin değerini okur.
create or replace function public.ach__metric(s public.ach_stats, p_metric text)
returns bigint language sql immutable as $$
  select case p_metric
    when 'hands' then s.hands
    when 'wins' then s.wins
    when 'blackjacks' then s.blackjacks
    when 'best_streak' then s.best_streak::bigint
    when 'best_win' then s.best_win
    when 'login_days' then s.login_days::bigint
    when 'friends' then s.friends::bigint
    when 'sessions' then s.sessions::bigint
    when 'best_loss_streak' then s.best_loss_streak::bigint
    when 'night_hands' then s.night_hands
    else 0 end
$$;

-- Satırı kilitleyerek (yoksa oluşturarak) getirir; aynı oyuncunun eşzamanlı işlemleri sıraya girer.
create or replace function public.ach__lock(p_player text)
returns public.ach_stats language plpgsql security definer set search_path = public as $$
declare s public.ach_stats;
begin
  insert into public.ach_stats (player_id) values (p_player) on conflict (player_id) do nothing;
  select * into s from public.ach_stats where player_id = p_player for update;
  return s;
end $$;

-- Yeni koşulu sağlanan başarımları açar, XP'sini bir kez ekler ve açılanları döndürür.
create or replace function public.ach__eval(p_player text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s public.ach_stats;
  d public.ach_defs;
  ins integer;
  res jsonb := '[]'::jsonb;
  gained bigint := 0;
begin
  select * into s from public.ach_stats where player_id = p_player;
  for d in select * from public.ach_defs order by sort loop
    if public.ach__metric(s, d.metric) >= d.target then
      insert into public.ach_unlocked (player_id, ach_id) values (p_player, d.id) on conflict do nothing;
      get diagnostics ins = row_count;
      if ins = 1 then
        gained := gained + d.xp;
        res := res || jsonb_build_array(jsonb_build_object(
          'id', d.id, 'name', d.name, 'description', d.description, 'icon', d.icon, 'category', d.category, 'xp', d.xp, 'hidden', d.hidden));
      end if;
    end if;
  end loop;
  if gained > 0 then
    update public.ach_stats set xp = xp + gained, updated_at = now() where player_id = p_player;
  end if;
  return res;
end $$;

-- Bildirim için ortak sonuç: açılan başarımlar + XP/seviye değişimi.
create or replace function public.ach__result(p_player text, p_xp_before bigint, p_unlocked jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare x bigint;
begin
  select xp into x from public.ach_stats where player_id = p_player;
  return jsonb_build_object(
    'player_id', p_player, 'unlocked', p_unlocked,
    'xp_gain', x - p_xp_before, 'xp', x,
    'level_before', public.ach_level(p_xp_before), 'level', public.ach_level(x));
end $$;

/* -------------------------------------------------------------------------- */
/* İlerleme kaydı (YALNIZCA sunucu çağırır)                                   */
/* -------------------------------------------------------------------------- */

-- Tamamlanan turların özeti. p_rows: [{player_id, seq, best, session}]
--   seq: el sonuçları, sırayla: B=blackjack(kazanç), W=kazanç, P=beraberlik, L=kayıp/bust
--   best: bu paketteki en yüksek tek el net kazancı; session: masa oturumu kimliği.
-- XP: her el +10, kazanılan el +5, blackjack +15 ek. p_batch tekrar gelirse hiçbir şey saymaz.
create or replace function public.ach_record_round(p_batch text, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r jsonb;
  pid text;
  seq text;
  ch text;
  s public.ach_stats;
  best bigint;
  sess text;
  ins integer;
  hrs integer;
  n_hands integer; n_wins integer; n_bj integer;
  xp0 bigint;
  unlocked jsonb;
  results jsonb := '[]'::jsonb;
  i integer;
begin
  if p_batch is null or length(p_batch) = 0 or length(p_batch) > 80 then return '[]'::jsonb; end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 100 then return '[]'::jsonb; end if;

  insert into public.ach_batches (batch_id) values (p_batch) on conflict do nothing;
  get diagnostics ins = row_count;
  if ins = 0 then return '[]'::jsonb; end if;   -- bu paket zaten işlendi
  delete from public.ach_batches where created_at < now() - interval '3 days';

  hrs := extract(hour from (now() at time zone 'Europe/Istanbul'))::integer;

  for r in select * from jsonb_array_elements(p_rows) loop
    pid := r->>'player_id';
    seq := r->>'seq';
    if pid is null or length(pid) = 0 or length(pid) > 64 then continue; end if;
    if seq is null or seq !~ '^[BWPL]{1,200}$' then continue; end if;
    best := coalesce((r->>'best')::bigint, 0);
    if best < 0 then best := 0; end if;
    sess := nullif(left(coalesce(r->>'session', ''), 120), '');

    s := public.ach__lock(pid);
    xp0 := s.xp;
    n_hands := length(seq); n_wins := 0; n_bj := 0;
    for i in 1..n_hands loop
      ch := substr(seq, i, 1);
      if ch in ('B', 'W') then
        n_wins := n_wins + 1;
        if ch = 'B' then n_bj := n_bj + 1; end if;
        s.win_streak := s.win_streak + 1;
        s.best_streak := greatest(s.best_streak, s.win_streak);
        s.loss_streak := 0;
      elsif ch = 'L' then
        s.losses := s.losses + 1;
        s.loss_streak := s.loss_streak + 1;
        s.best_loss_streak := greatest(s.best_loss_streak, s.loss_streak);
        s.win_streak := 0;
      end if;   -- 'P' (beraberlik): iki seriyi de bozmaz
    end loop;

    if sess is not null and sess is distinct from s.last_session then
      s.sessions := s.sessions + 1; s.last_session := sess;
    end if;

    update public.ach_stats set
      hands = hands + n_hands, wins = wins + n_wins, blackjacks = blackjacks + n_bj,
      losses = s.losses, best_win = greatest(best_win, best),
      win_streak = s.win_streak, best_streak = s.best_streak,
      loss_streak = s.loss_streak, best_loss_streak = s.best_loss_streak,
      night_hands = night_hands + case when hrs in (3, 4) then n_hands else 0 end,
      sessions = s.sessions, last_session = s.last_session,
      xp = xp + n_hands * 10 + n_wins * 5 + n_bj * 15,
      updated_at = now()
    where player_id = pid;

    unlocked := public.ach__eval(pid);
    results := results || jsonb_build_array(public.ach__result(pid, xp0, unlocked));
  end loop;
  return results;
end $$;

-- Giriş: günde bir kez sayılır (Türkiye saatine göre gün). Yeni günde +20 XP.
create or replace function public.ach_record_login(p_player_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s public.ach_stats;
  today date := (now() at time zone 'Europe/Istanbul')::date;
  xp0 bigint;
  unlocked jsonb := '[]'::jsonb;
begin
  if p_player_id is null or length(p_player_id) = 0 or length(p_player_id) > 64 then return null; end if;
  s := public.ach__lock(p_player_id);
  xp0 := s.xp;
  if s.last_login_day is distinct from today then
    update public.ach_stats set login_days = login_days + 1, last_login_day = today, xp = xp + 20, updated_at = now()
      where player_id = p_player_id;
    unlocked := public.ach__eval(p_player_id);
  end if;
  return public.ach__result(p_player_id, xp0, unlocked);
end $$;

-- Arkadaş sayısı (sunucu, mevcut arkadaşlık sisteminden okuyup yollar). Yalnızca artar: "5 arkadaş edin".
create or replace function public.ach_set_friends(p_player_id text, p_count integer)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s public.ach_stats;
  xp0 bigint;
  unlocked jsonb := '[]'::jsonb;
begin
  if p_player_id is null or length(p_player_id) = 0 or length(p_player_id) > 64 or p_count is null or p_count < 0 then return null; end if;
  s := public.ach__lock(p_player_id);
  xp0 := s.xp;
  if p_count > s.friends then
    update public.ach_stats set friends = least(p_count, 100000), updated_at = now() where player_id = p_player_id;
    unlocked := public.ach__eval(p_player_id);
  end if;
  return public.ach__result(p_player_id, xp0, unlocked);
end $$;

/* -------------------------------------------------------------------------- */
/* Okuma                                                                      */
/* -------------------------------------------------------------------------- */

-- Kozmetik listesi (seviyeye göre kilitli/açık).
create or replace function public.px__cosmetics(p_level integer)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'kind', kind, 'name', name, 'min_level', min_level, 'unlocked', p_level >= min_level) order by kind, sort), '[]'::jsonb)
  from public.px_cosmetics
$$;

-- Oyuncunun kendi tam görünümü (profil + başarımlar + ayarlar).
create or replace function public.ach_get(p_player_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s public.ach_stats;
  p public.px_profile;
  lvl integer;
  auto_title text;
  title_id text;
  title_name text;
  achs jsonb;
begin
  s := public.ach__lock(p_player_id);
  select * into p from public.px_profile where player_id = p_player_id;
  lvl := public.ach_level(s.xp);

  select id into auto_title from public.px_cosmetics where kind = 'title' and min_level <= lvl order by min_level desc limit 1;
  title_id := coalesce(p.title, auto_title);
  select name into title_name from public.px_cosmetics where id = title_id;

  select coalesce(jsonb_agg(
    case when d.hidden and u.ach_id is null then
      jsonb_build_object('id', null::text, 'hidden', true, 'unlocked', false, 'name', 'Gizli başarım',
        'description', 'Oynadıkça keşfedeceksin.', 'icon', '❓', 'category', 'gizli', 'progress', 0, 'target', 0, 'xp', 0)
    else
      jsonb_build_object('id', d.id, 'hidden', d.hidden, 'unlocked', u.ach_id is not null, 'unlocked_at', u.unlocked_at,
        'name', d.name, 'description', d.description, 'icon', d.icon, 'category', d.category, 'xp', d.xp,
        'target', d.target, 'progress', least(public.ach__metric(s, d.metric), d.target))
    end order by (u.ach_id is null), u.unlocked_at, d.sort), '[]'::jsonb)
  into achs
  from public.ach_defs d
  left join public.ach_unlocked u on u.ach_id = d.id and u.player_id = p_player_id;

  return jsonb_build_object(
    'status', 'ok',
    'level', lvl,
    'xp', s.xp,
    'xp_level_start', 50 * (lvl - 1) * (lvl - 1),
    'xp_next', 50 * lvl * lvl,
    'title', title_name,
    'title_id', title_id,
    'title_custom', p.title is not null,
    'frame', p.frame,
    'featured', coalesce(to_jsonb(p.featured), '[]'::jsonb),
    'visibility', coalesce(p.visibility, 'everyone'),
    'allow_invites', coalesce(p.allow_invites, true),
    'stats', jsonb_build_object(
      'hands', s.hands, 'wins', s.wins, 'blackjacks', s.blackjacks, 'best_win', s.best_win,
      'best_streak', s.best_streak, 'login_days', s.login_days, 'friends', s.friends, 'sessions', s.sessions),
    'achievements', achs,
    'cosmetics', public.px__cosmetics(lvl));
end $$;

-- Başkasının göreceği görünüm. p_full=false: yalnızca seviye/unvan/çerçeve (gizli profil).
-- p_full=true: istatistikler ve rozetler. Gizli başarımlar yalnızca kazanıldıysa görünür.
create or replace function public.ach_public(p_player_id text, p_full boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s public.ach_stats;
  p public.px_profile;
  lvl integer;
  auto_title text;
  title_name text;
  badges jsonb := '[]'::jsonb;
  unlocked_n integer := 0;
  total_n integer := 0;
begin
  select * into s from public.ach_stats where player_id = p_player_id;
  if not found then s.xp := 0; s.hands := 0; s.wins := 0; s.blackjacks := 0; s.best_win := 0; end if;
  select * into p from public.px_profile where player_id = p_player_id;
  lvl := public.ach_level(s.xp);
  select id into auto_title from public.px_cosmetics where kind = 'title' and min_level <= lvl order by min_level desc limit 1;
  select name into title_name from public.px_cosmetics where id = coalesce(p.title, auto_title);

  if p_full then
    select count(*) into total_n from public.ach_defs where not hidden;
    select count(*) into unlocked_n from public.ach_unlocked u join public.ach_defs d on d.id = u.ach_id
      where u.player_id = p_player_id and not d.hidden;
    select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'name', d.name, 'icon', d.icon, 'description', d.description)
      order by array_position(p.featured, d.id)), '[]'::jsonb)
    into badges
    from public.ach_defs d
    join public.ach_unlocked u on u.ach_id = d.id and u.player_id = p_player_id
    where p.featured is not null and d.id = any (p.featured);
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'full', p_full,
    'level', lvl,
    'title', title_name,
    'frame', p.frame,
    'featured', badges,
    'stats', case when p_full then jsonb_build_object(
      'hands', s.hands, 'wins', s.wins, 'blackjacks', s.blackjacks, 'best_win', s.best_win) else null end,
    'unlocked', case when p_full then unlocked_n else null end,
    'total', case when p_full then total_n else null end);
end $$;

-- Masadaki oyuncuların seviye ve çerçevesi (herkese görünür, gizli profilde de): [{player_id, level, frame}]
create or replace function public.ach_levels(p_ids text[])
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'player_id', i, 'level', public.ach_level(coalesce(s.xp, 0)), 'frame', p.frame)), '[]'::jsonb)
  from unnest(p_ids[1:20]) as i
  left join public.ach_stats s on s.player_id = i
  left join public.px_profile p on p.player_id = i
$$;

-- Toplu ayar okuma (davet sistemi ve profil ziyareti için): [{player_id, visibility, allow_invites}]
create or replace function public.px_get_meta(p_ids text[])
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'player_id', i, 'visibility', coalesce(p.visibility, 'everyone'), 'allow_invites', coalesce(p.allow_invites, true))), '[]'::jsonb)
  from unnest(p_ids) as i left join public.px_profile p on p.player_id = i
$$;

/* -------------------------------------------------------------------------- */
/* Yazma: profil tercihleri (oyuncu yalnızca KENDİ satırını değiştirir)       */
/* -------------------------------------------------------------------------- */

-- p_patch: {title?, frame?, featured?, visibility?, allow_invites?}  (yalnızca gelen anahtarlar değişir)
-- title/frame: null = varsayılana dön. Seviyesi yetmeyen kozmetik ve kazanılmamış rozet reddedilir.
create or replace function public.px_set_profile(p_player_id text, p_patch jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s public.ach_stats;
  p public.px_profile;
  lvl integer;
  v text;
  arr text[];
  n integer;
begin
  if p_player_id is null or p_patch is null or jsonb_typeof(p_patch) <> 'object' then return jsonb_build_object('status', 'invalid'); end if;
  s := public.ach__lock(p_player_id);
  lvl := public.ach_level(s.xp);
  insert into public.px_profile (player_id) values (p_player_id) on conflict do nothing;
  select * into p from public.px_profile where player_id = p_player_id for update;

  if p_patch ? 'title' then
    if jsonb_typeof(p_patch->'title') = 'null' then p.title := null;
    else
      v := p_patch->>'title';
      if not exists (select 1 from public.px_cosmetics where id = v and kind = 'title' and min_level <= lvl) then
        return jsonb_build_object('status', 'locked_title');
      end if;
      p.title := v;
    end if;
  end if;

  if p_patch ? 'frame' then
    if jsonb_typeof(p_patch->'frame') = 'null' then p.frame := null;
    else
      v := p_patch->>'frame';
      if not exists (select 1 from public.px_cosmetics where id = v and kind = 'frame' and min_level <= lvl) then
        return jsonb_build_object('status', 'locked_frame');
      end if;
      p.frame := v;
    end if;
  end if;

  if p_patch ? 'featured' then
    if jsonb_typeof(p_patch->'featured') <> 'array' or jsonb_array_length(p_patch->'featured') > 3 then
      return jsonb_build_object('status', 'too_many');
    end if;
    select coalesce(array_agg(x), '{}') into arr from jsonb_array_elements_text(p_patch->'featured') as x;
    select count(distinct x) into n from unnest(arr) as x;
    if n <> coalesce(array_length(arr, 1), 0) then return jsonb_build_object('status', 'invalid'); end if;
    if exists (
      select 1 from unnest(arr) as x
      where not exists (select 1 from public.ach_unlocked u where u.player_id = p_player_id and u.ach_id = x)
    ) then
      return jsonb_build_object('status', 'not_unlocked');
    end if;
    p.featured := arr;
  end if;

  if p_patch ? 'visibility' then
    v := p_patch->>'visibility';
    if v not in ('everyone', 'friends', 'private') then return jsonb_build_object('status', 'invalid'); end if;
    p.visibility := v;
  end if;

  if p_patch ? 'allow_invites' then
    if jsonb_typeof(p_patch->'allow_invites') <> 'boolean' then return jsonb_build_object('status', 'invalid'); end if;
    p.allow_invites := (p_patch->>'allow_invites')::boolean;
  end if;

  update public.px_profile set title = p.title, frame = p.frame, featured = p.featured,
    visibility = p.visibility, allow_invites = p.allow_invites, updated_at = now()
  where player_id = p_player_id;
  return jsonb_build_object('status', 'ok');
end $$;

/* -------------------------------------------------------------------------- */
/* İzinler                                                                    */
/* -------------------------------------------------------------------------- */

revoke all on function public.ach_level(bigint)                          from public, anon, authenticated;
revoke all on function public.ach__metric(public.ach_stats, text)         from public, anon, authenticated;
revoke all on function public.ach__lock(text)                            from public, anon, authenticated;
revoke all on function public.ach__eval(text)                            from public, anon, authenticated;
revoke all on function public.ach__result(text, bigint, jsonb)           from public, anon, authenticated;
revoke all on function public.ach_record_round(text, jsonb)              from public, anon, authenticated;
revoke all on function public.ach_record_login(text)                     from public, anon, authenticated;
revoke all on function public.ach_set_friends(text, integer)             from public, anon, authenticated;
revoke all on function public.px__cosmetics(integer)                     from public, anon, authenticated;
revoke all on function public.ach_get(text)                              from public, anon, authenticated;
revoke all on function public.ach_public(text, boolean)                  from public, anon, authenticated;
revoke all on function public.px_get_meta(text[])                        from public, anon, authenticated;
revoke all on function public.ach_levels(text[])                         from public, anon, authenticated;
revoke all on function public.px_set_profile(text, jsonb)                from public, anon, authenticated;

grant execute on function public.ach_level(bigint)                       to service_role;
grant execute on function public.ach__metric(public.ach_stats, text)      to service_role;
grant execute on function public.ach__lock(text)                         to service_role;
grant execute on function public.ach__eval(text)                         to service_role;
grant execute on function public.ach__result(text, bigint, jsonb)        to service_role;
grant execute on function public.ach_record_round(text, jsonb)           to service_role;
grant execute on function public.ach_record_login(text)                  to service_role;
grant execute on function public.ach_set_friends(text, integer)          to service_role;
grant execute on function public.px__cosmetics(integer)                  to service_role;
grant execute on function public.ach_get(text)                           to service_role;
grant execute on function public.ach_public(text, boolean)               to service_role;
grant execute on function public.px_get_meta(text[])                     to service_role;
grant execute on function public.ach_levels(text[])                      to service_role;
grant execute on function public.px_set_profile(text, jsonb)             to service_role;
