import crypto from "node:crypto";
import { databaseHeaders } from "./_employee-management.js";

// TYMRAK pricing (CAD, before tax), by active employees:
//   monthly: 1-5 $24.99 · 6-10 $29.99 · from the 11th employee +$2.50 each
//   yearly:  10x the monthly price (2 months free), paid up front
// In Stripe each is one "graduated" price; the subscription quantity is the employee count.
export const TRIAL_DAYS = 30;
export const PLANS = {
  month: { lookupKey: "tymrak_monthly_cad_v2", nickname: "TYMRAK monthly (by active employees)", factor: 1 },
  year: { lookupKey: "tymrak_yearly_cad_v1", nickname: "TYMRAK yearly (by active employees, 2 months free)", factor: 10 }
};
export const isInterval = value => value === "month" || value === "year";
export function monthlyPriceCents(employees) {
  const n = Math.max(1, Math.floor(Number(employees) || 0));
  if (n <= 5) return 2499;
  if (n <= 10) return 2999;
  return 2999 + 250 * (n - 10);
}
// Optional assisted setup: one time, sent as its own Stripe invoice (it's a service, so it
// can't go through Stripe Managed Payments' digital-only checkout). Included with yearly plans.
export const SETUP_CENTS = 9900;
export const priceCents = (employees, interval = "month") => monthlyPriceCents(employees) * PLANS[interval].factor;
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

// The TYMRAK product: one product for both plans, created once (tagged in its metadata).
// Its tax category (STRIPE_PRODUCT_TAX_CODE, default SaaS - business use) is required by
// Stripe Managed Payments; confirm the category with your accountant.
const PRODUCT_TAG = "tymrak_product";
export async function tymrakProduct(key) {
  const keys = [...Object.values(PLANS).map(p => p.lookupKey), "tymrak_monthly_cad_v1"];
  const prices = await stripe(`prices?${keys.map(k => `lookup_keys[]=${k}`).join("&")}&limit=10`, { key });
  const fromPrice = prices.data?.find(p => p.product)?.product;
  if (fromPrice) return typeof fromPrice === "string" ? fromPrice : fromPrice.id;
  const created = await stripe("products", { method: "POST", key, idempotencyKey: `create-${PRODUCT_TAG}`, body: {
    name: "TYMRAK", statement_descriptor: "TYMRAK", tax_code: process.env.STRIPE_PRODUCT_TAX_CODE || "txcd_10103001",
    metadata: { tymrak: PRODUCT_TAG } } });
  return created.id;
}

// The price for a plan, created the first time it's needed (found by its lookup key after that).
export async function tymrakPrice(key, interval = "month") {
  const plan = PLANS[interval];
  const found = await stripe(`prices?lookup_keys[]=${plan.lookupKey}&active=true&limit=1`, { key });
  if (found.data?.[0]) return found.data[0].id;
  const product = await tymrakProduct(key);
  const f = plan.factor;
  const created = await stripe("prices", { method: "POST", key, idempotencyKey: `create-${plan.lookupKey}`, body: {
    currency: "cad", product, lookup_key: plan.lookupKey, nickname: plan.nickname,
    recurring: { interval, usage_type: "licensed" }, billing_scheme: "tiered", tiers_mode: "graduated", tax_behavior: "exclusive",
    tiers: [{ up_to: 5, flat_amount: 2499 * f, unit_amount: 0 }, { up_to: 10, flat_amount: 500 * f, unit_amount: 0 }, { up_to: "inf", unit_amount: 250 * f }]
  } });
  return created.id;
}

// The billing portal TYMRAK opens for admins: card, billing details, invoices, switching
// between monthly and yearly, and cancelling at the end of the paid period. The quantity
// isn't editable there: the employee count sets it. Created once (found by its metadata).
// v3: changing plan during the free trial keeps the trial (Stripe's default ends it and
// charges at once), and yearly -> monthly waits for the end of the paid year.
export const PORTAL_TAG = "tymrak_portal_v3";
export async function tymrakPortalConfiguration(key, returnUrl) {
  const found = await stripe("billing_portal/configurations?active=true&limit=100", { key });
  const existing = (found.data || []).find(c => c.metadata?.tymrak === PORTAL_TAG);
  if (existing) return existing.id;
  const [monthly, yearly] = [await tymrakPrice(key, "month"), await tymrakPrice(key, "year")];
  const product = await tymrakProduct(key);
  const created = await stripe("billing_portal/configurations", { method: "POST", key, idempotencyKey: `create-${PORTAL_TAG}`, body: {
    business_profile: { headline: "Manage your TYMRAK subscription" },
    default_return_url: returnUrl,
    features: {
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      customer_update: { enabled: true, allowed_updates: ["email", "address", "name"] },
      subscription_cancel: { enabled: true, mode: "at_period_end", cancellation_reason: { enabled: true, options: ["too_expensive", "missing_features", "switched_service", "unused", "other"] } },
      subscription_update: { enabled: true, default_allowed_updates: ["price"], proration_behavior: "always_invoice", trial_update_behavior: "continue_trial",
        schedule_at_period_end: { conditions: [{ type: "shortening_interval" }] }, products: [{ product, prices: [monthly, yearly] }] }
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
    yearlyCents: priceCents(employees, "year"), interval: subscribed && isInterval(row?.billing_interval) ? row.billing_interval : null,
    setupCents: SETUP_CENTS, setupStatus: row?.setup_status || null, setupInvoiceUrl: row?.setup_status === "invoiced" ? row?.setup_invoice_url || null : null,
    setupIncluded: status === "complimentary" || (subscribed && row?.billing_interval === "year" && !row?.cancel_at_period_end),
    currentPeriodEnd: row?.current_period_end || null, cancelAtPeriodEnd: Boolean(row?.cancel_at_period_end), needsAction };
}

// --- Access after the free trial (or a cancelled subscription) ends.
// "ok": trial running, subscribed (including a payment being retried) or complimentary.
// "grace": ended less than GRACE_DAYS ago; everything still works, with a warning.
// "locked": read only for managers and admins (they can still view, export and subscribe);
//   employees can't clock in or request time off (they can still clock out).
export const GRACE_DAYS = 3;
export function companyAccess(row, company, now = new Date()) {
  let summary;
  try { summary = billingSummary(row, company, 0, now); } catch { return { state: "ok", endsAt: null, lockAt: null, reason: "unknown" }; }
  if (summary.complimentary || summary.subscribed) return { state: "ok", endsAt: null, lockAt: null, reason: summary.complimentary ? "complimentary" : "subscribed" };
  const cancelled = row?.status === "canceled";
  const endsAt = new Date(cancelled && row?.current_period_end ? row.current_period_end : summary.trialEndsAt);
  if (Number.isNaN(endsAt.getTime())) return { state: "ok", endsAt: null, lockAt: null, reason: "unknown" };
  const lockAt = new Date(endsAt.getTime() + GRACE_DAYS * 86400000);
  const state = now < endsAt ? "ok" : now < lockAt ? "grace" : "locked";
  return { state, endsAt: endsAt.toISOString(), lockAt: lockAt.toISOString(), reason: cancelled ? "cancelled" : "trial" };
}
export async function loadCompanyAccess(configuration, organizationId, now = new Date()) {
  const [[company], [row]] = await Promise.all([
    db(configuration, `organizations?id=eq.${organizationId}&select=id,created_at`),
    db(configuration, `company_billing?organization_id=eq.${organizationId}&select=status,stripe_subscription_id,trial_ends_at,current_period_end`)
  ]);
  if (!company) return { state: "ok", endsAt: null, lockAt: null, reason: "unknown" };
  return companyAccess(row, company, now);
}
// The company an employee login belongs to, when there is exactly one (else null: the punch
// and time-off functions already ask the employee to choose a business).
export async function employeeCompanyAccess(configuration, authUserId, employeeId = null, now = new Date()) {
  const rows = await db(configuration, `employees?auth_user_id=eq.${authUserId}&is_active=eq.true${employeeId ? `&id=eq.${employeeId}` : ""}&select=organization_id`);
  const orgs = [...new Set((rows || []).map(r => r.organization_id))];
  return orgs.length === 1 ? loadCompanyAccess(configuration, orgs[0], now) : null;
}
export const LOCKED_MANAGER_MESSAGE = "Your TYMRAK free trial has ended, so the portal is read only. You can still view and export your records. A company admin can subscribe on the Billing page to unlock everything.";
export const LOCKED_EMPLOYEE_MESSAGE = "Your employer's TYMRAK account is paused. Please contact your manager.";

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
    billing_interval: isInterval(item?.price?.recurring?.interval) ? item.price.recurring.interval : isInterval(item?.plan?.interval) ? item.plan.interval : null,
    billed_employees: Number.isFinite(item?.quantity) ? item.quantity : null,
    // A cancelled subscription keeps running until it ends. Stripe's flexible billing records
    // that as an end date (cancel_at) rather than the older cancel_at_period_end flag, so
    // accept either, and show the end date as the date access stops.
    current_period_end: (subscription.cancel_at || end) ? new Date((subscription.cancel_at || end) * 1000).toISOString() : null,
    cancel_at_period_end: Boolean(subscription.cancel_at_period_end || subscription.cancel_at),
    ...(subscription.trial_end ? { trial_ends_at: new Date(subscription.trial_end * 1000).toISOString() } : {})
  };
}
