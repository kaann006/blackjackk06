-- Blackjack: yönetici paneli (roller, cezalar, işlem kayıtları, ayarlar).
-- Sıra: supabase-schema.sql -> supabase-social.sql -> supabase-moderation.sql -> BU DOSYA.
-- Supabase > SQL Editor'de BİR KEZ çalıştırın (tekrar çalıştırmak güvenlidir).
--
-- Mevcut şikâyet/engelleme verilerine (chat_reports, user_blocks ...) DOKUNMAZ; yalnızca yeni tablolar ekler.
-- Tüm tablolara ve fonksiyonlara YALNIZCA sunucu (service_role) erişir; anon/authenticated hiçbirini okuyamaz.
-- Yetki kuralları (rol sırası, hedef hiyerarşisi) sunucu kodunda olduğu gibi burada da denetlenir:
-- fonksiyonlar çağıran yöneticinin rolünü tabloda kendisi doğrular.

/* -------------------------------------------------------------------------- */
/* Tablolar                                                                   */
/* -------------------------------------------------------------------------- */

create table if not exists public.admin_staff (
  player_id    text primary key,
  role         text not null check (role in ('moderator', 'admin', 'owner')),
  display_name text,
  source       text not null default 'panel' check (source in ('env', 'panel')),  -- owner yalnızca env'den gelir
  disabled     boolean not null default false,
  added_by     text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create table if not exists public.user_sanctions (
  id              bigint generated always as identity primary key,
  player_id       text not null,
  player_name     text,
  kind            text not null check (kind in ('suspend', 'ban', 'mute')),   -- suspend: süreli uzaklaştırma, ban: kalıcı
  reason          text not null check (char_length(btrim(reason)) between 3 and 500),
  status          text not null default 'active' check (status in ('active', 'expired', 'revoked')),
  starts_at       timestamptz not null default now(),
  ends_at         timestamptz,
  created_by      text not null,
  created_by_name text,
  created_at      timestamptz not null default now(),
  revoked_by      text,
  revoked_by_name text,
  revoked_at      timestamptz,
  revoke_reason   text,
  report_id       bigint,
  check ((kind = 'ban' and ends_at is null) or (kind in ('suspend', 'mute') and ends_at is not null))
);
create index if not exists user_sanctions_player_idx on public.user_sanctions (player_id, status);
create index if not exists user_sanctions_status_idx on public.user_sanctions (status, ends_at);
-- Aynı kişide aynı türden aynı anda yalnızca bir aktif ceza.
create unique index if not exists user_sanctions_one_active on public.user_sanctions (player_id, kind) where status = 'active';

create table if not exists public.user_review_flags (
  player_id  text primary key,
  reason     text not null,
  flagged_by text not null,
  flagged_by_name text,
  flagged_at timestamptz not null default now()
);

create table if not exists public.admin_notes (
  id          bigint generated always as identity primary key,
  target_type text not null check (target_type in ('report', 'user')),
  target_id   text not null,
  note        text not null check (char_length(btrim(note)) between 1 and 1000),
  created_by  text not null,
  created_by_name text,
  created_at  timestamptz not null default now()
);
create index if not exists admin_notes_target_idx on public.admin_notes (target_type, target_id, id);

create table if not exists public.admin_settings (
  key        text primary key,
  value      jsonb not null,
  updated_by text,
  updated_at timestamptz not null default now()
);

-- Yönetici işlem kaydı: yalnızca eklenir. UPDATE / DELETE / TRUNCATE tetikleyiciyle engellenir (service_role dahil).
create table if not exists public.admin_audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_id    text not null,                -- 'system' = otomatik işlem (ör. süresi dolan ceza)
  actor_name  text,
  actor_role  text,
  action      text not null,
  category    text not null default 'admin' check (category in ('moderation', 'admin', 'auth', 'system')),
  target_type text,
  target_id   text,
  target_name text,
  reason      text,
  before      jsonb,
  after       jsonb,
  ip          text
);
create index if not exists admin_audit_at_idx     on public.admin_audit_log (at desc);
create index if not exists admin_audit_actor_idx  on public.admin_audit_log (actor_id, at desc);
create index if not exists admin_audit_target_idx on public.admin_audit_log (target_id, at desc);

create or replace function public._audit_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'admin_audit_log yalnizca eklenebilir (append-only).' using errcode = '42501';
end $$;
drop trigger if exists audit_no_update   on public.admin_audit_log;
drop trigger if exists audit_no_truncate on public.admin_audit_log;
create trigger audit_no_update   before update or delete on public.admin_audit_log for each row       execute function public._audit_append_only();
create trigger audit_no_truncate before truncate         on public.admin_audit_log for each statement execute function public._audit_append_only();

alter table public.admin_staff       enable row level security;
alter table public.user_sanctions    enable row level security;
alter table public.user_review_flags enable row level security;
alter table public.admin_notes       enable row level security;
alter table public.admin_settings    enable row level security;
alter table public.admin_audit_log   enable row level security;
revoke all on public.admin_staff, public.user_sanctions, public.user_review_flags, public.admin_notes, public.admin_settings, public.admin_audit_log from anon, authenticated;

/* -------------------------------------------------------------------------- */
/* Yardımcılar                                                                */
/* -------------------------------------------------------------------------- */

-- 0: yetkisiz, 1: moderator, 2: admin, 3: owner
create or replace function public._admin_rank(p_player_id text) returns int language sql stable as $$
  select coalesce((select case role when 'moderator' then 1 when 'admin' then 2 when 'owner' then 3 else 0 end
                     from public.admin_staff where player_id = p_player_id and not disabled), 0)
$$;

create or replace function public._admin_name(p_player_id text) returns text language sql stable as $$
  select coalesce((select display_name from public.admin_staff where player_id = p_player_id),
                  (select display_name from public.player_profiles where player_id = p_player_id),
                  p_player_id)
$$;

create or replace function public._player_name(p_player_id text) returns text language sql stable as $$
  select coalesce((select display_name from public.player_profiles where player_id = p_player_id), p_player_id)
$$;

create or replace function public._role_name(p_rank int) returns text language sql immutable as $$
  select case p_rank when 1 then 'moderator' when 2 then 'admin' when 3 then 'owner' else null end
$$;

create or replace function public._audit(p_actor text, p_action text, p_category text, p_ttype text, p_tid text, p_tname text,
                                         p_reason text, p_before jsonb, p_after jsonb, p_ip text) returns void
language plpgsql as $$
declare v_rank int := public._admin_rank(p_actor);
begin
  insert into public.admin_audit_log (actor_id, actor_name, actor_role, action, category, target_type, target_id, target_name, reason, before, after, ip)
  values (p_actor, case when p_actor = 'system' then 'Sistem' else public._admin_name(p_actor) end,
          case when p_actor = 'system' then 'system' else public._role_name(v_rank) end,
          p_action, p_category, p_ttype, p_tid, p_tname, left(p_reason, 500), p_before, p_after, left(p_ip, 64));
end $$;

/* -------------------------------------------------------------------------- */
/* Yönetici ekibi                                                             */
/* -------------------------------------------------------------------------- */

create or replace function public.admin_get_staff(p_player_id text)
returns jsonb language sql stable security definer set search_path = public as $$
  select to_jsonb(s) - 'added_by' from public.admin_staff s where player_id = p_player_id
$$;

-- Owner kaydı yalnızca sunucu ortam değişkeninden (ADMIN_OWNER_IDS/EMAILS) gelir; giriş sırasında eşitlenir.
create or replace function public.admin_sync_owner(p_player_id text, p_name text, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v public.admin_staff;
begin
  select * into v from public.admin_staff where player_id = p_player_id;
  if not found then
    insert into public.admin_staff (player_id, role, display_name, source, added_by) values (p_player_id, 'owner', left(p_name, 40), 'env', 'env');
    perform public._audit(p_player_id, 'owner_bootstrap', 'admin', 'staff', p_player_id, p_name, 'Ortam değişkeninden owner tanımlandı', null, jsonb_build_object('role', 'owner'), p_ip);
  elsif v.role <> 'owner' or v.disabled or v.source <> 'env' then
    update public.admin_staff set role = 'owner', disabled = false, source = 'env', display_name = left(p_name, 40), updated_at = now() where player_id = p_player_id;
    perform public._audit(p_player_id, 'owner_bootstrap', 'admin', 'staff', p_player_id, p_name, 'Ortam değişkeninden owner yetkisi eşitlendi',
                          jsonb_build_object('role', v.role, 'disabled', v.disabled), jsonb_build_object('role', 'owner'), p_ip);
  end if;
  return public.admin_get_staff(p_player_id);
end $$;

create or replace function public.admin_list_staff()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('player_id', player_id, 'name', coalesce(display_name, public._player_name(player_id)),
                                               'role', role, 'source', source, 'disabled', disabled, 'created_at', created_at)
                            order by case role when 'owner' then 0 when 'admin' then 1 else 2 end, created_at), '[]'::jsonb)
    from public.admin_staff
$$;

-- Owner: moderator/admin ekler ya da rolünü değiştirir. Owner rolü bu yolla VERİLEMEZ.
create or replace function public.admin_set_staff(p_actor text, p_target text, p_role text, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_old public.admin_staff; v_name text;
begin
  if public._admin_rank(p_actor) < 3 then return jsonb_build_object('status', 'forbidden'); end if;
  if p_role not in ('moderator', 'admin') then return jsonb_build_object('status', 'invalid_role'); end if;
  if p_actor = p_target then return jsonb_build_object('status', 'self'); end if;
  if not exists (select 1 from public.player_profiles where player_id = p_target and not is_guest) then
    return jsonb_build_object('status', 'not_found');
  end if;
  select * into v_old from public.admin_staff where player_id = p_target;
  if found and v_old.role = 'owner' then return jsonb_build_object('status', 'forbidden_target'); end if;
  v_name := public._player_name(p_target);
  insert into public.admin_staff (player_id, role, display_name, source, added_by)
  values (p_target, p_role, v_name, 'panel', p_actor)
  on conflict (player_id) do update set role = excluded.role, disabled = false, display_name = excluded.display_name, updated_at = now();
  perform public._audit(p_actor, case when v_old.player_id is null then 'staff_add' else 'staff_role_change' end, 'admin', 'staff', p_target, v_name, null,
                        case when v_old.player_id is null then null else jsonb_build_object('role', v_old.role, 'disabled', v_old.disabled) end,
                        jsonb_build_object('role', p_role), p_ip);
  return jsonb_build_object('status', 'ok', 'name', v_name);
end $$;

create or replace function public.admin_remove_staff(p_actor text, p_target text, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_old public.admin_staff;
begin
  if public._admin_rank(p_actor) < 3 then return jsonb_build_object('status', 'forbidden'); end if;
  select * into v_old from public.admin_staff where player_id = p_target;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_old.role = 'owner' then return jsonb_build_object('status', 'forbidden_target'); end if;
  update public.admin_staff set disabled = true, updated_at = now() where player_id = p_target;
  perform public._audit(p_actor, 'staff_remove', 'admin', 'staff', p_target, public._admin_name(p_target), null,
                        jsonb_build_object('role', v_old.role, 'disabled', v_old.disabled), jsonb_build_object('disabled', true), p_ip);
  return jsonb_build_object('status', 'ok');
end $$;

-- Oturum/olay kaydı (giriş, başarısız giriş, çıkış, hassas veri görüntüleme).
create or replace function public.admin_log(p_actor text, p_action text, p_category text, p_ttype text, p_tid text, p_tname text, p_reason text, p_ip text)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform public._audit(p_actor, left(p_action, 60), case when p_category in ('moderation', 'admin', 'auth', 'system') then p_category else 'admin' end,
                        p_ttype, p_tid, p_tname, p_reason, null, null, p_ip);
end $$;

/* -------------------------------------------------------------------------- */
/* Genel bakış ve istatistik                                                  */
/* -------------------------------------------------------------------------- */

create or replace function public.admin_overview()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_day timestamptz := date_trunc('day', now() at time zone 'Europe/Istanbul') at time zone 'Europe/Istanbul';
begin
  return jsonb_build_object(
    'total_users',      (select count(*) from (select player_id from public.player_profiles union select player_id from public.player_balances) u),
    'registered_users', (select count(*) from public.player_profiles where not is_guest),
    'today_signups',    (select count(*) from public.player_profiles where not is_guest and created_at >= v_day),
    'total_hands',      (select coalesce(sum(hands_played), 0) from public.player_stats),
    'pending_reports',  (select count(*) from public.chat_reports where status in ('open', 'reviewing')),
    'open_reports',     (select count(*) from public.chat_reports where status = 'open'),
    'banned',           (select count(distinct player_id) from public.user_sanctions where status = 'active' and kind in ('ban', 'suspend') and (ends_at is null or ends_at > now())),
    'muted',            (select count(distinct player_id) from public.user_sanctions where status = 'active' and kind = 'mute' and ends_at > now()),
    'under_review',     (select count(*) from public.user_review_flags),
    'recent_actions',   (select coalesce(jsonb_agg(to_jsonb(a) order by a.at desc), '[]'::jsonb)
                           from (select at, actor_name, actor_role, action, target_name, reason from public.admin_audit_log
                                  where category in ('moderation', 'admin') order by at desc limit 8) a),
    'recent_events',    (select coalesce(jsonb_agg(to_jsonb(e) order by e.created_at desc), '[]'::jsonb)
                           from (select e.created_at, e.channel, e.rule, public._player_name(e.player_id) as player_name
                                   from public.chat_moderation_events e order by e.created_at desc limit 8) e));
end $$;

create or replace function public.admin_mod_stats()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'reports_by_status', (select coalesce(jsonb_object_agg(status, n), '{}'::jsonb) from (select status, count(*) n from public.chat_reports group by status) s),
    'reports_by_reason', (select coalesce(jsonb_object_agg(reason, n), '{}'::jsonb) from (select reason, count(*) n from public.chat_reports where created_at > now() - interval '30 days' group by reason) s),
    'reports_per_day',   (select coalesce(jsonb_agg(jsonb_build_object('day', d::date, 'n', coalesce(c.n, 0)) order by d), '[]'::jsonb)
                            from generate_series(current_date - 13, current_date, interval '1 day') d
                            left join (select created_at::date dd, count(*) n from public.chat_reports where created_at > now() - interval '15 days' group by 1) c on c.dd = d::date),
    'sanctions_by_kind', (select coalesce(jsonb_object_agg(kind, n), '{}'::jsonb) from (select kind, count(*) n from public.user_sanctions where created_at > now() - interval '30 days' group by kind) s),
    'auto_blocked_by_rule', (select coalesce(jsonb_object_agg(rule, n), '{}'::jsonb) from (select rule, count(*) n from public.chat_moderation_events where created_at > now() - interval '30 days' group by rule) s),
    'avg_resolution_hours', (select round((extract(epoch from avg(reviewed_at - created_at)) / 3600)::numeric, 1)
                               from public.chat_reports where status in ('actioned', 'dismissed') and reviewed_at is not null and created_at > now() - interval '30 days'))
$$;

/* -------------------------------------------------------------------------- */
/* Şikâyetler                                                                 */
/* -------------------------------------------------------------------------- */

-- p_status: open | reviewing | closed (actioned+dismissed) | actioned | dismissed | all(null)
create or replace function public.admin_list_reports(p_status text, p_reason text, p_channel text, p_from timestamptz, p_to timestamptz,
                                                     p_q text, p_limit int, p_offset int)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_q text := nullif(btrim(coalesce(p_q, '')), ''); v_like text; v_total bigint; v_rows jsonb;
begin
  v_like := case when v_q is null then null else '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%' end;
  with f as (
    select r.* from public.chat_reports r
     where (p_status is null or p_status = 'all' or r.status = p_status or (p_status = 'closed' and r.status in ('actioned', 'dismissed')))
       and (p_reason is null or r.reason = p_reason)
       and (p_channel is null or r.channel = p_channel)
       and (p_from is null or r.created_at >= p_from)
       and (p_to is null or r.created_at < p_to)
       and (v_like is null or r.reported_name ilike v_like escape '\' or r.message_text ilike v_like escape '\'
            or r.reported_id = v_q or r.reporter_id = v_q or public._player_name(r.reporter_id) ilike v_like escape '\')
  )
  select (select count(*) from f),
         coalesce(jsonb_agg(jsonb_build_object(
           'id', x.id, 'status', x.status, 'reason', x.reason, 'channel', x.channel, 'table_id', x.table_id, 'created_at', x.created_at,
           'reporter', jsonb_build_object('id', x.reporter_id, 'name', public._player_name(x.reporter_id)),
           'reported', jsonb_build_object('id', x.reported_id, 'name', coalesce(x.reported_name, public._player_name(x.reported_id))),
           'message', left(x.message_text, 140),
           'same_message_reports', (select count(*) from public.chat_reports y where y.channel = x.channel and y.message_id = x.message_id),
           'reviewed_by', case when x.reviewed_by is null then null else public._admin_name(x.reviewed_by) end,
           'reviewed_at', x.reviewed_at) order by x.created_at desc), '[]'::jsonb)
    into v_total, v_rows
    from (select * from f order by created_at desc limit greatest(1, least(coalesce(p_limit, 25), 100)) offset greatest(0, coalesce(p_offset, 0))) x;
  return jsonb_build_object('total', v_total, 'rows', v_rows);
end $$;

-- Şikâyet ayrıntısı. DM şikâyetinde, yalnızca bu şikâyetin mesajı çevresindeki konuşma (önce/sonra) gösterilir
-- ve bu görüntüleme denetim kaydına yazılır. Mesajlara toplu erişim yoktur.
create or replace function public.admin_get_report(p_actor text, p_id bigint, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r public.chat_reports; v_ctx jsonb := '[]'::jsonb; v_mid bigint; v_pair_a text; v_pair_b text;
begin
  if public._admin_rank(p_actor) < 1 then return jsonb_build_object('status', 'forbidden'); end if;
  select * into r from public.chat_reports where id = p_id;
  if not found then return jsonb_build_object('status', 'not_found'); end if;

  if r.channel = 'dm' and r.message_id ~ '^[0-9]{1,18}$' then
    v_mid := r.message_id::bigint;
    v_pair_a := r.reporter_id; v_pair_b := r.reported_id;
    select coalesce(jsonb_agg(jsonb_build_object('id', id, 'from', case when sender = r.reported_id then 'reported' else 'reporter' end,
                                                 'text', body, 'at', created_at, 'target', id = v_mid,
                                                 'hidden', exists (select 1 from public.hidden_messages h where h.channel = 'dm' and h.message_id = m.id::text)) order by id), '[]'::jsonb)
      into v_ctx
      from (
        (select * from public.friend_messages where ((sender = v_pair_a and recipient = v_pair_b) or (sender = v_pair_b and recipient = v_pair_a)) and id < v_mid order by id desc limit 5)
        union all
        (select * from public.friend_messages where id = v_mid and ((sender = v_pair_a and recipient = v_pair_b) or (sender = v_pair_b and recipient = v_pair_a)))
        union all
        (select * from public.friend_messages where ((sender = v_pair_a and recipient = v_pair_b) or (sender = v_pair_b and recipient = v_pair_a)) and id > v_mid order by id asc limit 5)
      ) m;
    perform public._audit(p_actor, 'view_dm_context', 'moderation', 'report', p_id::text, public._player_name(r.reported_id), 'Şikâyet kapsamında özel mesaj bağlamı görüntülendi', null, null, p_ip);
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'report', jsonb_build_object(
      'id', r.id, 'status', r.status, 'reason', r.reason, 'note', r.note, 'channel', r.channel, 'table_id', r.table_id, 'message_id', r.message_id,
      'message_text', r.message_text, 'message_sent_at', r.message_sent_at, 'created_at', r.created_at, 'context_before', r.context,
      'reviewed_by', case when r.reviewed_by is null then null else public._admin_name(r.reviewed_by) end, 'reviewed_at', r.reviewed_at, 'resolution_note', r.resolution_note,
      'reporter', jsonb_build_object('id', r.reporter_id, 'name', public._player_name(r.reporter_id)),
      'reported', jsonb_build_object('id', r.reported_id, 'name', coalesce(r.reported_name, public._player_name(r.reported_id)))),
    'dm_context', v_ctx,
    'same_message_reports', (select coalesce(jsonb_agg(jsonb_build_object('id', y.id, 'reason', y.reason, 'note', y.note, 'reporter', public._player_name(y.reporter_id), 'created_at', y.created_at) order by y.created_at), '[]'::jsonb)
                               from public.chat_reports y where y.channel = r.channel and y.message_id = r.message_id and y.id <> r.id),
    'history_about_reported', (select coalesce(jsonb_agg(jsonb_build_object('id', y.id, 'status', y.status, 'reason', y.reason, 'channel', y.channel, 'message', left(y.message_text, 100), 'created_at', y.created_at) order by y.created_at desc), '[]'::jsonb)
                                 from (select * from public.chat_reports where reported_id = r.reported_id and id <> r.id order by created_at desc limit 20) y),
    'active_sanctions', (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'kind', s.kind, 'ends_at', s.ends_at, 'reason', s.reason)), '[]'::jsonb)
                           from public.user_sanctions s where s.player_id = r.reported_id and s.status = 'active' and (s.ends_at is null or s.ends_at > now())),
    'notes', (select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'note', n.note, 'by', coalesce(n.created_by_name, n.created_by), 'at', n.created_at) order by n.id), '[]'::jsonb)
                from public.admin_notes n where n.target_type = 'report' and n.target_id = p_id::text));
end $$;

-- p_action: review | resolve | dismiss | reopen
create or replace function public.admin_report_action(p_actor text, p_id bigint, p_action text, p_note text, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare r public.chat_reports; v_rank int := public._admin_rank(p_actor); v_new text; v_note text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if v_rank < 1 then return jsonb_build_object('status', 'forbidden'); end if;
  select * into r from public.chat_reports where id = p_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if p_action = 'review' then
    if r.status <> 'open' then return jsonb_build_object('status', 'bad_state', 'current', r.status); end if;
    v_new := 'reviewing';
  elsif p_action in ('resolve', 'dismiss') then
    if r.status not in ('open', 'reviewing') then return jsonb_build_object('status', 'bad_state', 'current', r.status); end if;
    if v_note is null or char_length(v_note) < 3 then return jsonb_build_object('status', 'note_required'); end if;
    -- İncelemeyi başkası aldıysa moderator devralamaz.
    if r.status = 'reviewing' and r.reviewed_by is not null and r.reviewed_by <> p_actor and v_rank < 2 then return jsonb_build_object('status', 'taken_by_other'); end if;
    v_new := case p_action when 'resolve' then 'actioned' else 'dismissed' end;
  elsif p_action = 'reopen' then
    if v_rank < 2 then return jsonb_build_object('status', 'forbidden'); end if;
    if r.status not in ('actioned', 'dismissed') then return jsonb_build_object('status', 'bad_state', 'current', r.status); end if;
    if v_note is null or char_length(v_note) < 3 then return jsonb_build_object('status', 'note_required'); end if;
    v_new := 'reviewing';
  else
    return jsonb_build_object('status', 'bad_action');
  end if;

  update public.chat_reports
     set status = v_new, reviewed_by = p_actor, reviewed_at = now(),
         resolution_note = case when p_action in ('resolve', 'dismiss') then left(v_note, 500) else resolution_note end,
         retain_until = case when v_new in ('actioned', 'dismissed') then greatest(retain_until, now() + interval '180 days') else retain_until end
   where id = p_id;
  perform public._audit(p_actor, 'report_' || p_action, 'moderation', 'report', p_id::text, coalesce(r.reported_name, public._player_name(r.reported_id)), v_note,
                        jsonb_build_object('status', r.status), jsonb_build_object('status', v_new), p_ip);
  return jsonb_build_object('status', 'ok', 'new_status', v_new);
end $$;

create or replace function public.admin_add_note(p_actor text, p_type text, p_target text, p_note text, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_note text := btrim(coalesce(p_note, '')); v_id bigint;
begin
  if public._admin_rank(p_actor) < 1 then return jsonb_build_object('status', 'forbidden'); end if;
  if p_type not in ('report', 'user') then return jsonb_build_object('status', 'bad_type'); end if;
  if char_length(v_note) < 1 or char_length(v_note) > 1000 then return jsonb_build_object('status', 'note_required'); end if;
  if p_type = 'report' and not exists (select 1 from public.chat_reports where id::text = p_target) then return jsonb_build_object('status', 'not_found'); end if;
  if p_type = 'user' and not exists (select 1 from public.player_profiles where player_id = p_target) then return jsonb_build_object('status', 'not_found'); end if;
  insert into public.admin_notes (target_type, target_id, note, created_by, created_by_name)
  values (p_type, p_target, v_note, p_actor, public._admin_name(p_actor)) returning id into v_id;
  perform public._audit(p_actor, 'note_add', 'moderation', p_type, p_target, case when p_type = 'user' then public._player_name(p_target) else null end, left(v_note, 200), null, null, p_ip);
  return jsonb_build_object('status', 'ok', 'id', v_id);
end $$;

/* -------------------------------------------------------------------------- */
/* Kullanıcılar                                                               */
/* -------------------------------------------------------------------------- */

create or replace function public.admin_search_users(p_q text, p_limit int, p_offset int)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_q text := nullif(btrim(coalesce(p_q, '')), ''); v_like text; v_code text; v_total bigint; v_rows jsonb;
begin
  v_like := case when v_q is null then null else '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%' end;
  v_code := upper(regexp_replace(coalesce(v_q, ''), '[^A-Za-z0-9]', '', 'g'));
  with f as (
    select p.* from public.player_profiles p
     where v_q is null or p.player_id = v_q or p.display_name ilike v_like escape '\' or (length(v_code) = 8 and p.friend_code = v_code)
  )
  select (select count(*) from f),
         coalesce(jsonb_agg(jsonb_build_object(
            'player_id', x.player_id, 'name', x.display_name, 'is_guest', x.is_guest, 'created_at', x.created_at,
            'balance', (select b.balance::bigint from public.player_balances b where b.player_id = x.player_id),
            'sanctions', (select coalesce(jsonb_agg(distinct s.kind), '[]'::jsonb) from public.user_sanctions s where s.player_id = x.player_id and s.status = 'active' and (s.ends_at is null or s.ends_at > now())),
            'under_review', exists (select 1 from public.user_review_flags g where g.player_id = x.player_id),
            'staff_role', (select role from public.admin_staff st where st.player_id = x.player_id and not st.disabled)) order by x.created_at desc), '[]'::jsonb)
    into v_total, v_rows
    from (select * from f order by created_at desc limit greatest(1, least(coalesce(p_limit, 25), 100)) offset greatest(0, coalesce(p_offset, 0))) x;
  return jsonb_build_object('total', v_total, 'rows', v_rows);
end $$;

create or replace function public.admin_get_user(p_actor text, p_id text, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare p public.player_profiles; s public.player_stats; v_bal numeric;
begin
  if public._admin_rank(p_actor) < 1 then return jsonb_build_object('status', 'forbidden'); end if;
  select * into p from public.player_profiles where player_id = p_id;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  select * into s from public.player_stats where player_id = p_id;
  select balance into v_bal from public.player_balances where player_id = p_id;
  return jsonb_build_object(
    'status', 'ok',
    'user', jsonb_build_object('player_id', p.player_id, 'name', p.display_name, 'is_guest', p.is_guest, 'friend_code', p.friend_code, 'created_at', p.created_at,
                               'balance', v_bal::bigint, 'hands_played', coalesce(s.hands_played, 0), 'hands_won', coalesce(s.hands_won, 0), 'best_win', coalesce(s.best_win, 0),
                               'staff_role', (select role from public.admin_staff st where st.player_id = p_id and not st.disabled)),
    'review_flag', (select to_jsonb(g) - 'flagged_by' from public.user_review_flags g where g.player_id = p_id),
    'sanctions', (select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'kind', x.kind, 'status', case when x.status = 'active' and x.ends_at is not null and x.ends_at <= now() then 'expired' else x.status end,
                                                              'reason', x.reason, 'starts_at', x.starts_at, 'ends_at', x.ends_at, 'by', coalesce(x.created_by_name, x.created_by),
                                                              'revoked_by', x.revoked_by_name, 'revoked_at', x.revoked_at, 'revoke_reason', x.revoke_reason, 'report_id', x.report_id) order by x.id desc), '[]'::jsonb)
                    from (select * from public.user_sanctions where player_id = p_id order by id desc limit 50) x),
    'reports_about', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'status', r.status, 'reason', r.reason, 'channel', r.channel, 'message', left(r.message_text, 100), 'created_at', r.created_at,
                                                                  'reporter', public._player_name(r.reporter_id)) order by r.created_at desc), '[]'::jsonb)
                        from (select * from public.chat_reports where reported_id = p_id order by created_at desc limit 30) r),
    'reports_by_count', (select count(*) from public.chat_reports where reporter_id = p_id),
    'events', (select coalesce(jsonb_agg(jsonb_build_object('at', e.created_at, 'channel', e.channel, 'rule', e.rule, 'excerpt', e.excerpt) order by e.created_at desc), '[]'::jsonb)
                 from (select * from public.chat_moderation_events where player_id = p_id order by created_at desc limit 20) e),
    'notes', (select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'note', n.note, 'by', coalesce(n.created_by_name, n.created_by), 'at', n.created_at) order by n.id), '[]'::jsonb)
                from public.admin_notes n where n.target_type = 'user' and n.target_id = p_id));
end $$;

/* -------------------------------------------------------------------------- */
/* Cezalar                                                                    */
/* -------------------------------------------------------------------------- */

-- Süresi dolan cezaları 'expired' yapar ve kayda geçirir. Dönen liste: sunucu önbelleğini tazelemek için.
create or replace function public.admin_expire_sanctions()
returns jsonb language plpgsql security definer set search_path = public as $$
declare r record; v_out jsonb := '[]'::jsonb;
begin
  for r in select * from public.user_sanctions where status = 'active' and ends_at is not null and ends_at <= now() order by id for update skip locked loop
    update public.user_sanctions set status = 'expired' where id = r.id;
    perform public._audit('system', 'sanction_expire', 'system', 'user', r.player_id, r.player_name, r.kind || ' süresi doldu',
                          jsonb_build_object('status', 'active'), jsonb_build_object('status', 'expired'), null);
    v_out := v_out || jsonb_build_object('player_id', r.player_id, 'kind', r.kind);
  end loop;
  return v_out;
end $$;

-- Sunucunun giriş ve sohbet denetimi için: yalnızca geçerli (süresi dolmamış) aktif cezalar.
create or replace function public.admin_active_sanctions(p_player_id text)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(kind, jsonb_build_object('id', id, 'until', ends_at, 'reason', reason)), '{}'::jsonb)
    from public.user_sanctions
   where player_id = p_player_id and status = 'active' and (ends_at is null or ends_at > now())
$$;

-- p_kind: mute | suspend | ban ; p_minutes: mute/suspend için zorunlu, ban için yok sayılır.
create or replace function public.admin_apply_sanction(p_actor text, p_target text, p_kind text, p_reason text, p_minutes int, p_report_id bigint, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_rank int := public._admin_rank(p_actor); v_trank int := public._admin_rank(p_target);
  v_reason text := btrim(coalesce(p_reason, '')); v_name text; v_ends timestamptz; v_id bigint; v_old record;
begin
  if v_rank < 1 then return jsonb_build_object('status', 'forbidden'); end if;
  if p_kind not in ('mute', 'suspend', 'ban') then return jsonb_build_object('status', 'bad_kind'); end if;
  if p_kind in ('suspend', 'ban') and v_rank < 2 then return jsonb_build_object('status', 'forbidden'); end if;
  if p_actor = p_target then return jsonb_build_object('status', 'self'); end if;
  if v_trank >= v_rank then return jsonb_build_object('status', 'forbidden_target'); end if;   -- eşit/üst yetkiliye ceza verilemez
  if char_length(v_reason) < 3 then return jsonb_build_object('status', 'reason_required'); end if;
  if not exists (select 1 from public.player_profiles where player_id = p_target) then return jsonb_build_object('status', 'not_found'); end if;
  if p_kind <> 'ban' then
    if p_minutes is null or p_minutes < 1 then return jsonb_build_object('status', 'duration_required'); end if;
    if p_minutes > 525600 then return jsonb_build_object('status', 'duration_limit'); end if;     -- en çok 1 yıl
    if v_rank < 2 and p_minutes > 10080 then return jsonb_build_object('status', 'duration_limit'); end if;  -- moderator: en çok 7 gün
    v_ends := now() + make_interval(mins => p_minutes);
  end if;
  v_name := public._player_name(p_target);

  perform public.admin_expire_sanctions();
  if exists (select 1 from public.user_sanctions where player_id = p_target and kind = p_kind and status = 'active') then
    return jsonb_build_object('status', 'already_active');
  end if;
  -- Kalıcı ban, aktif uzaklaştırmanın yerine geçer.
  if p_kind = 'ban' then
    for v_old in select * from public.user_sanctions where player_id = p_target and kind = 'suspend' and status = 'active' loop
      update public.user_sanctions set status = 'revoked', revoked_by = p_actor, revoked_by_name = public._admin_name(p_actor), revoked_at = now(), revoke_reason = 'Kalıcı banla değiştirildi' where id = v_old.id;
    end loop;
  end if;

  insert into public.user_sanctions (player_id, player_name, kind, reason, ends_at, created_by, created_by_name, report_id)
  values (p_target, v_name, p_kind, left(v_reason, 500), v_ends, p_actor, public._admin_name(p_actor), p_report_id) returning id into v_id;
  perform public._audit(p_actor, 'sanction_' || p_kind, 'moderation', 'user', p_target, v_name, v_reason,
                        jsonb_build_object('active', public.admin_active_sanctions(p_target) - p_kind),
                        jsonb_build_object('kind', p_kind, 'ends_at', v_ends, 'sanction_id', v_id, 'report_id', p_report_id), p_ip);
  return jsonb_build_object('status', 'ok', 'id', v_id, 'kind', p_kind, 'ends_at', v_ends, 'name', v_name);
end $$;

create or replace function public.admin_revoke_sanction(p_actor text, p_sanction_id bigint, p_reason text, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_rank int := public._admin_rank(p_actor); s public.user_sanctions; v_reason text := btrim(coalesce(p_reason, ''));
begin
  if v_rank < 1 then return jsonb_build_object('status', 'forbidden'); end if;
  select * into s from public.user_sanctions where id = p_sanction_id for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if s.kind in ('ban', 'suspend') and v_rank < 2 then return jsonb_build_object('status', 'forbidden'); end if;
  if public._admin_rank(s.player_id) >= v_rank then return jsonb_build_object('status', 'forbidden_target'); end if;
  if char_length(v_reason) < 3 then return jsonb_build_object('status', 'reason_required'); end if;
  if s.status <> 'active' or (s.ends_at is not null and s.ends_at <= now()) then return jsonb_build_object('status', 'not_active'); end if;
  update public.user_sanctions set status = 'revoked', revoked_by = p_actor, revoked_by_name = public._admin_name(p_actor), revoked_at = now(), revoke_reason = left(v_reason, 500) where id = p_sanction_id;
  perform public._audit(p_actor, 'sanction_revoke_' || s.kind, 'moderation', 'user', s.player_id, s.player_name, v_reason,
                        jsonb_build_object('kind', s.kind, 'ends_at', s.ends_at, 'sanction_id', s.id), jsonb_build_object('status', 'revoked'), p_ip);
  return jsonb_build_object('status', 'ok', 'player_id', s.player_id, 'kind', s.kind);
end $$;

create or replace function public.admin_set_review_flag(p_actor text, p_target text, p_on boolean, p_reason text, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_rank int := public._admin_rank(p_actor); v_reason text := btrim(coalesce(p_reason, '')); v_name text;
begin
  if v_rank < 1 then return jsonb_build_object('status', 'forbidden'); end if;
  if public._admin_rank(p_target) >= v_rank then return jsonb_build_object('status', 'forbidden_target'); end if;
  if not exists (select 1 from public.player_profiles where player_id = p_target) then return jsonb_build_object('status', 'not_found'); end if;
  if char_length(v_reason) < 3 then return jsonb_build_object('status', 'reason_required'); end if;
  v_name := public._player_name(p_target);
  if p_on then
    insert into public.user_review_flags (player_id, reason, flagged_by, flagged_by_name) values (p_target, left(v_reason, 500), p_actor, public._admin_name(p_actor))
    on conflict (player_id) do nothing;
    if not found then return jsonb_build_object('status', 'already'); end if;
    perform public._audit(p_actor, 'review_flag_on', 'moderation', 'user', p_target, v_name, v_reason, jsonb_build_object('under_review', false), jsonb_build_object('under_review', true), p_ip);
  else
    delete from public.user_review_flags where player_id = p_target;
    if not found then return jsonb_build_object('status', 'not_flagged'); end if;
    perform public._audit(p_actor, 'review_flag_off', 'moderation', 'user', p_target, v_name, v_reason, jsonb_build_object('under_review', true), jsonb_build_object('under_review', false), p_ip);
  end if;
  return jsonb_build_object('status', 'ok');
end $$;

-- p_state: active | history | all
create or replace function public.admin_list_sanctions(p_state text, p_kind text, p_q text, p_limit int, p_offset int)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_q text := nullif(btrim(coalesce(p_q, '')), ''); v_like text; v_total bigint; v_rows jsonb;
begin
  perform public.admin_expire_sanctions();   -- süresi dolanlar listeden önce güncellenir
  v_like := case when v_q is null then null else '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%' end;
  with f as (
    select s.* from public.user_sanctions s
     where (p_state is null or p_state = 'all' or (p_state = 'active' and s.status = 'active') or (p_state = 'history' and s.status <> 'active'))
       and (p_kind is null or s.kind = p_kind)
       and (v_like is null or s.player_name ilike v_like escape '\' or s.player_id = v_q or s.reason ilike v_like escape '\')
  )
  select (select count(*) from f),
         coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'player_id', x.player_id, 'name', x.player_name, 'kind', x.kind, 'status', x.status, 'reason', x.reason,
            'starts_at', x.starts_at, 'ends_at', x.ends_at, 'by', coalesce(x.created_by_name, x.created_by), 'revoked_by', x.revoked_by_name, 'revoked_at', x.revoked_at,
            'revoke_reason', x.revoke_reason, 'report_id', x.report_id) order by x.id desc), '[]'::jsonb)
    into v_total, v_rows
    from (select * from f order by id desc limit greatest(1, least(coalesce(p_limit, 25), 100)) offset greatest(0, coalesce(p_offset, 0))) x;
  return jsonb_build_object('total', v_total, 'rows', v_rows);
end $$;

/* -------------------------------------------------------------------------- */
/* Kayıtlar                                                                   */
/* -------------------------------------------------------------------------- */

-- p_scope: moderation (yalnızca moderasyon olayları) | all (tüm yönetici işlemleri; admin+ içindir)
create or replace function public.admin_list_audit(p_scope text, p_actor_q text, p_action text, p_target_q text, p_from timestamptz, p_to timestamptz, p_limit int, p_offset int)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_a text := nullif(btrim(coalesce(p_actor_q, '')), ''); v_t text := nullif(btrim(coalesce(p_target_q, '')), ''); v_al text; v_tl text; v_total bigint; v_rows jsonb;
begin
  v_al := case when v_a is null then null else '%' || replace(replace(replace(v_a, '\', '\\'), '%', '\%'), '_', '\_') || '%' end;
  v_tl := case when v_t is null then null else '%' || replace(replace(replace(v_t, '\', '\\'), '%', '\%'), '_', '\_') || '%' end;
  with f as (
    select a.* from public.admin_audit_log a
     where (p_scope = 'all' or a.category in ('moderation', 'system'))
       and (v_al is null or a.actor_name ilike v_al escape '\' or a.actor_id = v_a)
       and (p_action is null or a.action = p_action)
       and (v_tl is null or a.target_name ilike v_tl escape '\' or a.target_id = v_t)
       and (p_from is null or a.at >= p_from) and (p_to is null or a.at < p_to)
  )
  select (select count(*) from f),
         coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'at', x.at, 'actor', x.actor_name, 'actor_role', x.actor_role, 'action', x.action, 'category', x.category,
            'target_type', x.target_type, 'target_id', x.target_id, 'target', x.target_name, 'reason', x.reason, 'before', x.before, 'after', x.after, 'ip', x.ip) order by x.id desc), '[]'::jsonb)
    into v_total, v_rows
    from (select * from f order by id desc limit greatest(1, least(coalesce(p_limit, 25), 100)) offset greatest(0, coalesce(p_offset, 0))) x;
  return jsonb_build_object('total', v_total, 'rows', v_rows);
end $$;

create or replace function public.admin_list_events(p_rule text, p_q text, p_limit int, p_offset int)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_q text := nullif(btrim(coalesce(p_q, '')), ''); v_l text; v_total bigint; v_rows jsonb;
begin
  v_l := case when v_q is null then null else '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%' end;
  with f as (select e.* from public.chat_moderation_events e where (p_rule is null or e.rule = p_rule) and (v_l is null or e.player_id = v_q or public._player_name(e.player_id) ilike v_l escape '\'))
  select (select count(*) from f),
         coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'at', x.created_at, 'player_id', x.player_id, 'player', public._player_name(x.player_id), 'channel', x.channel, 'rule', x.rule, 'excerpt', x.excerpt) order by x.id desc), '[]'::jsonb)
    into v_total, v_rows
    from (select * from f order by id desc limit greatest(1, least(coalesce(p_limit, 25), 100)) offset greatest(0, coalesce(p_offset, 0))) x;
  return jsonb_build_object('total', v_total, 'rows', v_rows);
end $$;

/* -------------------------------------------------------------------------- */
/* Ayarlar: bakım modu ve duyuru                                              */
/* -------------------------------------------------------------------------- */

create or replace function public.admin_get_settings()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) from public.admin_settings
$$;

-- maintenance: {"on":bool,"message":text}   announcement: {"id":text,"text":text,"level":"info|warn","active":bool,"ends_at":ts|null}
create or replace function public.admin_set_setting(p_actor text, p_key text, p_value jsonb, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_rank int := public._admin_rank(p_actor); v_old jsonb;
begin
  if p_key not in ('maintenance', 'announcement') then return jsonb_build_object('status', 'bad_key'); end if;
  if v_rank < (case p_key when 'maintenance' then 3 else 2 end) then return jsonb_build_object('status', 'forbidden'); end if;
  select value into v_old from public.admin_settings where key = p_key;
  insert into public.admin_settings (key, value, updated_by) values (p_key, p_value, p_actor)
  on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now();
  perform public._audit(p_actor, case p_key when 'maintenance' then 'maintenance_set' else 'announcement_set' end, 'admin', 'setting', p_key, null,
                        left(coalesce(p_value->>'message', p_value->>'text'), 300), v_old, p_value, p_ip);
  return jsonb_build_object('status', 'ok');
end $$;

/* -------------------------------------------------------------------------- */
/* Bakiye: yalnızca owner, gerekçeli, denetim kaydıyla                        */
/* -------------------------------------------------------------------------- */

-- Hesaba bakiye ekler (p_amount > 0) ya da düzeltme için düşer (p_amount < 0; bakiye 0'ın altına inmez).
-- Tek işlemde en çok 1.000.000. Satır kilitlenir; eşzamanlı oyun ödemeleriyle çakışmaz.
create or replace function public.admin_adjust_balance(p_actor text, p_target text, p_amount bigint, p_reason text, p_ip text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_reason text := btrim(coalesce(p_reason, '')); v_old numeric; v_new numeric;
begin
  if public._admin_rank(p_actor) < 3 then return jsonb_build_object('status', 'forbidden'); end if;
  if p_amount is null or p_amount = 0 or abs(p_amount) > 1000000 then return jsonb_build_object('status', 'amount_invalid'); end if;
  if char_length(v_reason) < 3 then return jsonb_build_object('status', 'reason_required'); end if;
  if not exists (select 1 from public.player_profiles where player_id = p_target) then return jsonb_build_object('status', 'not_found'); end if;
  perform public.ensure_player_balance(p_target);
  select balance into v_old from public.player_balances where player_id = p_target for update;
  v_new := greatest(0, v_old + p_amount);
  update public.player_balances set balance = v_new, updated_at = now() where player_id = p_target;
  perform public._audit(p_actor, case when p_amount > 0 then 'balance_add' else 'balance_remove' end, 'moderation', 'user', p_target, public._player_name(p_target), v_reason,
                        jsonb_build_object('balance', v_old), jsonb_build_object('balance', v_new, 'amount', p_amount), p_ip);
  return jsonb_build_object('status', 'ok', 'old', v_old::bigint, 'new', v_new::bigint);
end $$;

/* -------------------------------------------------------------------------- */
/* Yetkiler                                                                   */
/* -------------------------------------------------------------------------- */

do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and (p.proname like 'admin\_%' or p.proname in ('_admin_rank', '_admin_name', '_player_name', '_role_name', '_audit', '_audit_append_only')) loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    if f.sig::text not like '%\_audit\_append\_only%' then
      execute format('grant execute on function %s to service_role', f.sig);
    end if;
  end loop;
end $$;
