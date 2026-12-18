-- Private projects: a user sees, changes and deletes only the projects they created. Admins see all of
-- their organisation's projects, and GSN's own team keeps sharing its projects. Safe to run again.
begin;

create or replace function public.shares_projects()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((
    select p.role is distinct from 'user' or lower(trim(c.name)) = 'gsn'
      from public.profiles p left join public.companies c on c.id = p.company_id
     where p.id = auth.uid()), false)
$$;
revoke all on function public.shares_projects() from public;
grant execute on function public.shares_projects() to authenticated, service_role;

drop policy if exists "Users can view projects in their company" on public.projects;
create policy "Users can view projects in their company" on public.projects for select
  using (company_id in (select company_id from public.profiles where id = auth.uid())
         and (created_by = auth.uid() or public.shares_projects()));

drop policy if exists "Company members can update projects in their company" on public.projects;
create policy "Company members can update projects in their company" on public.projects for update
  using (company_id in (select company_id from public.profiles where id = auth.uid())
         and (created_by = auth.uid() or public.shares_projects()))
  with check (company_id in (select company_id from public.profiles where id = auth.uid())
         and (created_by = auth.uid() or public.shares_projects()));

drop policy if exists users_can_delete_own_projects on public.projects;
create policy users_can_delete_own_projects on public.projects for delete to authenticated
  using (created_by = auth.uid()
         and company_id in (select company_id from public.profiles where id = auth.uid() and role = 'user'));

-- A project's data is stored under organisation + project name, so two people's projects must not
-- share a name. Returns the wanted name, or "name-2", "name-3"... when someone else in the caller's
-- organisation has it. Holds a lock until the transaction ends, so two people can't get the same one.
create or replace function public.free_project_name(wanted text)
returns text language plpgsql volatile security definer set search_path = public as $$
declare
  org uuid;
  org_name text;
  candidate text := trim(wanted);
  n int := 1;
begin
  select p.company_id, c.name into org, org_name
    from public.profiles p join public.companies c on c.id = p.company_id where p.id = auth.uid();
  if org is null or lower(trim(org_name)) = 'gsn' then return wanted; end if;
  perform pg_advisory_xact_lock(hashtext('project-name'), hashtext(org::text));
  while exists (select 1 from public.projects
                 where company_id = org and lower(trim(name)) = lower(candidate)
                   and created_by is distinct from auth.uid()) loop
    n := n + 1;
    candidate := trim(wanted) || '-' || n;
  end loop;
  return candidate;
end $$;
revoke all on function public.free_project_name(text) from public;
grant execute on function public.free_project_name(text) to authenticated, service_role;

commit;
