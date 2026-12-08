import crypto from "node:crypto";
import { getSupabaseConfiguration } from "./_manager-auth.js";
import { activeEmployeeCount, db, saveBilling, stripe } from "./_billing.js";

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
export default async function handler(req, res) {
  if (!authorized(req, process.env.CRON_SECRET)) return res.status(401).json({ error: "Unauthorized" });
  if (!process.env.STRIPE_SECRET_KEY) return res.status(200).json({ skipped: "Stripe not configured" });
  const configuration = getSupabaseConfiguration();
  if (!configuration) return res.status(503).json({ error: "Unavailable" });
  return res.status(200).json(await syncEmployeeCounts(configuration));
}
