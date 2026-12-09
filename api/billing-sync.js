import crypto from "node:crypto";
import { getSupabaseConfiguration } from "./_manager-auth.js";
import { activeEmployeeCount, companyAccess, db, saveBilling, stripe } from "./_billing.js";
import { databaseHeaders } from "./_employee-management.js";
import { sendEmail, trialReminderEmail } from "./_email.js";
import { getSiteUrl } from "./_deployment-config.js";

// Once a day (vercel.json): sets each subscription's quantity to the company's active employees.
//   Monthly, and any plan still in its free trial: the new count applies from the next bill
//   (no mid-period charges or credits).
//   Yearly (after the trial): added employees are charged right away for the rest of the year;
//   fewer employees lower the price at renewal (applied in the last 2 days before it, no refunds).
function authorized(req, secret) {
  if (!secret || secret.length < 16) return false;
  const given = Buffer.from(String(req.headers?.authorization || "")), expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
export function quantityChange(row, employees, now = new Date()) {
  if (employees === row.billed_employees) return null;
  const yearly = row.billing_interval === "year" && row.status !== "trialing";
  if (!yearly) return { quantity: employees, proration_behavior: "none" };
  if (row.billed_employees === null || row.billed_employees === undefined || employees > row.billed_employees) return { quantity: employees, proration_behavior: "always_invoice" };
  const renewal = row.current_period_end ? new Date(row.current_period_end) : null;
  if (renewal && renewal - now <= 2 * 86400000) return { quantity: employees, proration_behavior: "none" };
  return null; // fewer employees mid-year: wait for renewal
}
export async function syncEmployeeCounts(configuration, { stripeApi = stripe, now = new Date() } = {}) {
  const rows = await db(configuration, "company_billing?stripe_subscription_id=not.is.null&status=in.(trialing,active,past_due)&select=organization_id,status,stripe_subscription_id,stripe_item_id,billed_employees,billing_interval,current_period_end");
  const summary = { subscriptions: rows.length, changed: 0, failed: 0 };
  for (const row of rows) {
    try {
      if (!row.stripe_item_id) continue;
      const employees = Math.max(1, await activeEmployeeCount(configuration, row.organization_id));
      const change = quantityChange(row, employees, now);
      if (!change) continue;
      await stripeApi(`subscription_items/${row.stripe_item_id}`, { method: "POST", body: change });
      await saveBilling(configuration, row.organization_id, { billed_employees: employees });
      summary.changed++;
    } catch (error) { summary.failed++; console.error("Billing sync failed", { organizationId: row.organization_id, message: error?.message }); }
  }
  return summary;
}
// Free-trial reminders to each company's admins: 7 days before, 1 day before, and on the day
// the trial ends (with the date TYMRAK becomes read only). Each is sent once; complimentary and
// subscribed companies get none. The Tymrak Main Administrator isn't emailed.
export function dueReminder(access, sent = [], now = new Date()) {
  if (access.reason !== "trial" || !access.endsAt || access.state === "locked") return null;
  const left = (new Date(access.endsAt) - now) / 86400000;
  if (access.state === "grace") return sent.includes("ended") ? null : "ended";
  if (left <= 1) return sent.includes("1d") ? null : "1d";
  if (left <= 7) return sent.includes("7d") || sent.includes("1d") ? null : "7d";
  return null;
}
export async function runTrialReminders(configuration, { now = new Date(), send = sendEmail, siteUrl = getSiteUrl() } = {}) {
  const summary = { companies: 0, reminders: 0, emails: 0, failed: 0 };
  const mainAdmin = process.env.TYMRAK_MAIN_ADMIN_AUTH_USER_ID;
  const [companies, rows] = await Promise.all([
    db(configuration, "organizations?is_active=eq.true&select=id,name,created_at"),
    db(configuration, "company_billing?select=organization_id,status,stripe_subscription_id,trial_ends_at,current_period_end,trial_reminders")
  ]);
  const byOrg = new Map(rows.map(r => [r.organization_id, r]));
  for (const company of companies) {
    summary.companies++;
    try {
      const row = byOrg.get(company.id);
      const access = companyAccess(row, company, now);
      const kind = dueReminder(access, row?.trial_reminders || [], now);
      if (!kind) continue;
      const admins = await db(configuration, `user_roles?organization_id=eq.${company.id}&role=eq.admin&select=auth_user_id`);
      const emails = [];
      for (const { auth_user_id: id } of admins) {
        if (!id || id === mainAdmin) continue;
        const response = await fetch(`${configuration.supabaseUrl}/auth/v1/admin/users/${encodeURIComponent(id)}`, { headers: databaseHeaders(configuration.secretKey) });
        const user = response.ok ? await response.json() : null;
        if (typeof user?.email === "string" && user.email.includes("@")) emails.push(user.email);
      }
      const message = trialReminderEmail({ companyName: company.name, kind, endsAt: access.endsAt, lockAt: access.lockAt, siteUrl });
      for (const to of emails) { try { await send({ to, ...message }); summary.emails++; } catch (error) { console.error("Trial reminder email failed", { organizationId: company.id, message: error?.message }); } }
      // Remembered even when the company has no admin to email, so it isn't retried every day.
      await saveBilling(configuration, company.id, { trial_reminders: [...new Set([...(row?.trial_reminders || []), kind, ...(kind === "1d" ? ["7d"] : kind === "ended" ? ["7d", "1d"] : [])])],
        ...(row ? {} : { status: "trialing", trial_ends_at: access.endsAt }) });
      summary.reminders++;
    } catch (error) { summary.failed++; console.error("Trial reminder failed", { organizationId: company.id, message: error?.message }); }
  }
  return summary;
}
export default async function handler(req, res) {
  if (!authorized(req, process.env.CRON_SECRET)) return res.status(401).json({ error: "Unauthorized" });
  const configuration = getSupabaseConfiguration();
  if (!configuration) return res.status(503).json({ error: "Unavailable" });
  const reminders = await runTrialReminders(configuration).catch(error => { console.error("Trial reminders failed", { message: error?.message }); return { failed: true }; });
  if (!process.env.STRIPE_SECRET_KEY) return res.status(200).json({ skipped: "Stripe not configured", reminders });
  return res.status(200).json({ ...(await syncEmployeeCounts(configuration)), reminders });
}
