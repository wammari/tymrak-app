-- Geofence hardening.
-- 1. Every location-checked punch also records the connection it came from: internet address,
--    the network's approximate location (from Vercel), the kind of device, and its browser/app
--    description. These are evidence for the manager, never a reason to refuse a punch on their own.
-- 2. Suspicious punches are flagged (still recorded; the manager reviews them):
--      computer_browser      punched from a computer's web browser (where GPS is easy to fake)
--      network_far           the internet connection is more than 150 km from the workplace
--      repeated_coordinates  exactly the same coordinates as an earlier punch (real GPS always varies)
--      unusual_accuracy      reported accuracy under 1 m (real phones don't report that)
--      impossible_travel     moved faster than 250 km/h since the previous punch
-- 3. Optional workplace internet rule: a workplace can list its internet address(es). When it
--    does, a punch there must also come from one of them ("outside_network" otherwise). Empty
--    list (the default) = no rule, so nothing changes for existing workplaces.
begin;

alter table public.workplaces add column allowed_networks cidr[] not null default '{}';
alter table public.punch_location_verifications
  add column client_ip inet,
  add column network_latitude double precision,
  add column network_longitude double precision,
  add column network_city text,
  add column network_distance_km double precision,
  add column device_kind text check (device_kind in ('app','phone_browser','computer_browser')),
  add column user_agent text,
  add column flags text[] not null default '{}';

drop function if exists tymrak_private.record_geofenced_punch(uuid, text, uuid, text, jsonb, uuid);
create function tymrak_private.record_geofenced_punch(p_auth_user_id uuid, p_punch_type text default null,
  p_request_id uuid default null, p_expected_last_id text default null, p_location jsonb default null,
  p_employee_id uuid default null, p_context jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $function$
declare state jsonb; result jsonb; employee_id_value uuid; w public.workplaces%rowtype;
 lat float8; lon float8; accuracy float8; captured timestamptz; distance float8; matched_distance float8;
 matched public.workplaces%rowtype; in_radius boolean := false; pick record;
 ip inet; net_lat float8; net_lon float8; net_km float8; device text; flags text[] := '{}';
 previous public.punch_location_verifications%rowtype; moved float8; hours float8;
begin
 perform pg_advisory_xact_lock(84123001);
 state:=public.record_employee_punch(p_auth_user_id, p_employee_id => p_employee_id);
 if state ? 'error' or p_punch_type is null then return state;end if;
 select * into pick from tymrak_private.employee_for_account(p_auth_user_id, p_employee_id);
 employee_id_value := pick.employee_id;
 -- A retried request only ever returns its original answer (record_employee_punch refuses a
 -- reused request ID with a different punch type or employee), so it can't add a new punch.
 if exists(select 1 from public.employee_punch_requests where request_id=p_request_id) then
  return public.record_employee_punch(p_auth_user_id,p_punch_type,p_request_id,p_expected_last_id,p_employee_id);end if;
 if p_location is null then return jsonb_build_object('error','location_required');end if;
 if jsonb_typeof(p_location->'latitude') is distinct from 'number' or jsonb_typeof(p_location->'longitude') is distinct from 'number'
  or jsonb_typeof(p_location->'accuracyMetres') is distinct from 'number' or jsonb_typeof(p_location->'capturedAt') is distinct from 'number' then
  return jsonb_build_object('error','invalid_location');end if;
 begin
  lat:=(p_location->>'latitude')::float8;lon:=(p_location->>'longitude')::float8;accuracy:=(p_location->>'accuracyMetres')::float8;
  captured:=to_timestamp((p_location->>'capturedAt')::float8/1000);
 exception when others then return jsonb_build_object('error','invalid_location');end;
 if not(lat between -90 and 90 and lon between -180 and 180 and accuracy between 0 and 1000000) then
  return jsonb_build_object('error','invalid_location');end if;
 if captured<clock_timestamp()-interval '30 seconds' or captured>clock_timestamp()+interval '5 seconds' then
  return jsonb_build_object('error','stale_location');end if;
 if accuracy>100 then return jsonb_build_object('error','inaccurate_location');end if;
 if not exists(select 1 from public.employee_workplaces a join public.workplaces p on p.id=a.workplace_id where a.employee_id=employee_id_value and p.is_active) then
  return jsonb_build_object('error','workplace_unassigned');end if;
 -- Connection details from the server (never trusted from the phone). Bad values are ignored.
 begin ip := nullif(p_context->>'ip','')::inet; exception when others then ip := null; end;
 if jsonb_typeof(p_context->'networkLatitude')='number' and jsonb_typeof(p_context->'networkLongitude')='number' then
  net_lat := (p_context->>'networkLatitude')::float8; net_lon := (p_context->>'networkLongitude')::float8;
  if not (net_lat between -90 and 90 and net_lon between -180 and 180) then net_lat := null; net_lon := null; end if;
 end if;
 device := case when p_context->>'device' in ('app','phone_browser','computer_browser') then p_context->>'device' end;
 for w in select p.* from public.workplaces p join public.employee_workplaces a on a.workplace_id=p.id
  where a.employee_id=employee_id_value and p.is_active order by p.id loop
  distance:=2*6371008.8*asin(sqrt(least(1.0,power(sin(radians(w.latitude-lat)/2),2)+cos(radians(lat))*cos(radians(w.latitude))*power(sin(radians(w.longitude-lon)/2),2))));
  if distance+accuracy<=w.radius_metres then
   in_radius := true;
   if (cardinality(w.allowed_networks)=0 or (ip is not null and ip <<= any(w.allowed_networks)))
      and (matched.id is null or distance<matched_distance) then matched:=w;matched_distance:=distance;end if;
  end if;
 end loop;
 if not in_radius then return jsonb_build_object('error','outside_geofence');end if;
 if matched.id is null then return jsonb_build_object('error','outside_network');end if;
 -- Flags for the manager.
 if device='computer_browser' then flags := array_append(flags,'computer_browser'); end if;
 if net_lat is not null then
  net_km := 2*6371.0088*asin(sqrt(least(1.0,power(sin(radians(matched.latitude-net_lat)/2),2)+cos(radians(net_lat))*cos(radians(matched.latitude))*power(sin(radians(matched.longitude-net_lon)/2),2))));
  if net_km > 150 then flags := array_append(flags,'network_far'); end if;
 end if;
 if accuracy < 1 then flags := array_append(flags,'unusual_accuracy'); end if;
 if exists(select 1 from public.punch_location_verifications v join public.punches p on p.id=v.punch_id
   where p.employee_id=employee_id_value and v.latitude=lat and v.longitude=lon) then
  flags := array_append(flags,'repeated_coordinates'); end if;
 select v.* into previous from public.punch_location_verifications v join public.punches p on p.id=v.punch_id
  where p.employee_id=employee_id_value order by v.captured_at desc limit 1;
 if found then
  moved := 2*6371.0088*asin(sqrt(least(1.0,power(sin(radians(previous.latitude-lat)/2),2)+cos(radians(lat))*cos(radians(previous.latitude))*power(sin(radians(previous.longitude-lon)/2),2))));
  hours := greatest(extract(epoch from captured-previous.captured_at)/3600.0, 1.0/60);
  if moved > 2 and moved/hours > 250 then flags := array_append(flags,'impossible_travel'); end if;
 end if;
 result:=public.record_employee_punch(p_auth_user_id,p_punch_type,p_request_id,p_expected_last_id,p_employee_id);
 if result->>'success'='true' then
  insert into public.punch_location_verifications(punch_id,workplace_id,workplace_name,latitude,longitude,accuracy_metres,distance_metres,captured_at,
    client_ip,network_latitude,network_longitude,network_city,network_distance_km,device_kind,user_agent,flags)
   values((result->'punch'->>'id')::bigint,matched.id,matched.name,lat,lon,accuracy,matched_distance,captured,
    ip,net_lat,net_lon,left(nullif(p_context->>'networkCity',''),100),net_km,device,left(nullif(p_context->>'userAgent',''),300),flags);
 end if;
 return result;
end $function$;
revoke all on function tymrak_private.record_geofenced_punch(uuid, text, uuid, text, jsonb, uuid, jsonb) from public, anon, authenticated;

drop function if exists public.record_geofenced_punch(uuid, text, uuid, text, jsonb, uuid);
create function public.record_geofenced_punch(p_auth_user_id uuid, p_punch_type text default null,
  p_request_id uuid default null, p_expected_last_id text default null, p_location jsonb default null,
  p_employee_id uuid default null, p_context jsonb default null)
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
  result := tymrak_private.record_geofenced_punch(p_auth_user_id,p_punch_type,p_request_id,p_expected_last_id,p_location,pick.employee_id,p_context);
 else
  perform pg_advisory_xact_lock(84123001);
  result := public.record_employee_punch(p_auth_user_id,p_punch_type,p_request_id,p_expected_last_id,pick.employee_id);
 end if;
 if p_punch_type is null and not (result ? 'error') then
  result := result || jsonb_build_object('locationRequired', required);
 end if;
 return result;
end $function$;
revoke all on function public.record_geofenced_punch(uuid, text, uuid, text, jsonb, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_geofenced_punch(uuid, text, uuid, text, jsonb, uuid, jsonb) to service_role;

-- Workplace save: same as before plus the optional internet rule.
create or replace function public.manage_workplaces_for_company(
 p_manager_id uuid, p_organization_id uuid, p_workplace jsonb default null
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare manager_role text; w uuid; chosen uuid[]; networks cidr[]; n cidr;
begin
 select r.role into manager_role from public.user_roles r
 join public.organizations o on o.id=r.organization_id and o.is_active
 where r.auth_user_id=p_manager_id and r.organization_id=p_organization_id
 and r.role in ('manager','admin');
 if manager_role is null then return jsonb_build_object('error','manager_required'); end if;
 perform pg_advisory_xact_lock(84123001);
 if p_workplace is not null then
   w:=nullif(p_workplace->>'id','')::uuid;
   if w is not null and manager_role<>'admin' and not exists (
     select 1 from public.manager_workplaces where manager_id=p_manager_id
       and workplace_id=w and organization_id=p_organization_id
   ) then return jsonb_build_object('error','workplace_not_found'); end if;
   -- Optional workplace internet rule ("allowedNetworks"): public addresses only, at most 10.
   -- Left out of the request = keep what's saved (older screens don't send it).
   if p_workplace ? 'allowedNetworks' then
     if jsonb_typeof(p_workplace->'allowedNetworks') is distinct from 'array' or jsonb_array_length(p_workplace->'allowedNetworks')>10 then
       return jsonb_build_object('error','invalid_network'); end if;
     begin
       select coalesce(array_agg(distinct value::cidr),'{}'::cidr[]) into networks from jsonb_array_elements_text(p_workplace->'allowedNetworks');
     exception when others then return jsonb_build_object('error','invalid_network'); end;
     foreach n in array networks loop
       if n <<= '10.0.0.0/8' or n <<= '172.16.0.0/12' or n <<= '192.168.0.0/16' or n <<= '127.0.0.0/8' or n <<= '100.64.0.0/10'
          or n <<= '169.254.0.0/16' or n <<= '::1/128' or n <<= 'fc00::/7' or n <<= 'fe80::/10'
          or (family(n)=4 and masklen(n)<16) or (family(n)=6 and masklen(n)<32) then
         return jsonb_build_object('error','invalid_network'); end if;
     end loop;
   end if;
   select coalesce(array_agg(value::uuid),'{}'::uuid[]) into chosen
     from jsonb_array_elements_text(p_workplace->'employeeIds');
   if exists (
     select 1 from unnest(chosen) e(id) where not exists (
       select 1 from public.employees
       where id=e.id and organization_id=p_organization_id
       and tymrak_private.manager_can_access_employee(p_manager_id,e.id)
     )
   ) then return jsonb_build_object('error','employee_not_found'); end if;
   if w is null then
     insert into public.workplaces(organization_id,name,address,latitude,longitude,radius_metres,is_active,allowed_networks)
     values(p_organization_id,p_workplace->>'name',p_workplace->>'address',
       (p_workplace->>'latitude')::float8,(p_workplace->>'longitude')::float8,
       (p_workplace->>'radiusMetres')::float8,(p_workplace->>'isActive')::boolean,coalesce(networks,'{}'))
     returning id into w;
     if manager_role='manager' then
       insert into public.manager_workplaces(manager_id,workplace_id,organization_id)
       values(p_manager_id,w,p_organization_id);
     end if;
   else
     update public.workplaces set name=p_workplace->>'name',address=p_workplace->>'address',
       latitude=(p_workplace->>'latitude')::float8,longitude=(p_workplace->>'longitude')::float8,
       radius_metres=(p_workplace->>'radiusMetres')::float8,
       is_active=(p_workplace->>'isActive')::boolean,allowed_networks=coalesce(networks,allowed_networks),updated_at=clock_timestamp()
     where id=w and organization_id=p_organization_id;
     if not found then return jsonb_build_object('error','workplace_not_found'); end if;
   end if;
   delete from public.employee_workplaces where workplace_id=w and organization_id=p_organization_id;
   insert into public.employee_workplaces(employee_id,workplace_id,organization_id)
   select distinct unnest(chosen),w,p_organization_id;
   insert into public.workplace_change_history(manager_id,workplace_id,configuration)
   values(p_manager_id,w,p_workplace);
 end if;
 return jsonb_build_object('workplaces',(
   select coalesce(jsonb_agg(to_jsonb(x) order by x.name),'[]'::jsonb)
   from (
     select p.*,coalesce((
       select jsonb_agg(a.employee_id order by a.employee_id)
       from public.employee_workplaces a
       where a.workplace_id=p.id and a.organization_id=p_organization_id
     ),'[]'::jsonb) as employee_ids
     from public.workplaces p where p.organization_id=p_organization_id
     and (manager_role='admin' or exists (
       select 1 from public.manager_workplaces m where m.manager_id=p_manager_id
       and m.workplace_id=p.id and m.organization_id=p_organization_id
     ))
   ) x
 ));
end $$;
revoke all on function public.manage_workplaces_for_company(uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.manage_workplaces_for_company(uuid,uuid,jsonb) to service_role;
commit;
