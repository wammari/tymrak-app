-- The server (service_role) reads and writes company billing and records Stripe events.
-- This project doesn't give new tables to service_role by default, so grant it explicitly.
-- Signed-in users (anon, authenticated) still have no access.
begin;
grant select, insert, update on public.company_billing to service_role;
grant select, insert on public.stripe_events to service_role;
commit;
