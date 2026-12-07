-- Per-company "Require workplace location to clock in" (on by default, so nothing changes
-- for existing companies). When a company turns it off, its employees clock in from
-- anywhere and the app doesn't ask for their location: for remote or travelling staff, and
-- for the demo company that Apple and Google reviewers use. Only the Main Administrator
-- changes it (through the server). The clock screen learns the setting from the punch
-- state ("locationRequired"), so it only asks for location when it's needed.
begin;

alter table public.organizations
  add column require_workplace_location boolean not null default true;

create or replace function public.record_geofenced_punch(p_auth_user_id uuid, p_punch_type text default null,
  p_request_id uuid default null, p_expected_last_id text default null, p_location jsonb default null, p_employee_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $function$
declare pick record; required boolean; result jsonb;
begin
 select * into pick from tymrak_private.employee_for_account(p_auth_user_id, p_employee_id);
 if pick.error is not null then return jsonb_build_object('error', pick.error); end if;
 select o.require_workplace_location into required from public.employees e join public.organizations o on o.id=e.organization_id
  where e.id=pick.employee_id and o.is_active;
 if not found then return jsonb_build_object('error','employee_unavailable');end if;
 if required then
  if exists(select 1 from public.employee_workplaces a join public.employees e on e.id=a.employee_id
   join public.workplaces w on w.id=a.workplace_id where e.id=pick.employee_id
   and (a.organization_id is distinct from e.organization_id or w.organization_id is distinct from e.organization_id)) then
   return jsonb_build_object('error','workplace_unassigned');end if;
  result := tymrak_private.record_geofenced_punch(p_auth_user_id,p_punch_type,p_request_id,p_expected_last_id,p_location,pick.employee_id);
 else
  -- Location not required: the same punch rules (order, duplicates, locks), without a location.
  perform pg_advisory_xact_lock(84123001);
  result := public.record_employee_punch(p_auth_user_id,p_punch_type,p_request_id,p_expected_last_id,pick.employee_id);
 end if;
 if p_punch_type is null and not (result ? 'error') then
  result := result || jsonb_build_object('locationRequired', required);
 end if;
 return result;
end $function$;
revoke all on function public.record_geofenced_punch(uuid, text, uuid, text, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.record_geofenced_punch(uuid, text, uuid, text, jsonb, uuid) to service_role;

commit;
