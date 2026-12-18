-- ============================================================================
-- Class link / class code (Dec 2026). Safe to rerun.
-- ============================================================================
-- One code per organisation. Whoever has it (or the link with it) can join as a "user".
-- Only the backend reads or writes this table; it goes away with the organisation.
-- ============================================================================
create table if not exists public.company_join_codes (
  company_id uuid primary key references public.companies(id) on delete cascade,
  code       text not null unique check (code ~ '^[A-Z0-9]{8}$'),   -- stored without the dash
  is_active  boolean not null default true,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

alter table public.company_join_codes enable row level security;
revoke all on public.company_join_codes from anon, authenticated;
grant all on public.company_join_codes to service_role;
