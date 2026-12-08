import crypto from "node:crypto";
import { databaseHeaders } from "./_employee-management.js";

// TYMRAK pricing (CAD per month, before tax), by active employees:
//   1-5: $19.99 · 6-10: $24.99 · from the 11th employee: +$2.50 each.
// In Stripe this is one "graduated" price; the subscription quantity is the employee count.
export const PRICE_LOOKUP_KEY = "tymrak_monthly_cad_v1";
export const TRIAL_DAYS = 14;
export function monthlyPriceCents(employees) {
  const n = Math.max(1, Math.floor(Number(employees) || 0));
  if (n <= 5) return 1999;
  if (n <= 10) return 2499;
  return 2499 + 250 * (n - 10);
}
export const dollars = cents => `$${(cents / 100).toFixed(2)}`;

// --- Stripe REST (form-encoded) without an SDK.
function form(value, prefix = "", out = new URLSearchParams()) {
  if (value === undefined || value === null) return out;
  if (typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) form(v, prefix ? `${prefix}[${k}]` : k, out);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => form(v, `${prefix}[${i}]`, out));
  } else out.append(prefix, String(value));
  return out;
}
export async function stripe(path, { method = "GET", body, key = process.env.STRIPE_SECRET_KEY, idempotencyKey } = {}) {
  if (!key) throw new Error("Stripe is not configured");
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}) },
    ...(body ? { body: form(body).toString() } : {})
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error?.message || `Stripe request failed (${response.status})`);
    error.status = response.status; error.stripeCode = data?.error?.code;
    throw error;
  }
  return data;
}

// The TYMRAK price, created in Stripe the first time it's needed (found by its lookup key after that).
export async function tymrakPrice(key) {
  const found = await stripe(`prices?lookup_keys[]=${PRICE_LOOKUP_KEY}&active=true&limit=1`, { key });
  if (found.data?.[0]) return found.data[0].id;
  const created = await stripe("prices", { method: "POST", key, idempotencyKey: `create-${PRICE_LOOKUP_KEY}`, body: {
    currency: "cad", lookup_key: PRICE_LOOKUP_KEY, nickname: "TYMRAK monthly (by active employees)",
    recurring: { interval: "month", usage_type: "licensed" }, billing_scheme: "tiered", tiers_mode: "graduated", tax_behavior: "exclusive",
    tiers: [{ up_to: 5, flat_amount: 1999, unit_amount: 0 }, { up_to: 10, flat_amount: 500, unit_amount: 0 }, { up_to: "inf", unit_amount: 250 }],
    product_data: { name: "TYMRAK", statement_descriptor: "TYMRAK" }
  } });
  return created.id;
}

// The billing portal TYMRAK opens for admins: card, billing details, invoices, and cancelling
// at the end of the paid month. Plan and quantity changes stay off: the employee count sets
// the quantity. Created once (found again by its metadata).
export const PORTAL_TAG = "tymrak_portal_v1";
export async function tymrakPortalConfiguration(key, returnUrl) {
  const found = await stripe("billing_portal/configurations?active=true&limit=100", { key });
  const existing = (found.data || []).find(c => c.metadata?.tymrak === PORTAL_TAG);
  if (existing) return existing.id;
  const created = await stripe("billing_portal/configurations", { method: "POST", key, idempotencyKey: `create-${PORTAL_TAG}`, body: {
    business_profile: { headline: "Manage your TYMRAK subscription" },
    default_return_url: returnUrl,
    features: {
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      customer_update: { enabled: true, allowed_updates: ["email", "address", "name"] },
      subscription_cancel: { enabled: true, mode: "at_period_end", cancellation_reason: { enabled: true, options: ["too_expensive", "missing_features", "switched_service", "unused", "other"] } },
      subscription_update: { enabled: false }
    },
    metadata: { tymrak: PORTAL_TAG }
  } });
  return created.id;
}

// --- Webhook signatures (Stripe-Signature: t=...,v1=...).
export function verifyStripeSignature(rawBody, header, secret, now = Date.now(), toleranceSeconds = 300) {
  if (!secret || typeof header !== "string") return false;
  const parts = Object.fromEntries(header.split(",").map(p => p.split("=")).filter(p => p.length === 2).map(([k, v]) => [k.trim(), v.trim()]));
  const signatures = header.split(",").map(p => p.trim()).filter(p => p.startsWith("v1=")).map(p => p.slice(3));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !signatures.length || Math.abs(now / 1000 - t) > toleranceSeconds) return false;
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex"));
  return signatures.some(sig => { const given = Buffer.from(sig); return given.length === expected.length && crypto.timingSafeEqual(given, expected); });
}

// --- Company billing state.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = value => typeof value === "string" && UUID.test(value);
export async function db(configuration, path, init = {}) {
  const response = await fetch(`${configuration.supabaseUrl}/rest/v1/${path}`, { ...init,
    headers: { ...databaseHeaders(configuration.secretKey), "Content-Type": "application/json", ...(init.headers || {}) } });
  if (!response.ok) throw new Error(`Billing database request failed (${path.split("?")[0]}, ${response.status})`);
  return response.status === 204 ? null : response.json().catch(() => null);
}
export async function activeEmployeeCount(configuration, organizationId) {
  const rows = await db(configuration, `employees?organization_id=eq.${organizationId}&is_active=eq.true&select=id`);
  return rows.length;
}
export async function saveBilling(configuration, organizationId, fields) {
  await db(configuration, "company_billing?on_conflict=organization_id", { method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ organization_id: organizationId, ...fields, updated_at: new Date().toISOString() }) });
}

// What the admin sees: plan, price, trial and whether action is needed.
export function billingSummary(row, company, employees, now = new Date()) {
  const trialEnds = row?.trial_ends_at ? new Date(row.trial_ends_at) : new Date(new Date(company.created_at).getTime() + TRIAL_DAYS * 86400000);
  const status = row?.status || "trialing";
  const subscribed = Boolean(row?.stripe_subscription_id) && status !== "canceled";
  const trialDaysLeft = Math.max(0, Math.ceil((trialEnds - now) / 86400000));
  const needsAction = status === "complimentary" ? false
    : subscribed ? ["past_due", "unpaid", "incomplete"].includes(status)
    : trialDaysLeft <= 3;
  return { status, subscribed, complimentary: status === "complimentary", trialEndsAt: trialEnds.toISOString(), trialDaysLeft,
    trialOver: !subscribed && status !== "complimentary" && trialEnds <= now, employees, monthlyCents: monthlyPriceCents(employees),
    currentPeriodEnd: row?.current_period_end || null, cancelAtPeriodEnd: Boolean(row?.cancel_at_period_end), needsAction };
}

// Stripe subscription -> stored fields.
const STATUS = { trialing: "trialing", active: "active", past_due: "past_due", unpaid: "unpaid", incomplete: "incomplete",
  incomplete_expired: "canceled", canceled: "canceled", paused: "past_due" };
export function subscriptionFields(subscription) {
  const item = subscription.items?.data?.[0];
  const end = subscription.current_period_end ?? item?.current_period_end;
  return {
    status: STATUS[subscription.status] || "incomplete",
    stripe_subscription_id: subscription.id,
    stripe_customer_id: typeof subscription.customer === "string" ? subscription.customer : subscription.customer?.id,
    stripe_item_id: item?.id || null,
    billed_employees: Number.isFinite(item?.quantity) ? item.quantity : null,
    // A cancelled subscription keeps running until it ends. Stripe's flexible billing records
    // that as an end date (cancel_at) rather than the older cancel_at_period_end flag, so
    // accept either, and show the end date as the date access stops.
    current_period_end: (subscription.cancel_at || end) ? new Date((subscription.cancel_at || end) * 1000).toISOString() : null,
    cancel_at_period_end: Boolean(subscription.cancel_at_period_end || subscription.cancel_at),
    ...(subscription.trial_end ? { trial_ends_at: new Date(subscription.trial_end * 1000).toISOString() } : {})
  };
}
