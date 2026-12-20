-- 柔柔背單字 LINE 電視時間通知：在 Supabase SQL Editor 執行一次。
-- 前置條件：已先執行專案根目錄的 supabase.sql（vocab_state / vocab_sync_secret）。
-- 兩張新表都不開放 anon/authenticated 直接讀寫，只由 Edge Function 以
-- service_role / secret key 透過 PostgREST 或下列 RPC 存取。

create table if not exists public.line_tv_notification_log (
  notify_date date not null,
  tier_minutes integer not null check (tier_minutes in (10, 20, 30)),
  words_today integer not null check (words_today between 0 and 500),
  status text not null default 'pending'
    check (status in ('pending', 'sent', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sent_at timestamptz,
  primary key (notify_date, tier_minutes)
);

create table if not exists public.line_webhook_users (
  user_id text primary key,
  last_event_type text,
  last_message_text text,
  event_count integer not null default 0 check (event_count >= 0),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

alter table public.line_tv_notification_log enable row level security;
alter table public.line_webhook_users enable row level security;

revoke all on public.line_tv_notification_log from anon, authenticated;
revoke all on public.line_webhook_users from anon, authenticated;
grant all on public.line_tv_notification_log to service_role;
grant all on public.line_webhook_users to service_role;

-- 原子性「搶下」同日同 tier 的通知資格，避免兩個裝置同時觸發造成重複推播。
-- 回傳 claimed / duplicate。
-- failed、或 pending 超過 5 分鐘（疑似前次執行中斷）時，允許重新搶下重試。
create or replace function public.claim_line_tv_notification(
  p_date date,
  p_tier_minutes integer,
  p_words_today integer
)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  claimed boolean := false;
begin
  insert into public.line_tv_notification_log (
    notify_date, tier_minutes, words_today, status, attempts, updated_at
  )
  values (p_date, p_tier_minutes, p_words_today, 'pending', 1, now())
  on conflict (notify_date, tier_minutes) do update
    set words_today = greatest(
          public.line_tv_notification_log.words_today,
          excluded.words_today
        ),
        status = 'pending',
        attempts = public.line_tv_notification_log.attempts + 1,
        last_error = null,
        updated_at = now()
    where public.line_tv_notification_log.status = 'failed'
       or (
         public.line_tv_notification_log.status = 'pending'
         and public.line_tv_notification_log.updated_at < now() - interval '5 minutes'
       )
  returning true into claimed;

  if claimed then
    return 'claimed';
  end if;
  return 'duplicate';
end;
$$;

create or replace function public.complete_line_tv_notification(
  p_date date,
  p_tier_minutes integer,
  p_success boolean,
  p_error text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.line_tv_notification_log
     set status = case when p_success then 'sent' else 'failed' end,
         last_error = case when p_success then null else left(coalesce(p_error, 'unknown error'), 1000) end,
         sent_at = case when p_success then now() else sent_at end,
         updated_at = now()
   where notify_date = p_date
     and tier_minutes = p_tier_minutes;
end;
$$;

revoke all on function public.claim_line_tv_notification(date, integer, integer)
  from public, anon, authenticated;
revoke all on function public.complete_line_tv_notification(date, integer, boolean, text)
  from public, anon, authenticated;
grant execute on function public.claim_line_tv_notification(date, integer, integer)
  to service_role;
grant execute on function public.complete_line_tv_notification(date, integer, boolean, text)
  to service_role;
