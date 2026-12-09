-- Subscriptions (Stripe). One row per company: its trial, Stripe customer and subscription,
-- and the subscription's state as Stripe last reported it (webhooks). Service-only: the
-- server reads and writes it; nobody signed in can touch it directly.
-- Companies without a row are on their 14-day trial from the day they were created.
-- Companies that exist today are marked complimentary (no charge) until the Main
-- Administrator decides otherwise.
begin;
create table public.company_billing (
  organization_id uuid primary key references public.organizations(id),
  status text not null default 'trialing'
    check (status in ('trialing','active','past_due','unpaid','incomplete','canceled','complimentary')),
  trial_ends_at timestamptz,
  stripe_customer_id text unique,
  stripe_subscription_id text unique,
  stripe_item_id text,
  billed_employees integer check (billed_employees is null or billed_employees >= 0),
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  updated_at timestamptz not null default now()
);
-- Stripe can send the same event more than once: each is handled once.
create table public.stripe_events (
  id text primary key,
  type text not null,
  received_at timestamptz not null default now()
);
alter table public.company_billing enable row level security;
alter table public.stripe_events enable row level security;
revoke all on public.company_billing, public.stripe_events from public, anon, authenticated;

insert into public.company_billing(organization_id, status)
  select id, 'complimentary' from public.organizations;
commit;
