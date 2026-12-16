-- Takma ad değiştirme + tamamlanan görev rozeti. supabase-social.sql'den SONRA bir kez çalıştırın (tekrar çalıştırmak güvenli).

alter table public.player_profiles add column if not exists name_custom boolean not null default false;
alter table public.player_profiles add column if not exists name_changed_at timestamptz;

-- Bağlanınca ad güncellenirken, oyuncunun seçtiği takma ad EZİLMEZ.
create or replace function public.ensure_profile(p_player_id text, p_name text, p_is_guest boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v public.player_profiles;
begin
  insert into public.player_profiles (player_id, display_name, is_guest, friend_code)
  values (p_player_id, left(coalesce(nullif(trim(p_name), ''), 'Oyuncu'), 24), p_is_guest,
          case when p_is_guest then null else public._new_friend_code() end)
  on conflict (player_id) do update
     set display_name = case when public.player_profiles.name_custom then public.player_profiles.display_name else excluded.display_name end,
         is_guest = excluded.is_guest,
         friend_code = case when excluded.is_guest then null else coalesce(public.player_profiles.friend_code, public._new_friend_code()) end,
         updated_at = now();
  select * into v from public.player_profiles where player_id = p_player_id;
  return jsonb_build_object('name', v.display_name, 'is_guest', v.is_guest, 'friend_code', v.friend_code);
end $$;

-- Kurallar: 3–16 karakter, harf/rakam/boşluk/._-, en az bir harf; başkasının adı (büyük/küçük harf fark etmez) alınamaz;
-- yönetici gibi görünen adlar yasak; en sık 5 dakikada bir değişir. Misafir değiştiremez.
create or replace function public.set_nickname(p_player_id text, p_name text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare p public.player_profiles; v_name text := regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g'); v_low text;
begin
  perform pg_advisory_xact_lock(hashtext('nick'));
  select * into p from public.player_profiles where player_id = p_player_id;
  if not found then return jsonb_build_object('status', 'unknown_user'); end if;
  if p.is_guest then return jsonb_build_object('status', 'guest'); end if;
  if char_length(v_name) < 3 or char_length(v_name) > 16
     or v_name !~ '^[A-Za-zÇĞİÖŞÜçğıöşüÂâÎîÛû0-9 ._-]+$' or v_name !~ '[A-Za-zÇĞİÖŞÜçğıöşüÂâÎîÛû]' then
    return jsonb_build_object('status', 'invalid');
  end if;
  if v_name = p.display_name then return jsonb_build_object('status', 'same', 'name', p.display_name); end if;
  v_low := lower(translate(v_name, 'İI', 'ii'));
  if v_low ~ '(admin|yonetici|yönetici|moderat|owner|sistem|blackjack)' then return jsonb_build_object('status', 'reserved'); end if;
  if p.name_changed_at is not null and p.name_changed_at > now() - interval '5 minutes' then
    return jsonb_build_object('status', 'cooldown', 'retry_at', p.name_changed_at + interval '5 minutes');
  end if;
  if exists (select 1 from public.player_profiles q where q.player_id <> p_player_id and lower(translate(q.display_name, 'İI', 'ii')) = v_low) then
    return jsonb_build_object('status', 'taken');
  end if;
  update public.player_profiles set display_name = v_name, name_custom = true, name_changed_at = now(), updated_at = now() where player_id = p_player_id;
  if to_regclass('public.admin_staff') is not null then
    execute 'update public.admin_staff set display_name = $1 where player_id = $2' using v_name, p_player_id;
  end if;
  return jsonb_build_object('status', 'ok', 'name', v_name);
end $$;

-- Tamamlanmış ama ödülü alınmamış günlük görev sayısı.
create or replace function public._ready_quests(p_player_id text)
returns int language sql stable security definer set search_path = public as $$
  select count(*)::int
    from public._quest_defs() q
    left join public.player_daily_stats d on d.player_id = p_player_id and d.day = (now() at time zone 'utc')::date
   where coalesce(case q.metric when 'played' then d.hands_played else d.hands_won end, 0) >= q.target
     and not exists (select 1 from public.quest_claims c where c.player_id = p_player_id and c.day = (now() at time zone 'utc')::date and c.quest_id = q.quest_id)
     and coalesce((select not is_guest from public.player_profiles where player_id = p_player_id), false)
$$;

create or replace function public.get_badges(p_player_id text)
returns jsonb language sql security definer set search_path = public as $$
  select jsonb_build_object(
    'requests', (select count(*) from public.friendships f where f.status = 'pending' and f.addressee = p_player_id),
    'unread',   (select count(*) from public.friend_messages m
                  where m.recipient = p_player_id
                    and public._are_friends(p_player_id, m.sender)
                    and m.id > coalesce((select r.last_read_id from public.friend_reads r where r.player_id = p_player_id and r.friend_id = m.sender), 0)),
    'quests',   public._ready_quests(p_player_id))
$$;

revoke all on function public.set_nickname(text, text), public._ready_quests(text), public.get_badges(text), public.ensure_profile(text, text, boolean) from public, anon, authenticated;
grant execute on function public.set_nickname(text, text), public._ready_quests(text), public.get_badges(text), public.ensure_profile(text, text, boolean) to service_role;
