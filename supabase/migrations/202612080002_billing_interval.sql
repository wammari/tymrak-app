-- Monthly or yearly plan, as Stripe reports it (webhooks). Existing subscriptions are monthly.
begin;
alter table public.company_billing add column billing_interval text check (billing_interval in ('month','year'));
update public.company_billing set billing_interval = 'month' where stripe_subscription_id is not null;
commit;
