-- Blackjack: sohbet güvenliği ve moderasyon altyapısı.
-- Kapsam: kullanıcı engelleme, mesaj şikâyeti, çevrimiçi durumu gizliliği, DM mesajı silme (gizleme),
--         ilk özel mesaj uyarısı ve engellenen mesaj denemelerinin kaydı.
-- Supabase > SQL Editor'de BİR KEZ çalıştırın (tekrar çalıştırmak güvenlidir).
--
-- supabase-schema.sql ile aynı kural: tüm tablolara ve fonksiyonlara YALNIZCA sunucu (service_role) erişir;
-- tarayıcıdaki anon/authenticated anahtarlar hiçbirini okuyamaz ya da değiştiremez.
-- Kimlik sütunları (player_id) mevcut tablolarla uyumlu olsun diye `text` tutulur (Supabase kullanıcı kimliği).
--
-- Bu dosya DM tablolarınıza (arkadaşlık/özel mesaj) DOKUNMAZ. Mesaj silme, DM satırını silmek yerine
-- `hidden_messages` tablosuna "gizli" işareti koyar; böylece şikâyet/inceleme için özgün kayıt korunur.
-- Sunucu yeniden başlatılmadan önce bu dosyanın çalıştırılması gerekir; çalıştırılmadıysa sunucu mevcut
-- sohbeti bozmadan çalışır, yalnızca yeni özellikler (engelleme, şikâyet, gizlilik) "kullanılamıyor" der.

/* -------------------------------------------------------------------------- */
/* Tablolar                                                                   */
/* -------------------------------------------------------------------------- */

-- Engellemeler: blocker_id, blocked_id'yi engelledi.
create table if not exists public.user_blocks (
  blocker_id   text not null,
  blocked_id   text not null,
  blocked_name text,                              -- engelleme anındaki görünen ad (yalnızca engel listesinde göstermek için)
  created_at   timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
create index if not exists user_blocks_blocked_idx on public.user_blocks (blocked_id);

-- Gizlilik ayarları. Satır yoksa varsayılan: çevrimiçi durumu görünür.
create table if not exists public.player_privacy (
  player_id     text primary key,
  hide_presence boolean not null default false,
  updated_at    timestamptz not null default now()
);

-- Mesaj şikâyetleri. İleride yönetim paneli bu tabloyu (ve chat_report_summary görünümünü) okuyabilir.
-- message_text/context şikâyet anındaki KOPYADIR: mesaj sonradan silinse bile inceleme için korunur.
create table if not exists public.chat_reports (
  id              bigint generated always as identity primary key,
  reporter_id     text not null,
  reported_id     text not null,
  reported_name   text,
  channel         text not null check (channel in ('table', 'dm')),
  table_id        text,                           -- yalnızca masa sohbetinde
  message_id      text not null,
  message_text    text not null,
  message_sent_at timestamptz,
  context         jsonb not null default '[]'::jsonb,  -- şikâyet edilen mesajdan önceki en çok 3 mesaj
  reason          text not null check (reason in ('harassment', 'threat', 'fraud', 'illegal', 'spam', 'other')),
  note            text,
  status          text not null default 'open' check (status in ('open', 'reviewing', 'actioned', 'dismissed')),
  reviewed_by     text,
  reviewed_at     timestamptz,
  resolution_note text,
  created_at      timestamptz not null default now(),
  retain_until    timestamptz not null default (now() + interval '180 days'),
  -- Aynı kişi aynı mesajı yalnızca bir kez şikâyet edebilir.
  unique (reporter_id, channel, message_id)
);
create index if not exists chat_reports_status_idx   on public.chat_reports (status, created_at desc);
create index if not exists chat_reports_reported_idx on public.chat_reports (reported_id);
create index if not exists chat_reports_reporter_idx on public.chat_reports (reporter_id, created_at desc);

-- Özel mesajlarda "kullanıcı kendi mesajını sildi" işareti (DM satırı veritabanında kalır, kimseye gösterilmez).
create table if not exists public.hidden_messages (
  channel    text not null check (channel in ('dm')),
  message_id text not null,
  hidden_by  text not null,
  hidden_at  timestamptz not null default now(),
  primary key (channel, message_id)
);

-- İlk özel mesaj uyarısı: (kullanıcı, karşı taraf) çifti için bir kez gösterilir.
create table if not exists public.dm_notice_seen (
  player_id text not null,
  peer_id   text not null,
  seen_at   timestamptz not null default now(),
  primary key (player_id, peer_id)
);

-- Sunucunun reddettiği (hiç iletilmeyen) mesaj denemeleri: tekrarlayan kural ihlallerini görmek için.
-- Özel mesaj denemelerinin METNİ kaydedilmez; yalnızca kural adı tutulur.
create table if not exists public.chat_moderation_events (
  id           bigint generated always as identity primary key,
  player_id    text not null,
  channel      text not null check (channel in ('table', 'dm')),
  rule         text not null,
  excerpt      text,                              -- yalnızca masa (herkese açık) sohbeti için, en çok 120 karakter
  created_at   timestamptz not null default now(),
  retain_until timestamptz not null default (now() + interval '90 days')
);
create index if not exists chat_moderation_events_player_idx on public.chat_moderation_events (player_id, created_at desc);

alter table public.user_blocks             enable row level security;
alter table public.player_privacy          enable row level security;
alter table public.chat_reports            enable row level security;
alter table public.hidden_messages         enable row level security;
alter table public.dm_notice_seen          enable row level security;
alter table public.chat_moderation_events  enable row level security;
revoke all on public.user_blocks             from anon, authenticated;
revoke all on public.player_privacy          from anon, authenticated;
revoke all on public.chat_reports            from anon, authenticated;
revoke all on public.hidden_messages         from anon, authenticated;
revoke all on public.dm_notice_seen          from anon, authenticated;
revoke all on public.chat_moderation_events  from anon, authenticated;

-- Yönetim paneli için özet: mesaj başına kaç kişi, hangi nedenlerle şikâyet etti.
create or replace view public.chat_report_summary as
select channel,
       message_id,
       max(table_id)       as table_id,
       max(reported_id)    as reported_id,
       max(reported_name)  as reported_name,
       count(*)            as report_count,
       array_agg(distinct reason) as reasons,
       min(created_at)     as first_reported_at,
       max(created_at)     as last_reported_at,
       bool_or(status = 'open') as has_open
  from public.chat_reports
 group by channel, message_id;
revoke all on public.chat_report_summary from anon, authenticated;

/* -------------------------------------------------------------------------- */
/* Engelleme                                                                  */
/* -------------------------------------------------------------------------- */

create or replace function public.mod_get_blocks(p_player_id text)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(
    jsonb_agg(jsonb_build_object('player_id', blocked_id, 'name', blocked_name, 'at', created_at) order by created_at desc),
    '[]'::jsonb)
    from public.user_blocks
   where blocker_id = p_player_id;
$$;

-- status: blocked | already | self | limit
create or replace function public.mod_block_user(p_blocker text, p_blocked text, p_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_count int;
begin
  if p_blocker is null or p_blocked is null or p_blocker = p_blocked then
    return jsonb_build_object('status', 'self');
  end if;
  if exists (select 1 from public.user_blocks where blocker_id = p_blocker and blocked_id = p_blocked) then
    return jsonb_build_object('status', 'already');
  end if;
  select count(*) into v_count from public.user_blocks where blocker_id = p_blocker;
  if v_count >= 500 then
    return jsonb_build_object('status', 'limit');
  end if;
  insert into public.user_blocks (blocker_id, blocked_id, blocked_name)
  values (p_blocker, p_blocked, left(coalesce(p_name, ''), 24))
  on conflict do nothing;
  return jsonb_build_object('status', 'blocked');
end $$;

-- status: unblocked | not_blocked
create or replace function public.mod_unblock_user(p_blocker text, p_blocked text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_n int;
begin
  delete from public.user_blocks where blocker_id = p_blocker and blocked_id = p_blocked;
  get diagnostics v_n = row_count;
  return jsonb_build_object('status', case when v_n > 0 then 'unblocked' else 'not_blocked' end);
end $$;

-- İki yönlü engel durumu: a, b'yi engelledi mi / b, a'yı engelledi mi.
create or replace function public.mod_block_state(p_a text, p_b text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'a_blocked_b', exists (select 1 from public.user_blocks where blocker_id = p_a and blocked_id = p_b),
    'b_blocked_a', exists (select 1 from public.user_blocks where blocker_id = p_b and blocked_id = p_a));
$$;

/* -------------------------------------------------------------------------- */
/* Gizlilik (çevrimiçi durumu)                                                */
/* -------------------------------------------------------------------------- */

create or replace function public.mod_get_privacy(p_player_id text)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select hide_presence from public.player_privacy where player_id = p_player_id), false);
$$;

create or replace function public.mod_set_privacy(p_player_id text, p_hide boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  insert into public.player_privacy (player_id, hide_presence, updated_at)
  values (p_player_id, coalesce(p_hide, false), now())
  on conflict (player_id) do update set hide_presence = excluded.hide_presence, updated_at = now();
  return jsonb_build_object('hide_presence', coalesce(p_hide, false));
end $$;

-- Verilen kimliklerden çevrimiçi durumunu gizleyenlerin listesi.
create or replace function public.mod_hidden_presence(p_ids text[])
returns text[] language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(player_id), '{}'::text[])
    from public.player_privacy
   where hide_presence and player_id = any(p_ids);
$$;

/* -------------------------------------------------------------------------- */
/* Şikâyet                                                                    */
/* -------------------------------------------------------------------------- */

-- status: reported | duplicate | too_many | self
-- Aynı kişi aynı mesajı bir kez şikâyet eder; 24 saatte en çok 20 şikâyet.
create or replace function public.mod_report_message(
  p_reporter text, p_reported text, p_reported_name text, p_channel text, p_table_id text,
  p_message_id text, p_text text, p_sent_at timestamptz, p_context jsonb, p_reason text, p_note text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_recent int; v_id bigint;
begin
  if p_reporter = p_reported then
    return jsonb_build_object('status', 'self');
  end if;
  if exists (select 1 from public.chat_reports
              where reporter_id = p_reporter and channel = p_channel and message_id = p_message_id) then
    return jsonb_build_object('status', 'duplicate');
  end if;
  select count(*) into v_recent from public.chat_reports
   where reporter_id = p_reporter and created_at > now() - interval '24 hours';
  if v_recent >= 20 then
    return jsonb_build_object('status', 'too_many');
  end if;

  insert into public.chat_reports (reporter_id, reported_id, reported_name, channel, table_id, message_id,
                                   message_text, message_sent_at, context, reason, note)
  values (p_reporter, p_reported, left(coalesce(p_reported_name, ''), 24), p_channel, p_table_id, p_message_id,
          left(p_text, 500), p_sent_at, coalesce(p_context, '[]'::jsonb), p_reason, left(p_note, 200))
  on conflict (reporter_id, channel, message_id) do nothing
  returning id into v_id;

  if v_id is null then
    return jsonb_build_object('status', 'duplicate');
  end if;
  return jsonb_build_object('status', 'reported');
end $$;

/* -------------------------------------------------------------------------- */
/* Özel mesajlar: gizleme, bağlam, ilk uyarı                                  */
/* -------------------------------------------------------------------------- */

create or replace function public.mod_hide_message(p_player_id text, p_channel text, p_message_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  insert into public.hidden_messages (channel, message_id, hidden_by)
  values (p_channel, p_message_id, p_player_id)
  on conflict do nothing;
  return jsonb_build_object('status', 'hidden');
end $$;

create or replace function public.mod_hidden_ids(p_channel text, p_ids text[])
returns text[] language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(message_id), '{}'::text[])
    from public.hidden_messages
   where channel = p_channel and message_id = any(p_ids);
$$;

-- Bir DM penceresi açılırken tek çağrıda gereken her şey:
-- gizlenen mesaj kimlikleri, iki yönlü engel durumu ve "ilk kez mi?" (çağrı ilk kez görüldü olarak işaretler).
create or replace function public.mod_dm_context(p_player_id text, p_peer_id text, p_ids text[])
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_n int; v_state jsonb;
begin
  v_state := public.mod_block_state(p_player_id, p_peer_id);
  insert into public.dm_notice_seen (player_id, peer_id) values (p_player_id, p_peer_id) on conflict do nothing;
  get diagnostics v_n = row_count;
  return jsonb_build_object(
    'hidden_ids',   public.mod_hidden_ids('dm', coalesce(p_ids, '{}'::text[])),
    'a_blocked_b',  v_state->'a_blocked_b',
    'b_blocked_a',  v_state->'b_blocked_a',
    'first_notice', v_n > 0);
end $$;

/* -------------------------------------------------------------------------- */
/* Moderasyon olayları ve saklama süresi                                      */
/* -------------------------------------------------------------------------- */

create or replace function public.mod_log_event(p_player_id text, p_channel text, p_rule text, p_excerpt text)
returns void language sql security definer set search_path = public as $$
  insert into public.chat_moderation_events (player_id, channel, rule, excerpt)
  values (p_player_id, p_channel, left(p_rule, 40), left(p_excerpt, 120));
$$;

-- Saklama süresi dolmuş KAPANMIŞ şikâyetleri ve eski moderasyon olaylarını siler. Açık şikâyetlere dokunmaz.
-- Kendiliğinden çalışmaz: Supabase > Database > Cron (pg_cron) ile günlük çalıştırın, ör.
--   select cron.schedule('mod-purge', '17 3 * * *', $$select public.mod_purge_expired()$$);
-- Saklama süreleri (180 / 90 gün) varsayılandır; kendi gizlilik politikanıza ve yürürlükteki mevzuata (KVKK) göre ayarlayın.
create or replace function public.mod_purge_expired()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_reports int; v_events int;
begin
  delete from public.chat_reports where status in ('actioned', 'dismissed') and retain_until < now();
  get diagnostics v_reports = row_count;
  delete from public.chat_moderation_events where retain_until < now();
  get diagnostics v_events = row_count;
  return jsonb_build_object('reports', v_reports, 'events', v_events);
end $$;

/* -------------------------------------------------------------------------- */
/* Yetkiler                                                                   */
/* -------------------------------------------------------------------------- */

revoke all on function public.mod_get_blocks(text)                                   from public, anon, authenticated;
revoke all on function public.mod_block_user(text, text, text)                       from public, anon, authenticated;
revoke all on function public.mod_unblock_user(text, text)                           from public, anon, authenticated;
revoke all on function public.mod_block_state(text, text)                            from public, anon, authenticated;
revoke all on function public.mod_get_privacy(text)                                  from public, anon, authenticated;
revoke all on function public.mod_set_privacy(text, boolean)                         from public, anon, authenticated;
revoke all on function public.mod_hidden_presence(text[])                            from public, anon, authenticated;
revoke all on function public.mod_report_message(text, text, text, text, text, text, text, timestamptz, jsonb, text, text) from public, anon, authenticated;
revoke all on function public.mod_hide_message(text, text, text)                     from public, anon, authenticated;
revoke all on function public.mod_hidden_ids(text, text[])                           from public, anon, authenticated;
revoke all on function public.mod_dm_context(text, text, text[])                     from public, anon, authenticated;
revoke all on function public.mod_log_event(text, text, text, text)                  from public, anon, authenticated;
revoke all on function public.mod_purge_expired()                                    from public, anon, authenticated;

grant execute on function public.mod_get_blocks(text)                                   to service_role;
grant execute on function public.mod_block_user(text, text, text)                       to service_role;
grant execute on function public.mod_unblock_user(text, text)                           to service_role;
grant execute on function public.mod_block_state(text, text)                            to service_role;
grant execute on function public.mod_get_privacy(text)                                  to service_role;
grant execute on function public.mod_set_privacy(text, boolean)                         to service_role;
grant execute on function public.mod_hidden_presence(text[])                            to service_role;
grant execute on function public.mod_report_message(text, text, text, text, text, text, text, timestamptz, jsonb, text, text) to service_role;
grant execute on function public.mod_hide_message(text, text, text)                     to service_role;
grant execute on function public.mod_hidden_ids(text, text[])                           to service_role;
grant execute on function public.mod_dm_context(text, text, text[])                     to service_role;
grant execute on function public.mod_log_event(text, text, text, text)                  to service_role;
grant execute on function public.mod_purge_expired()                                    to service_role;

grant select on public.chat_report_summary to service_role;
