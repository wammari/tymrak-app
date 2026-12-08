import crypto from "node:crypto";
import { getSupabaseConfiguration } from "./_manager-auth.js";
import { activeEmployeeCount, db, saveBilling, stripe } from "./_billing.js";

// Once a day (vercel.json): sets each subscription's quantity to the company's active employees.
// The new count applies from the next monthly invoice (no mid-month charges or credits).
function authorized(req, secret) {
  if (!secret || secret.length < 16) return false;
  const given = Buffer.from(String(req.headers?.authorization || "")), expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}
export async function syncEmployeeCounts(configuration, { stripeApi = stripe } = {}) {
  const rows = await db(configuration, "company_billing?stripe_subscription_id=not.is.null&status=in.(trialing,active,past_due)&select=organization_id,stripe_subscription_id,stripe_item_id,billed_employees");
  const summary = { subscriptions: rows.length, changed: 0, failed: 0 };
  for (const row of rows) {
    try {
      const employees = Math.max(1, await activeEmployeeCount(configuration, row.organization_id));
      if (employees === row.billed_employees || !row.stripe_item_id) continue;
      await stripeApi(`subscription_items/${row.stripe_item_id}`, { method: "POST", body: { quantity: employees, proration_behavior: "none" } });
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
