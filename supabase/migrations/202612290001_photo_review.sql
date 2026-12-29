-- Photo review: what the phone's one-person check said, and what a manager decided.
-- The check only counts faces. No one is identified and no face measurements are stored.
begin;

alter table public.punch_photos
  add column face_check text not null default 'unchecked' check (face_check in ('one','not_seen','unchecked')),
  add column review text check (review in ('ok','not_them')),
  add column reviewed_by uuid,
  add column reviewed_at timestamptz;
create index punch_photos_org_created on public.punch_photos(organization_id, created_at desc);

create function public.note_photo_check(p_request_id uuid, p_check text) returns void
language sql security definer set search_path = '' as $$
  update public.punch_photos set face_check = p_check
    where request_id = p_request_id and punch_id is null and p_check in ('one','not_seen','unchecked')
$$;

-- Managers review photos only of people they manage, and not their own (an admin may).
create function public.review_punch_photo(p_manager_id uuid, p_organization_id uuid, p_punch_id bigint, p_verdict text)
returns jsonb language plpgsql security definer set search_path = '' as $function$
declare manager_role text; photo public.punch_photos%rowtype; own boolean;
begin
  if p_verdict is null or p_verdict not in ('ok','not_them') then return jsonb_build_object('error','invalid_request'); end if;
  select r.role into manager_role from public.user_roles r join public.organizations o on o.id = r.organization_id and o.is_active
    where r.auth_user_id = p_manager_id and r.organization_id = p_organization_id and r.role in ('manager','admin');
  if manager_role is null then return jsonb_build_object('error','manager_required'); end if;
  select * into photo from public.punch_photos where punch_id = p_punch_id and organization_id = p_organization_id for update;
  if not found or not tymrak_private.manager_can_access_employee(p_manager_id, photo.employee_id) then
    return jsonb_build_object('error','photo_not_found'); end if;
  select e.auth_user_id = p_manager_id into own from public.employees e where e.id = photo.employee_id;
  if manager_role <> 'admin' and coalesce(own, false) then return jsonb_build_object('error','own_account'); end if;
  update public.punch_photos set review = p_verdict, reviewed_by = p_manager_id, reviewed_at = clock_timestamp() where request_id = photo.request_id;
  insert into public.clock_security_events(organization_id, employee_id, actor, action, detail)
    values (p_organization_id, photo.employee_id, p_manager_id, 'photo_' || p_verdict, 'punch ' || p_punch_id);
  return jsonb_build_object('success', true);
end $function$;

revoke all on function public.note_photo_check(uuid, text) from public, anon, authenticated;
revoke all on function public.review_punch_photo(uuid, uuid, bigint, text) from public, anon, authenticated;
grant execute on function public.note_photo_check(uuid, text) to service_role;
grant execute on function public.review_punch_photo(uuid, uuid, bigint, text) to service_role;

commit;
