-- Clock security: a live photo at clock-in and clock-out, and one approved phone per employee.
-- Both are company settings and OFF by default, so nothing changes for existing companies.
--
-- Photos  - Taken with the phone's camera when the employee clocks in or out (never on breaks).
--           For managers to look at. There is NO face recognition: nothing measures or compares faces.
--         - The employee must agree first. A manager can exempt someone who doesn't agree.
--         - Files live in the private "punch-photos" bucket; only the server can read them.
--           They are deleted after 90 days (see api/punch-photo-cleanup.js).
-- Phone   - The first phone an employee clocks with becomes their phone. Any other phone is
--           refused until a manager approves it. A phone already used by a coworker also needs
--           approval (so a shared tablet works, but only once a manager has said yes).
begin;

alter table public.organizations
  add column require_punch_photo boolean not null default false,
  add column require_approved_phone boolean not null default false;

create table public.employee_clock_security (
  employee_id uuid primary key references public.employees(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  photo_exempt boolean not null default false,
  photo_agreed_at timestamptz,
  photo_agreement_version text,
  photo_withdrawn_at timestamptz,
  device_hash text check (device_hash ~ '^[0-9a-f]{64}$'),
  device_label text,
  device_registered_at timestamptz,
  pending_hash text check (pending_hash ~ '^[0-9a-f]{64}$'),
  pending_label text,
  pending_at timestamptz,
  reference_path text,
  reference_set_at timestamptz
);
create index employee_clock_security_device on public.employee_clock_security(organization_id, device_hash);

create table public.punch_photos (
  request_id uuid primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  employee_id uuid not null references public.employees(id) on delete cascade,
  punch_id bigint unique references public.punches(id) on delete set null,
  storage_path text not null unique,
  created_at timestamptz not null default clock_timestamp()
);
create index punch_photos_created on public.punch_photos(created_at);
create index punch_photos_employee on public.punch_photos(employee_id);

-- Who changed what: approvals, resets, exemptions, settings.
create table public.clock_security_events (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  employee_id uuid references public.employees(id) on delete cascade,
  actor uuid,
  action text not null,
  detail text,
  created_at timestamptz not null default clock_timestamp()
);
create index clock_security_events_org on public.clock_security_events(organization_id, created_at desc);

-- Server only. No browser access at all.
alter table public.employee_clock_security enable row level security;
alter table public.punch_photos enable row level security;
alter table public.clock_security_events enable row level security;
revoke all on public.employee_clock_security, public.punch_photos, public.clock_security_events from public, anon, authenticated;
grant select on public.employee_clock_security, public.punch_photos, public.clock_security_events to service_role;

-- Private photo storage: JPEG only, small files, no browser policies.
do $$ begin
  if to_regclass('storage.buckets') is not null then
    execute $q$insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
      values ('punch-photos', 'punch-photos', false, 200000, array['image/jpeg'])
      on conflict (id) do update set public = false, file_size_limit = 200000, allowed_mime_types = array['image/jpeg']$q$;
  end if;
end $$;

-- Reserves the place a clock photo is saved, before the server uploads it. "skip" means this
-- punch doesn't need a photo (or was already recorded), so the photo must not be kept.
create function public.reserve_punch_photo(p_auth_user_id uuid, p_request_id uuid, p_punch_type text, p_employee_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $function$
declare pick record; org uuid; required boolean; s public.employee_clock_security%rowtype; saved public.punch_photos%rowtype;
begin
  if p_request_id is null then return jsonb_build_object('error','invalid_request'); end if;
  select * into pick from tymrak_private.employee_for_account(p_auth_user_id, p_employee_id);
  if pick.error is not null then return jsonb_build_object('error', pick.error); end if;
  select o.id, o.require_punch_photo into org, required from public.employees e
    join public.organizations o on o.id = e.organization_id and o.is_active where e.id = pick.employee_id;
  if org is null then return jsonb_build_object('error','employee_unavailable'); end if;
  select * into s from public.employee_clock_security where employee_id = pick.employee_id;
  if not required or coalesce(s.photo_exempt, false) or s.photo_agreed_at is null
     or p_punch_type is null or p_punch_type not in ('clock_in','clock_out')
     or exists (select 1 from public.employee_punch_requests where request_id = p_request_id) then
    return jsonb_build_object('skip', true);
  end if;
  if (select count(*) from public.punch_photos where employee_id = pick.employee_id and punch_id is null
        and created_at > clock_timestamp() - interval '1 hour') >= 30 then
    return jsonb_build_object('error','too_many_photos');
  end if;
  insert into public.punch_photos(request_id, organization_id, employee_id, storage_path)
    values (p_request_id, org, pick.employee_id, org || '/' || pick.employee_id || '/' || p_request_id || '.jpg')
    on conflict (request_id) do nothing;
  select * into saved from public.punch_photos where request_id = p_request_id;
  if saved.employee_id is distinct from pick.employee_id then return jsonb_build_object('error','request_conflict'); end if;
  if saved.punch_id is not null then return jsonb_build_object('skip', true); end if;
  return jsonb_build_object('path', saved.storage_path);
end $function$;

-- Forgets a photo whose punch was refused (the server deletes the file).
create function public.discard_punch_photo(p_request_id uuid) returns void
language sql security definer set search_path = '' as $$
  delete from public.punch_photos where request_id = p_request_id and punch_id is null
$$;

-- The punch function: everything it did before, plus the photo and phone rules. The extra
-- details (deviceHash, deviceLabel, photoUploaded) come from the server in p_context.
alter function public.record_geofenced_punch(uuid, text, uuid, text, jsonb, uuid, jsonb) rename to record_location_punch;
alter function public.record_location_punch(uuid, text, uuid, text, jsonb, uuid, jsonb) set schema tymrak_private;
revoke all on function tymrak_private.record_location_punch(uuid, text, uuid, text, jsonb, uuid, jsonb) from public, anon, authenticated, service_role;

create function public.record_geofenced_punch(p_auth_user_id uuid, p_punch_type text default null,
  p_request_id uuid default null, p_expected_last_id text default null, p_location jsonb default null,
  p_employee_id uuid default null, p_context jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $function$
declare pick record; org public.organizations%rowtype; s public.employee_clock_security%rowtype; result jsonb;
  device text; label text; shared boolean := false; phone text := 'not_required'; needs_photo boolean; repeated boolean := false;
begin
  perform pg_advisory_xact_lock(84123001);
  select * into pick from tymrak_private.employee_for_account(p_auth_user_id, p_employee_id);
  if pick.error is not null then return jsonb_build_object('error', pick.error); end if;
  select o.* into org from public.employees e join public.organizations o on o.id = e.organization_id
    where e.id = pick.employee_id and o.is_active;
  if not found then return jsonb_build_object('error','employee_unavailable'); end if;
  select * into s from public.employee_clock_security where employee_id = pick.employee_id;

  if org.require_approved_phone then
    device := case when p_context->>'deviceHash' ~ '^[0-9a-f]{64}$' then p_context->>'deviceHash' end;
    label := left(coalesce(nullif(p_context->>'deviceLabel',''), 'Phone'), 80);
    if device is null then phone := 'unknown';
    elsif s.device_hash = device then phone := 'approved';
    elsif s.device_hash is null then
      shared := exists (select 1 from public.employee_clock_security x where x.organization_id = org.id
        and x.device_hash = device and x.employee_id <> pick.employee_id);
      phone := case when shared then 'needs_approval' else 'new' end;
    else phone := 'needs_approval'; end if;
    if phone = 'needs_approval' and s.pending_hash = device then phone := 'waiting'; end if;
  end if;

  if p_punch_type is null then
    result := tymrak_private.record_location_punch(p_auth_user_id, p_employee_id => pick.employee_id);
    if result ? 'error' then return result; end if;
    return result || jsonb_build_object(
      'photoRequired', org.require_punch_photo and not coalesce(s.photo_exempt, false),
      'photoAgreed', s.photo_agreed_at is not null, 'phoneStatus', phone);
  end if;

  -- A repeat of a punch that was already recorded only gets its original answer.
  repeated := exists (select 1 from public.employee_punch_requests where request_id = p_request_id);
  if not repeated then
    if phone = 'unknown' then return jsonb_build_object('error','phone_unknown'); end if;
    if phone in ('needs_approval','waiting') then
      insert into public.employee_clock_security(employee_id, organization_id, pending_hash, pending_label, pending_at)
        values (pick.employee_id, org.id, device, label, clock_timestamp())
        on conflict (employee_id) do update set pending_hash = excluded.pending_hash, pending_label = excluded.pending_label,
          pending_at = case when public.employee_clock_security.pending_hash = excluded.pending_hash
            then public.employee_clock_security.pending_at else excluded.pending_at end;
      return jsonb_build_object('error','phone_not_approved');
    end if;
    needs_photo := org.require_punch_photo and not coalesce(s.photo_exempt, false) and p_punch_type in ('clock_in','clock_out');
    if needs_photo and s.photo_agreed_at is null then return jsonb_build_object('error','photo_agreement_required'); end if;
    if needs_photo and not (coalesce(p_context->>'photoUploaded','') = 'true' and exists (
        select 1 from public.punch_photos f where f.request_id = p_request_id and f.employee_id = pick.employee_id and f.punch_id is null)) then
      return jsonb_build_object('error','photo_required');
    end if;
  end if;

  result := tymrak_private.record_location_punch(p_auth_user_id, p_punch_type, p_request_id, p_expected_last_id,
    p_location, pick.employee_id, p_context - 'deviceHash' - 'deviceLabel' - 'photoUploaded');
  if not repeated and result->>'success' = 'true' then
    if needs_photo then
      update public.punch_photos set punch_id = (result->'punch'->>'id')::bigint
        where request_id = p_request_id and employee_id = pick.employee_id;
    end if;
    if phone = 'new' then
      insert into public.employee_clock_security(employee_id, organization_id, device_hash, device_label, device_registered_at)
        values (pick.employee_id, org.id, device, label, clock_timestamp())
        on conflict (employee_id) do update set device_hash = excluded.device_hash, device_label = excluded.device_label,
          device_registered_at = excluded.device_registered_at, pending_hash = null, pending_label = null, pending_at = null;
      insert into public.clock_security_events(organization_id, employee_id, action, detail)
        values (org.id, pick.employee_id, 'phone_registered', label);
    end if;
  end if;
  return result;
end $function$;

-- The employee's own choice about clock photos.
create function public.set_photo_agreement(p_auth_user_id uuid, p_agree boolean, p_version text, p_employee_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $function$
declare pick record; org uuid;
begin
  if p_agree is null then return jsonb_build_object('error','invalid_request'); end if;
  select * into pick from tymrak_private.employee_for_account(p_auth_user_id, p_employee_id);
  if pick.error is not null then return jsonb_build_object('error', pick.error); end if;
  select e.organization_id into org from public.employees e where e.id = pick.employee_id;
  insert into public.employee_clock_security(employee_id, organization_id, photo_agreed_at, photo_agreement_version, photo_withdrawn_at)
    values (pick.employee_id, org, case when p_agree then clock_timestamp() end, left(p_version, 40), case when not p_agree then clock_timestamp() end)
    on conflict (employee_id) do update set photo_agreed_at = excluded.photo_agreed_at,
      photo_agreement_version = excluded.photo_agreement_version, photo_withdrawn_at = excluded.photo_withdrawn_at;
  insert into public.clock_security_events(organization_id, employee_id, actor, action, detail)
    values (org, pick.employee_id, p_auth_user_id, case when p_agree then 'photo_agreed' else 'photo_withdrawn' end, left(p_version, 40));
  return jsonb_build_object('success', true);
end $function$;

-- Manager actions on one employee. Managers only reach people they manage, and not themselves.
create function public.manage_clock_security(p_manager_id uuid, p_organization_id uuid, p_employee_id uuid, p_action text)
returns jsonb language plpgsql security definer set search_path = '' as $function$
declare manager_role text; employee public.employees%rowtype; s public.employee_clock_security%rowtype;
begin
  if p_action is null or p_action not in ('approve_phone','decline_phone','reset_phone','exempt_photo','require_photo') then
    return jsonb_build_object('error','invalid_request'); end if;
  select r.role into manager_role from public.user_roles r join public.organizations o on o.id = r.organization_id and o.is_active
    where r.auth_user_id = p_manager_id and r.organization_id = p_organization_id and r.role in ('manager','admin');
  if manager_role is null then return jsonb_build_object('error','manager_required'); end if;
  perform pg_advisory_xact_lock(84123001);
  select * into employee from public.employees where id = p_employee_id and organization_id = p_organization_id;
  if not found or not tymrak_private.manager_can_access_employee(p_manager_id, p_employee_id) then
    return jsonb_build_object('error','employee_not_found'); end if;
  if manager_role <> 'admin' and employee.auth_user_id = p_manager_id then return jsonb_build_object('error','own_account'); end if;
  insert into public.employee_clock_security(employee_id, organization_id) values (p_employee_id, p_organization_id) on conflict do nothing;
  select * into s from public.employee_clock_security where employee_id = p_employee_id for update;
  if p_action in ('approve_phone','decline_phone') and s.pending_hash is null then return jsonb_build_object('error','nothing_pending'); end if;
  if p_action = 'approve_phone' then
    update public.employee_clock_security set device_hash = pending_hash, device_label = pending_label, device_registered_at = clock_timestamp(),
      pending_hash = null, pending_label = null, pending_at = null where employee_id = p_employee_id;
  elsif p_action = 'decline_phone' then
    update public.employee_clock_security set pending_hash = null, pending_label = null, pending_at = null where employee_id = p_employee_id;
  elsif p_action = 'reset_phone' then
    update public.employee_clock_security set device_hash = null, device_label = null, device_registered_at = null,
      pending_hash = null, pending_label = null, pending_at = null where employee_id = p_employee_id;
  else
    update public.employee_clock_security set photo_exempt = (p_action = 'exempt_photo') where employee_id = p_employee_id;
  end if;
  insert into public.clock_security_events(organization_id, employee_id, actor, action, detail)
    values (p_organization_id, p_employee_id, p_manager_id, p_action, case when p_action in ('approve_phone','decline_phone') then s.pending_label else s.device_label end);
  return jsonb_build_object('success', true);
end $function$;

-- Company settings: the company's admins only.
create function public.set_clock_security(p_manager_id uuid, p_organization_id uuid, p_require_photo boolean, p_require_phone boolean)
returns jsonb language plpgsql security definer set search_path = '' as $function$
begin
  if p_require_photo is null or p_require_phone is null then return jsonb_build_object('error','invalid_request'); end if;
  if not exists (select 1 from public.user_roles r join public.organizations o on o.id = r.organization_id and o.is_active
    where r.auth_user_id = p_manager_id and r.organization_id = p_organization_id and r.role = 'admin') then
    return jsonb_build_object('error','admin_required'); end if;
  update public.organizations set require_punch_photo = p_require_photo, require_approved_phone = p_require_phone where id = p_organization_id;
  insert into public.clock_security_events(organization_id, actor, action, detail)
    values (p_organization_id, p_manager_id, 'settings', format('photo=%s phone=%s', p_require_photo, p_require_phone));
  return jsonb_build_object('success', true, 'requirePhoto', p_require_photo, 'requirePhone', p_require_phone);
end $function$;

-- Remembers a copied clock photo as the picture managers compare with. Returns the old file.
create function public.set_reference_photo(p_manager_id uuid, p_organization_id uuid, p_employee_id uuid, p_path text)
returns jsonb language plpgsql security definer set search_path = '' as $function$
declare old_path text;
begin
  if p_path is null or p_path not like 'reference/' || p_organization_id || '/' || p_employee_id || '/%' then
    return jsonb_build_object('error','invalid_request'); end if;
  if not exists (select 1 from public.employees where id = p_employee_id and organization_id = p_organization_id)
     or not exists (select 1 from public.user_roles where auth_user_id = p_manager_id and organization_id = p_organization_id and role in ('manager','admin'))
     or not tymrak_private.manager_can_access_employee(p_manager_id, p_employee_id) then
    return jsonb_build_object('error','employee_not_found'); end if;
  insert into public.employee_clock_security(employee_id, organization_id) values (p_employee_id, p_organization_id) on conflict do nothing;
  select reference_path into old_path from public.employee_clock_security where employee_id = p_employee_id for update;
  update public.employee_clock_security set reference_path = p_path, reference_set_at = clock_timestamp() where employee_id = p_employee_id;
  insert into public.clock_security_events(organization_id, employee_id, actor, action) values (p_organization_id, p_employee_id, p_manager_id, 'reference_photo_set');
  return jsonb_build_object('success', true, 'oldPath', old_path);
end $function$;

-- Files due for deletion: photos older than 90 days, photos whose punch was refused or removed,
-- every photo of a deleted account, and comparison pictures that are no longer needed.
create function public.punch_photos_due(p_limit integer default 500)
returns table (storage_path text) language sql stable security definer set search_path = '' as $$
  (select f.storage_path from public.punch_photos f
    where f.created_at < clock_timestamp() - interval '90 days'
       or (f.punch_id is null and f.created_at < clock_timestamp() - interval '1 day')
       or exists (select 1 from public.account_deletion_requests d where d.employee_id = f.employee_id and d.status in ('Anonymized','Completed')))
  union all
  (select s.reference_path from public.employee_clock_security s join public.employees e on e.id = s.employee_id
     join public.organizations o on o.id = s.organization_id
    where s.reference_path is not null and (e.is_active is distinct from true or e.termination_date is not null
      or s.photo_agreed_at is null or s.photo_exempt or not o.require_punch_photo))
  limit least(greatest(p_limit, 1), 1000)
$$;

create function public.punch_photos_deleted(p_paths text[]) returns void
language sql security definer set search_path = '' as $$
  delete from public.punch_photos where storage_path = any(p_paths);
  update public.employee_clock_security set reference_path = null, reference_set_at = null where reference_path = any(p_paths);
$$;

do $$ declare f regprocedure; begin
  for f in select p.oid::regprocedure from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('record_geofenced_punch','reserve_punch_photo','discard_punch_photo','set_photo_agreement',
      'manage_clock_security','set_clock_security','set_reference_photo','punch_photos_due','punch_photos_deleted') loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

commit;
