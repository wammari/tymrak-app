import "./_test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { billingSummary, monthlyPriceCents, priceCents, subscriptionFields, verifyStripeSignature } from "../api/_billing.js";
import billing from "../api/billing.js";
import webhook, { handleStripeEvent, includeSetupWithYearly } from "../api/stripe-webhook.js";
import { quantityChange, syncEmployeeCounts } from "../api/billing-sync.js";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", USER = "33333333-3333-4333-8333-333333333333";
const env = { ...process.env }, realFetch = global.fetch;
test.afterEach(() => { global.fetch = realFetch; process.env = { ...env }; });
const res = () => ({ statusCode: 0, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
function configure() { process.env.SUPABASE_URL = "https://example.supabase.co"; process.env.SUPABASE_SECRET_KEY = "sb_secret_test"; process.env.SITE_URL = "https://app.tymrak.com"; }

test("prices follow the team size; yearly is 10 months' worth", () => {
  assert.deepEqual([0, 1, 5, 6, 10, 11, 12, 20, 40].map(monthlyPriceCents), [2499, 2499, 2499, 2999, 2999, 3249, 3499, 5499, 10499]);
  assert.deepEqual([3, 8, 12].map(n => priceCents(n, "year")), [24990, 29990, 34990]);
});

test("webhook signatures: Stripe's format, the right secret, and recent only", () => {
  const secret = "whsec_test", body = '{"id":"evt_1"}', t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  assert.equal(verifyStripeSignature(body, `t=${t},v1=${sig}`, secret), true);
  assert.equal(verifyStripeSignature(body, `t=${t},v1=bad,v1=${sig}`, secret), true, "any matching v1");
  assert.equal(verifyStripeSignature(body + " ", `t=${t},v1=${sig}`, secret), false, "body changed");
  assert.equal(verifyStripeSignature(body, `t=${t},v1=${sig}`, "whsec_other"), false);
  assert.equal(verifyStripeSignature(body, `t=${t - 600},v1=${crypto.createHmac("sha256", secret).update(`${t - 600}.${body}`).digest("hex")}`, secret), false, "too old");
  assert.equal(verifyStripeSignature(body, undefined, secret), false);assert.equal(verifyStripeSignature(body, `t=${t},v1=${sig}`, ""), false);
});

test("billing summary: trial, trial over, subscribed, failed payment, complimentary", () => {
  const now = new Date("2026-12-10T12:00:00Z"), company = { created_at: "2026-12-01T12:00:00Z" };
  const trial = billingSummary(null, company, 7, now);
  assert.equal(trial.trialDaysLeft, 21, "a one-month trial"); assert.equal(trial.monthlyCents, 2999); assert.equal(trial.yearlyCents, 29990);
  assert.equal(trial.needsAction, false); assert.equal(trial.trialOver, false); assert.equal(trial.interval, null);
  assert.equal(billingSummary(null, company, 7, new Date("2026-12-28T12:00:00Z")).needsAction, true, "3 days left");
  assert.equal(billingSummary(null, company, 7, new Date("2027-01-05T12:00:00Z")).trialOver, true);
  assert.equal(billingSummary({ status: "active", stripe_subscription_id: "s", billing_interval: "year" }, company, 7, now).interval, "year");
  const sub = billingSummary({ status: "active", stripe_subscription_id: "sub_1" }, company, 7, new Date("2027-02-01"));
  assert.equal(sub.subscribed, true); assert.equal(sub.trialOver, false); assert.equal(sub.needsAction, false);
  assert.equal(billingSummary({ status: "past_due", stripe_subscription_id: "sub_1" }, company, 7, now).needsAction, true);
  const comp = billingSummary({ status: "complimentary" }, company, 7, new Date("2030-01-01"));
  assert.equal(comp.complimentary, true); assert.equal(comp.trialOver, false); assert.equal(comp.needsAction, false);
});

test("Stripe subscriptions map to stored fields (old and new Stripe API shapes)", () => {
  const f = subscriptionFields({ id: "sub_1", customer: "cus_1", status: "incomplete_expired", cancel_at_period_end: true, trial_end: 1798000000,
    items: { data: [{ id: "si_1", quantity: 7, current_period_end: 1799000000 }] } });
  assert.deepEqual(f, { status: "canceled", stripe_subscription_id: "sub_1", stripe_customer_id: "cus_1", stripe_item_id: "si_1", billing_interval: null, billed_employees: 7,
    current_period_end: new Date(1799000000e3).toISOString(), cancel_at_period_end: true, trial_ends_at: new Date(1798000000e3).toISOString() });
  assert.equal(subscriptionFields({ id: "s", customer: { id: "c" }, status: "active", current_period_end: 1799000000, items: { data: [] } }).current_period_end, new Date(1799000000e3).toISOString());
});

// Fake Supabase (auth + REST) and Stripe for the billing endpoint.
function fakeServices({ role = "admin", billingRow = null, employees = 7, created = new Date(Date.now() - 3 * 86400000).toISOString() } = {}) {
  const calls = { stripe: [], saved: [], emails: [] };
  global.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.includes("/auth/v1/user")) return json({ id: USER, email: "owner@example.com" });
    if (url.includes("/rest/v1/user_roles")) return json([{ role, organization_id: ORG, organization: { name: "Demo", is_active: true } }]);
    if (url.includes("/rpc/manager_employee_scope")) return json({ employeeIds: [] });
    if (url.includes("/rest/v1/organizations")) return json([{ id: ORG, name: "Demo", created_at: created }]);
    if (url.includes("/rest/v1/company_billing") && init.method === "POST") { calls.saved.push(JSON.parse(init.body)); return { ok: true, status: 201, json: async () => null }; }
    if (url.includes("/rest/v1/company_billing")) return json(billingRow ? [billingRow] : []);
    if (url.includes("/rest/v1/employees")) return json(Array.from({ length: employees }, (_, i) => ({ id: String(i) })));
    if (url.startsWith("https://api.resend.com/")) { calls.emails.push(JSON.parse(init.body)); return json({ id: "email_1" }); }
    if (url.startsWith("https://api.stripe.com/v1/")) {
      const path = url.slice("https://api.stripe.com/v1/".length), body = init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null;
      calls.stripe.push({ path, method: init.method || "GET", body, auth: init.headers?.Authorization });
      if (path.startsWith("prices?")) return json({ data: [] });
      if (path === "products") return json({ id: "prod_new" });
      if (path === "prices") return json({ id: body.recurring_interval === "year" || body["recurring[interval]"] === "year" ? "price_year" : "price_new" });
      if (path === "customers") return json({ id: "cus_new" });
      if (path === "checkout/sessions") return json({ url: "https://checkout.stripe.com/c/pay/cs_test" });
      if (path.startsWith("billing_portal/configurations?")) return json({ data: [{ id: "bpc_other", metadata: {} }] });
      if (path === "billing_portal/configurations") return json({ id: "bpc_tymrak" });
      if (path === "billing_portal/sessions") return json({ url: "https://billing.stripe.com/p/session/test" });
      if (path === "invoices") return json({ id: "in_setup" });
      if (path === "invoiceitems") return json({ id: "ii_setup" });
      if (path === "invoices/in_setup/finalize") return json({ id: "in_setup" });
      if (path === "invoices/in_setup/send") return json({ id: "in_setup", hosted_invoice_url: "https://invoice.stripe.com/i/test" });
    }
    throw new Error("unexpected " + url);
  };
  return calls;
}
const call = async (method, body) => { const r = res(); await billing({ method, body, headers: { authorization: "Bearer token" } }, r); return r; };

test("only company admins see or change billing", async () => {
  configure(); fakeServices({ role: "manager" });
  assert.equal((await call("GET")).statusCode, 403);
});
test("admins see their plan; subscribing opens Stripe Checkout with the remaining trial and the employee count", async () => {
  configure(); process.env.STRIPE_SECRET_KEY = "sk_test_x"; const calls = fakeServices({ employees: 12 });
  const status = await call("GET");
  assert.equal(status.statusCode, 200); assert.equal(status.body.employees, 12); assert.equal(status.body.monthlyCents, 3499); assert.equal(status.body.yearlyCents, 34990);
  assert.equal(status.body.status, "trialing"); assert.equal(status.body.trialDaysLeft, 27, "one-month trial");
  const r = await call("POST", { action: "checkout" });
  assert.equal(r.statusCode, 200); assert.equal(r.body.url, "https://checkout.stripe.com/c/pay/cs_test");
  const price = calls.stripe.find(c => c.path === "prices");
  assert.equal(price.body["tiers[0][flat_amount]"], "2499"); assert.equal(price.body["tiers[1][flat_amount]"], "500"); assert.equal(price.body["tiers[2][unit_amount]"], "250"); assert.equal(price.body.currency, "cad");
  assert.equal(price.body.product, "prod_new"); assert.equal(price.body.lookup_key, "tymrak_monthly_cad_v2");
  const product = calls.stripe.find(c => c.path === "products").body;
  assert.equal(product.name, "TYMRAK"); assert.equal(product.tax_code, "txcd_10103001", "tax category needed by Managed Payments");
  const session = calls.stripe.find(c => c.path === "checkout/sessions").body;
  assert.equal(session.mode, "subscription"); assert.equal(session.customer, "cus_new"); assert.equal(session.client_reference_id, ORG);
  assert.equal(session["line_items[0][price]"], "price_new"); assert.equal(session["line_items[0][quantity]"], "12");
  assert.ok(Number(session["subscription_data[trial_end]"]) > Date.now() / 1000 + 10 * 86400, "rest of the trial is kept");
  assert.equal(session.success_url, "https://app.tymrak.com/billing.html?subscribed=1");
  assert.equal(session["subscription_data[billing_mode][type]"], "flexible");
  assert.ok(calls.stripe.every(c => c.auth === "Bearer sk_test_x"));
  assert.equal(calls.saved[0].stripe_customer_id, "cus_new");
});
test("complimentary companies have nothing to pay; without Stripe keys nothing is attempted", async () => {
  configure(); process.env.STRIPE_SECRET_KEY = "sk_test_x"; let calls = fakeServices({ billingRow: { status: "complimentary" } });
  assert.equal((await call("POST", { action: "checkout" })).statusCode, 409); assert.equal(calls.stripe.length, 0);
  delete process.env.STRIPE_SECRET_KEY; calls = fakeServices();
  const r = await call("POST", { action: "checkout" }); assert.equal(r.statusCode, 503); assert.equal(calls.stripe.length, 0);
  assert.equal((await call("GET")).body.stripeReady, false);
});
test("subscribed admins open the Stripe billing portal", async () => {
  configure(); process.env.STRIPE_SECRET_KEY = "sk_test_x"; const calls = fakeServices({ billingRow: { status: "active", stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1" } });
  assert.equal((await call("POST", { action: "checkout" })).statusCode, 409, "no second subscription");
  const r = await call("POST", { action: "portal" }); assert.equal(r.body.url, "https://billing.stripe.com/p/session/test");
  const session = calls.stripe.at(-1).body;
  assert.equal(session.customer, "cus_1"); assert.equal(session.configuration, "bpc_tymrak");
  const config = calls.stripe.find(c => c.path === "billing_portal/configurations").body;
  assert.equal(config["features[subscription_cancel][mode]"], "at_period_end", "cancelling keeps access to the end of the paid month");
  assert.equal(config["features[subscription_update][enabled]"], "true", "admins can switch between monthly and yearly");
  assert.equal(config["features[subscription_update][default_allowed_updates][0]"], "price"); assert.equal(config["features[subscription_update][default_allowed_updates][1]"], undefined, "not the quantity: the employee count sets it");
  assert.deepEqual([config["features[subscription_update][products][0][prices][0]"], config["features[subscription_update][products][0][prices][1]"]], ["price_new", "price_year"]);
  assert.equal(config["metadata[tymrak]"], "tymrak_portal_v3");
  assert.equal(config["features[subscription_update][trial_update_behavior]"], "continue_trial", "switching plan during the free trial keeps the trial");
  assert.equal(config["features[subscription_update][schedule_at_period_end][conditions][0][type]"], "shortening_interval", "yearly to monthly waits for the end of the year");
  assert.equal(config["features[payment_method_update][enabled]"], "true"); assert.equal(config["features[invoice_history][enabled]"], "true");

});

test("the webhook refuses unsigned requests and handles each event once", async () => {
  configure(); process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  const event = { id: "evt_1", type: "customer.subscription.updated", data: { object: { id: "sub_1", customer: "cus_1", status: "past_due", metadata: { organization_id: ORG }, items: { data: [{ id: "si_1", quantity: 7 }] } } } };
  const raw = JSON.stringify(event), t = Math.floor(Date.now() / 1000), sig = crypto.createHmac("sha256", "whsec_test").update(`${t}.${raw}`).digest("hex");
  const saved = [], seen = new Set();
  global.fetch = async (url, init = {}) => { url = String(url);
    if (url.includes("stripe_events?id=eq.")) return json(seen.has("evt_1") ? [{ id: "evt_1" }] : []);
    if (url.includes("stripe_events")) { seen.add(JSON.parse(init.body).id); return { ok: true, status: 201, json: async () => null }; }
    if (url.includes("company_billing") && init.method === "POST") { saved.push(JSON.parse(init.body)); return { ok: true, status: 201, json: async () => null }; }
    if (url.includes("company_billing")) return json([{ status: "active", stripe_subscription_id: "sub_1" }]);
    throw new Error("unexpected " + url); };
  const send = async signature => { const req = Readable.from([raw]); req.method = "POST"; req.headers = { "stripe-signature": signature }; const r = res(); await webhook(req, r); return r; };
  assert.equal((await send(`t=${t},v1=${"0".repeat(64)}`)).statusCode, 400); assert.equal(saved.length, 0);
  assert.equal((await send(`t=${t},v1=${sig}`)).body.outcome, "updated"); assert.equal(saved[0].status, "past_due");
  assert.equal((await send(`t=${t},v1=${sig}`)).body.duplicate, true); assert.equal(saved.length, 1);
});
test("checkout completion links the subscription; complimentary companies and unknown events are left alone", async () => {
  configure(); const saved = [];
  global.fetch = async (url, init = {}) => { url = String(url);
    if (url.includes("company_billing") && init.method === "POST") { saved.push(JSON.parse(init.body)); return { ok: true, status: 201, json: async () => null }; }
    if (url.includes("company_billing")) return json([{ status: "complimentary" }]);
    throw new Error("unexpected " + url); };
  const stripeApi = async path => ({ id: "sub_9", customer: "cus_9", status: "trialing", trial_end: 1798000000, metadata: { organization_id: ORG }, items: { data: [{ id: "si_9", quantity: 3 }] }, path });
  assert.equal(await handleStripeEvent({ supabaseUrl: "https://example.supabase.co", secretKey: "sb_secret_test" }, { type: "checkout.session.completed", data: { object: { mode: "subscription", client_reference_id: ORG, subscription: "sub_9" } } }, { stripeApi }), "subscribed");
  assert.equal(saved[0].stripe_subscription_id, "sub_9"); assert.equal(saved[0].status, "trialing"); assert.equal(saved[0].billed_employees, 3);
  assert.equal(await handleStripeEvent({ supabaseUrl: "https://example.supabase.co", secretKey: "sb_secret_test" }, { type: "customer.subscription.updated", data: { object: { id: "sub_9", status: "active", metadata: { organization_id: ORG } } } }), "ignored");
  assert.equal(await handleStripeEvent({}, { type: "invoice.paid", data: { object: {} } }), "ignored"); assert.equal(saved.length, 1);
});
test("the daily sync bills the current number of active employees from the next invoice", async () => {
  configure(); const updates = [], saved = [];
  global.fetch = async (url, init = {}) => { url = String(url);
    if (url.includes("company_billing?stripe_subscription_id")) return json([{ organization_id: ORG, stripe_subscription_id: "sub_1", stripe_item_id: "si_1", billed_employees: 7 }, { organization_id: USER, stripe_subscription_id: "sub_2", stripe_item_id: "si_2", billed_employees: 4 }]);
    if (url.includes("employees?organization_id=eq." + ORG)) return json(Array(9).fill({}));
    if (url.includes("employees?organization_id=eq." + USER)) return json(Array(4).fill({}));
    if (url.includes("company_billing") && init.method === "POST") { saved.push(JSON.parse(init.body)); return { ok: true, status: 201, json: async () => null }; }
    throw new Error("unexpected " + url); };
  const summary = await syncEmployeeCounts({ supabaseUrl: "https://example.supabase.co", secretKey: "sb_secret_test" }, { stripeApi: async (path, opts) => updates.push({ path, ...opts.body }) });
  assert.deepEqual(summary, { subscriptions: 2, changed: 1, failed: 0 });
  assert.deepEqual(updates, [{ path: "subscription_items/si_1", quantity: 9, proration_behavior: "none" }]);
  assert.equal(saved[0].billed_employees, 9);
});
test("the employee-count sync runs daily and only for Vercel's scheduler", async () => {
  const fs = await import("node:fs");
  const config = JSON.parse(fs.readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.deepEqual(config.crons.find(c => c.path === "/api/billing-sync"), { path: "/api/billing-sync", schedule: "0 10 * * *" });
  const { default: sync } = await import("../api/billing-sync.js");
  process.env.CRON_SECRET = "a-long-cron-secret-value"; global.fetch = () => { throw new Error("no network"); };
  const r = res(); await sync({ headers: { authorization: "Bearer wrong" } }, r); assert.equal(r.statusCode, 401);
});

test("payment succeeded or failed: the subscription status is refreshed from Stripe", async () => {
  configure(); const saved = []; let row = { status: "active", stripe_subscription_id: "sub_1" };
  global.fetch = async (url, init = {}) => { url = String(url);
    if (url.includes("company_billing") && init.method === "POST") { saved.push(JSON.parse(init.body)); return { ok: true, status: 201, json: async () => null }; }
    if (url.includes("company_billing")) return json([row]);
    throw new Error("unexpected " + url); };
  const cfg = { supabaseUrl: "https://example.supabase.co", secretKey: "sb_secret_test" };
  const fetched = [];
  const stripeApi = async path => { fetched.push(path); return { id: "sub_1", customer: "cus_1", status: "past_due", metadata: { organization_id: ORG }, items: { data: [{ id: "si_1", quantity: 7 }] } }; };
  assert.equal(await handleStripeEvent(cfg, { type: "invoice.payment_failed", data: { object: { parent: { subscription_details: { subscription: "sub_1" } } } } }, { stripeApi }), "payment_failed");
  assert.equal(saved[0].status, "past_due"); assert.deepEqual(fetched, ["subscriptions/sub_1"]);
  assert.equal(await handleStripeEvent(cfg, { type: "invoice.paid", data: { object: { subscription: "sub_1" } } }, { stripeApi }), "paid", "older invoice shape");
  assert.equal(await handleStripeEvent(cfg, { type: "invoice.paid", data: { object: {} } }, { stripeApi }), "ignored", "one-off invoice, no subscription");
  row = { status: "complimentary" };
  assert.equal(await handleStripeEvent(cfg, { type: "invoice.paid", data: { object: { subscription: "sub_1" } } }, { stripeApi }), "ignored");
  assert.equal(saved.length, 2);
});

test("a cancellation shows with its end date, however Stripe records it", () => {
  const item = { id: "si_1", quantity: 1, current_period_end: 1797950059 };
  const flexible = subscriptionFields({ id: "sub_1", customer: "cus_1", status: "trialing", cancel_at: 1797950059, cancel_at_period_end: false, items: { data: [item] } });
  assert.equal(flexible.cancel_at_period_end, true); assert.equal(flexible.current_period_end, new Date(1797950059e3).toISOString());
  const classic = subscriptionFields({ id: "sub_1", customer: "cus_1", status: "active", cancel_at_period_end: true, items: { data: [item] } });
  assert.equal(classic.cancel_at_period_end, true);
  const renewed = subscriptionFields({ id: "sub_1", customer: "cus_1", status: "active", cancel_at: null, cancel_at_period_end: false, items: { data: [item] } });
  assert.equal(renewed.cancel_at_period_end, false, "un-cancelling clears it");
  const summary = billingSummary({ status: "trialing", stripe_subscription_id: "sub_1", cancel_at_period_end: true, current_period_end: flexible.current_period_end }, { created_at: "2026-12-08T00:00:00Z" }, 1, new Date("2026-12-10"));
  assert.equal(summary.subscribed, true); assert.equal(summary.cancelAtPeriodEnd, true); assert.equal(summary.currentPeriodEnd, flexible.current_period_end);
});

test("the plan (monthly or yearly) is read from the subscription's price", () => {
  const sub = interval => subscriptionFields({ id: "s", customer: "c", status: "active", items: { data: [{ id: "si", quantity: 3, price: { recurring: { interval } } }] } });
  assert.equal(sub("year").billing_interval, "year"); assert.equal(sub("month").billing_interval, "month"); assert.equal(sub("week").billing_interval, null);
});
test("employee-count changes: monthly at the next bill; yearly adds charged now, removals at renewal", () => {
  const now = new Date("2027-03-01T12:00:00Z");
  const monthly = { billing_interval: "month", status: "active", billed_employees: 7 };
  assert.deepEqual(quantityChange(monthly, 9, now), { quantity: 9, proration_behavior: "none" });
  assert.deepEqual(quantityChange(monthly, 5, now), { quantity: 5, proration_behavior: "none" });
  assert.equal(quantityChange(monthly, 7, now), null);
  const yearly = { billing_interval: "year", status: "active", billed_employees: 7, current_period_end: "2027-12-01T00:00:00Z" };
  assert.deepEqual(quantityChange(yearly, 9, now), { quantity: 9, proration_behavior: "always_invoice" }, "added employees charged for the rest of the year");
  assert.equal(quantityChange(yearly, 5, now), null, "no mid-year refunds");
  assert.deepEqual(quantityChange({ ...yearly, current_period_end: "2027-03-02T12:00:00Z" }, 5, now), { quantity: 5, proration_behavior: "none" }, "lower price from renewal");
  assert.deepEqual(quantityChange({ ...yearly, status: "trialing" }, 9, now), { quantity: 9, proration_behavior: "none" }, "nothing is charged during the trial");
});

test("subscribing yearly uses the yearly price (10x, 2 months free)", async () => {
  configure(); process.env.STRIPE_SECRET_KEY = "sk_test_x"; const calls = fakeServices({ employees: 3 });
  const r = await call("POST", { action: "checkout", interval: "year" });
  assert.equal(r.statusCode, 200);
  const price = calls.stripe.find(c => c.path === "prices").body;
  assert.equal(price["recurring[interval]"], "year"); assert.equal(price.lookup_key, "tymrak_yearly_cad_v1");
  assert.deepEqual([price["tiers[0][flat_amount]"], price["tiers[1][flat_amount]"], price["tiers[2][unit_amount]"]], ["24990", "5000", "2500"]);
  const session = calls.stripe.find(c => c.path === "checkout/sessions").body;
  assert.equal(session["line_items[0][price]"], "price_year"); assert.equal(session["subscription_data[metadata][plan]"], "year");
  assert.equal((await call("POST", { action: "checkout", interval: "week" })).statusCode, 400);
});

test("assisted setup: monthly and trial companies get a $99 Stripe invoice and TYMRAK is emailed", async () => {
  configure(); process.env.STRIPE_SECRET_KEY = "sk_test_x"; process.env.RESEND_API_KEY = "re_test"; const calls = fakeServices({ employees: 4 });
  const status = await call("GET"); assert.equal(status.body.setupCents, 9900); assert.equal(status.body.setupIncluded, false); assert.equal(status.body.setupStatus, null);
  const r = await call("POST", { action: "setup" });
  assert.equal(r.statusCode, 200); assert.deepEqual(r.body, { setupStatus: "invoiced", invoiceUrl: "https://invoice.stripe.com/i/test" });
  const invoice = calls.stripe.find(c => c.path === "invoices").body;
  assert.equal(invoice.collection_method, "send_invoice"); assert.equal(invoice.days_until_due, "7"); assert.equal(invoice["metadata[tymrak]"], "assisted_setup"); assert.equal(invoice["metadata[organization_id]"], ORG);
  const item = calls.stripe.find(c => c.path === "invoiceitems").body;
  assert.equal(item.amount, "9900"); assert.equal(item.currency, "cad"); assert.equal(item.invoice, "in_setup");
  assert.equal(invoice["managed_payments[enabled]"], undefined, "not accepted on invoices by this account's API version");
  assert.ok(calls.stripe.some(c => c.path === "invoices/in_setup/finalize")); assert.ok(calls.stripe.some(c => c.path === "invoices/in_setup/send"));
  const saved = calls.saved.at(-1); assert.equal(saved.setup_status, "invoiced"); assert.equal(saved.setup_invoice_id, "in_setup");
  assert.equal(calls.emails[0].to[0], "info@tymrak.com"); assert.match(calls.emails[0].subject, /Assisted setup requested: Demo/); assert.equal(calls.emails[0].reply_to, "owner@example.com");
});
test("assisted setup is included for yearly and complimentary companies (no invoice), and requested once", async () => {
  configure(); process.env.STRIPE_SECRET_KEY = "sk_test_x"; process.env.RESEND_API_KEY = "re_test";
  for (const billingRow of [{ status: "active", stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", billing_interval: "year" }, { status: "complimentary" }]) {
    const calls = fakeServices({ billingRow });
    assert.equal((await call("GET")).body.setupIncluded, true);
    const r = await call("POST", { action: "setup" });
    assert.equal(r.body.setupStatus, "included"); assert.equal(calls.stripe.length, 0, "no invoice"); assert.equal(calls.saved.at(-1).setup_status, "included");
    assert.match(calls.emails[0].text, /Included with their yearly plan/);
  }
  fakeServices({ billingRow: { status: "trialing", setup_status: "invoiced", setup_invoice_url: "https://invoice.stripe.com/i/x" } });
  assert.equal((await call("POST", { action: "setup" })).statusCode, 409);
  assert.equal((await call("GET")).body.setupInvoiceUrl, "https://invoice.stripe.com/i/x");
  const monthlyCancelled = fakeServices({ billingRow: { status: "active", stripe_subscription_id: "s", billing_interval: "year", cancel_at_period_end: true } });
  assert.equal((await call("GET")).body.setupIncluded, false, "a cancelled yearly plan doesn't include it");
});
test("a paid setup invoice is recorded", async () => {
  configure(); const saved = [];
  global.fetch = async (url, init = {}) => { if (String(url).includes("company_billing") && init.method === "POST") { saved.push(JSON.parse(init.body)); return { ok: true, status: 201, json: async () => null }; } throw new Error("unexpected " + url); };
  const out = await handleStripeEvent({ supabaseUrl: "https://example.supabase.co", secretKey: "sb_secret_test" }, { type: "invoice.paid", data: { object: { metadata: { tymrak: "assisted_setup", organization_id: ORG } } } });
  assert.equal(out, "setup_paid"); assert.equal(saved[0].setup_status, "paid");
});
test("moving to yearly cancels an unpaid setup invoice, or asks for a refund if it was paid", async () => {
  configure(); const cfg = { supabaseUrl: "https://example.supabase.co", secretKey: "sb_secret_test" };
  const run = async (row, invoiceStatus, fields = { billing_interval: "year", status: "trialing", cancel_at_period_end: false }) => {
    const saved = [], calls = [], emails = [];
    global.fetch = async (url, init = {}) => { url = String(url);
      if (url.includes("company_billing") && init.method === "POST") { saved.push(JSON.parse(init.body)); return { ok: true, status: 201, json: async () => null }; }
      if (url.includes("company_billing")) return json([row]);
      throw new Error("unexpected " + url); };
    const stripeApi = async (path, opts = {}) => { calls.push([path, opts.method || "GET"]); return { status: invoiceStatus }; };
    const out = await includeSetupWithYearly(cfg, ORG, fields, { stripeApi, send: async m => emails.push(m) });
    return { out, saved, calls, emails };
  };
  let r = await run({ setup_status: "invoiced", setup_invoice_id: "in_1" }, "open");
  assert.equal(r.out, "setup_invoice_cancelled"); assert.deepEqual(r.calls[1], ["invoices/in_1/void", "POST"]);
  assert.equal(r.saved[0].setup_status, "included"); assert.equal(r.saved[0].setup_invoice_url, null);
  r = await run({ setup_status: "invoiced", setup_invoice_id: "in_1" }, "draft");
  assert.deepEqual(r.calls[1], ["invoices/in_1", "DELETE"]);
  r = await run({ setup_status: "paid", setup_invoice_id: "in_1" }, "paid");
  assert.equal(r.out, "setup_refund_needed"); assert.equal(r.emails[0].to, "info@tymrak.com"); assert.match(r.emails[0].text, /in_1/); assert.equal(r.saved[0].setup_status, "included");
  r = await run({ setup_status: "included", setup_invoice_id: null }, "open"); assert.equal(r.out, null); assert.equal(r.calls.length, 0);
  r = await run({ setup_status: "invoiced", setup_invoice_id: "in_1" }, "open", { billing_interval: "month", status: "trialing" }); assert.equal(r.out, null); assert.equal(r.calls.length, 0, "monthly keeps the invoice");
  r = await run({ setup_status: "invoiced", setup_invoice_id: "in_1" }, "open", { billing_interval: "year", status: "trialing", cancel_at_period_end: true }); assert.equal(r.out, null, "a cancelled yearly plan keeps the invoice");
  r = await run({ setup_status: "invoiced", setup_invoice_id: "in_1" }, "void"); assert.equal(r.out, null);
});
