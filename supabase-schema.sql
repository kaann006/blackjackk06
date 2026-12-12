-- Blackjack: bakiye ve günlük hoş geldin ödülü.
-- Supabase > SQL Editor'de BİR KEZ çalıştırın (tekrar çalıştırmak güvenlidir).
--
-- NOT: `player_balances` tablonuz zaten varsa ve `player_id` sütunu `text` değilse (örn. uuid),
-- bu dosyadaki tip ve karşılaştırmaları kendi şemanıza göre uyarlayın.
-- Tüm tablolara ve fonksiyonlara yalnızca sunucu (service_role) erişir; tarayıcıdaki anon/authenticated
-- anahtarlar bakiye ya da ödül tablosunu okuyamaz, değiştiremez.

create table if not exists public.player_balances (
  player_id  text primary key,
  balance    numeric not null default 1000 check (balance >= 0),   -- yeni oyuncu 1000 ile açılır
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Günlük hoş geldin ödülü: oyuncu başına en fazla 7 kayıt (gün 1..7), UTC gününde en fazla 1 kayıt.
create table if not exists public.daily_reward_claims (
  player_id  text   not null,
  day        int    not null check (day between 1 and 7),
  claim_date date   not null,
  amount     bigint not null check (amount > 0),
  claimed_at timestamptz not null default now(),
  primary key (player_id, day),
  unique (player_id, claim_date)
);

alter table public.player_balances     enable row level security;
alter table public.daily_reward_claims enable row level security;
revoke all on public.player_balances     from anon, authenticated;
revoke all on public.daily_reward_claims from anon, authenticated;

-- Oyuncu satırı yoksa 1000 ile açar; güncel bakiyeyi döndürür.
create or replace function public.ensure_player_balance(p_player_id text)
returns numeric language plpgsql security definer set search_path = public as $$
declare v numeric;
begin
  insert into public.player_balances (player_id) values (p_player_id) on conflict (player_id) do nothing;
  select balance into v from public.player_balances where player_id = p_player_id;
  return v;
end $$;

-- Tur sonu net farkları: [{ "player_id": "...", "delta": -50 }, ...]. Satır yoksa 1000 ile açılır; bakiye 0'ın altına inmez.
create or replace function public.apply_payout_deltas(p_deltas jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into public.player_balances (player_id)
  select distinct d->>'player_id' from jsonb_array_elements(p_deltas) d
  on conflict (player_id) do nothing;

  update public.player_balances b
     set balance = greatest(b.balance + (d->>'delta')::numeric, 0), updated_at = now()
    from jsonb_array_elements(p_deltas) d
   where b.player_id = d->>'player_id';
end $$;

-- Ödül durumu: available | wait | completed
create or replace function public.get_daily_reward_status(p_player_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_claims int;
  v_today  date := (now() at time zone 'utc')::date;
  v_reset  timestamptz := ((v_today + 1)::timestamp at time zone 'utc');
begin
  select count(*) into v_claims from public.daily_reward_claims where player_id = p_player_id;
  if v_claims >= 7 then
    return jsonb_build_object('status', 'completed', 'claims', 7);
  end if;
  if exists (select 1 from public.daily_reward_claims where player_id = p_player_id and claim_date = v_today) then
    return jsonb_build_object('status', 'wait', 'claims', v_claims, 'next_day', v_claims + 1,
                              'next_amount', 500 * (v_claims + 1), 'reset_at', v_reset);
  end if;
  return jsonb_build_object('status', 'available', 'claims', v_claims, 'next_day', v_claims + 1,
                            'next_amount', 500 * (v_claims + 1));
end $$;

-- Ödülü verir: tek işlemde (kilitli) kayıt ekler ve bakiyeyi artırır. Aynı gün ikinci çağrı 'wait' döner.
-- Gün d ödülü = 500 × d (arayüzdeki tabloyla aynı). Gün atlamak ilerlemeyi sıfırlamaz.
create or replace function public.claim_daily_reward(p_player_id text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_claims int;
  v_day    int;
  v_amount bigint;
  v_today  date := (now() at time zone 'utc')::date;
  v_reset  timestamptz := ((v_today + 1)::timestamp at time zone 'utc');
begin
  perform pg_advisory_xact_lock(hashtext('daily_reward:' || p_player_id));
  perform public.ensure_player_balance(p_player_id);

  select count(*) into v_claims from public.daily_reward_claims where player_id = p_player_id;
  if v_claims >= 7 then
    return jsonb_build_object('status', 'completed', 'claims', 7);
  end if;
  if exists (select 1 from public.daily_reward_claims where player_id = p_player_id and claim_date = v_today) then
    return jsonb_build_object('status', 'wait', 'claims', v_claims, 'next_day', v_claims + 1,
                              'next_amount', 500 * (v_claims + 1), 'reset_at', v_reset);
  end if;

  v_day := v_claims + 1;
  v_amount := 500 * v_day;
  insert into public.daily_reward_claims (player_id, day, claim_date, amount) values (p_player_id, v_day, v_today, v_amount);
  update public.player_balances set balance = balance + v_amount, updated_at = now() where player_id = p_player_id;

  return jsonb_build_object('status', 'claimed', 'day', v_day, 'amount', v_amount,
                            'completed', v_day = 7, 'reset_at', v_reset);
end $$;

revoke all on function public.ensure_player_balance(text)      from public, anon, authenticated;
revoke all on function public.apply_payout_deltas(jsonb)       from public, anon, authenticated;
revoke all on function public.get_daily_reward_status(text)    from public, anon, authenticated;
revoke all on function public.claim_daily_reward(text)         from public, anon, authenticated;
grant execute on function public.ensure_player_balance(text)   to service_role;
grant execute on function public.apply_payout_deltas(jsonb)    to service_role;
grant execute on function public.get_daily_reward_status(text) to service_role;
grant execute on function public.claim_daily_reward(text)      to service_role;
