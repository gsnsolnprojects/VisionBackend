-- ============================================================================
-- 1-day free trial for new organisations (Dec 2026). Safe to rerun.
-- ============================================================================
-- A new organisation created by someone who never had a trial gets plan 'trial',
-- status 'trialing' for 24 hours (current_period_end). After that it is view-only,
-- like an expired plan, until it subscribes. Keep in step with utils/plans.js (TRIAL).
--
-- public.trial_claims: one row per email that has had a trial, so deleting the
-- organisation and making a new one doesn't give a second trial. No foreign keys on
-- purpose: the claim must outlive the user and the organisation. Also tracks the
-- reminder emails (utils/trialReminders.js).
-- ============================================================================

-- Allow the new plan and status values (drop whatever CHECKs the columns have now)
do $$
declare con record;
begin
  for con in
    select c.conname
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
     where c.conrelid = 'public.company_subscriptions'::regclass
       and c.contype = 'c'
       and a.attname in ('plan', 'status')
  loop
    execute format('alter table public.company_subscriptions drop constraint %I', con.conname);
  end loop;
end $$;

alter table public.company_subscriptions
  add constraint company_subscriptions_plan_check
  check (plan in ('playground', 'pilot', 'production', 'trial'));

alter table public.company_subscriptions
  add constraint company_subscriptions_status_check
  check (status in ('none', 'active', 'past_due', 'cancelled', 'expired', 'trialing'));

alter table public.company_subscriptions add column if not exists trial_started_at timestamptz;

create table if not exists public.trial_claims (
  email               text primary key,          -- stored lower-case
  user_id             uuid,
  company_id          uuid,
  company_name        text,
  started_at          timestamptz not null default now(),
  reminder_sent_at    timestamptz,               -- "a few hours left" email
  ended_email_sent_at timestamptz                -- "your trial has ended" email
);

alter table public.trial_claims enable row level security;
revoke all on public.trial_claims from anon, authenticated;
grant all on public.trial_claims to service_role;

-- Projects: a running trial may create its 1 project (same trigger as
-- visionm-authflow 20261103000000_playground_one_project.sql, plus the trial)
create or replace function public.enforce_project_plan_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  jwt_role text := coalesce(nullif(current_setting('request.jwt.claims', true), '')::json ->> 'role', '');
  sub public.company_subscriptions%rowtype;
  project_limit integer;
  existing_projects integer;
begin
  if auth.uid() is null or jwt_role = 'service_role' then
    return new;
  end if;

  select * into sub from public.company_subscriptions where company_id = new.company_id;

  if found and sub.is_unlimited then
    return new;
  end if;

  if not found
     or sub.plan is null
     or sub.status not in ('active', 'trialing')
     or (sub.status = 'trialing' and sub.plan <> 'trial')
     or (sub.status = 'trialing' and sub.current_period_end is null)
     or (sub.current_period_end is not null and sub.current_period_end <= now()) then
    raise exception 'Your workspace needs an active plan to create projects. Choose a plan in Settings → Billing.'
      using errcode = 'P0001';
  end if;

  project_limit := case sub.plan
    when 'playground' then 1
    when 'pilot' then 1
    when 'production' then 3
    when 'trial' then 1
  end;

  select count(*) into existing_projects from public.projects where company_id = new.company_id;

  if project_limit is not null and existing_projects >= project_limit then
    raise exception 'Your plan includes % project(s). Upgrade in Settings → Billing for more.', project_limit
      using errcode = 'P0001';
  end if;

  return new;
end;
$$;
