-- ============================================================================
-- Simple roles (Dec 2026). Safe to rerun.
-- ============================================================================
-- platform_admin   the one superadmin (unchanged)
-- workspace_admin  shown as "Admin": whoever creates the organisation
-- user             shown as "User": everyone who joins one
--
-- The old viewer / operator / ml_engineer values stay allowed, so the API version from
-- before this change keeps working (it reads "user" as viewer) if we have to go back.
-- ============================================================================
begin;

alter table public.profiles drop constraint if exists profiles_role_check;
alter table public.profiles add constraint profiles_role_check
  check (role in ('platform_admin', 'workspace_admin', 'user', 'ml_engineer', 'operator', 'viewer'));

-- Admins may hand out "user" too. Everything else in this trigger stays exactly as it is.
do $$
declare
  def text := pg_get_functiondef('public.protect_profile_privileged_fields()'::regprocedure);
  old_list constant text := '(''viewer'', ''operator'', ''ml_engineer'', ''workspace_admin'')';
  new_list constant text := '(''user'', ''viewer'', ''operator'', ''ml_engineer'', ''workspace_admin'')';
begin
  if position(new_list in def) > 0 then
    return;
  end if;
  if position(old_list in def) = 0 then
    raise exception 'protect_profile_privileged_fields() is not the expected version; nothing was changed';
  end if;
  execute replace(def, old_list, new_list);
end $$;

update public.profiles set role = 'user' where role in ('viewer', 'operator', 'ml_engineer');

commit;
