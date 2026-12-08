-- Optional assisted setup: TYMRAK sets the company up (employees, workplaces, QuickBooks,
-- training). $99 one time, sent as a Stripe invoice; included free with yearly plans.
begin;
alter table public.company_billing
  add column setup_status text check (setup_status in ('invoiced','paid','included')),
  add column setup_requested_at timestamptz,
  add column setup_invoice_id text,
  add column setup_invoice_url text;
commit;
