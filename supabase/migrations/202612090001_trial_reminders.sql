-- Trial reminder emails: which ones a company has already been sent ("7d", "1d", "ended"),
-- so the daily job never sends the same reminder twice.
begin;
alter table public.company_billing
  add column trial_reminders text[] not null default '{}';
commit;
