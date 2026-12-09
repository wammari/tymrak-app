import "./_test-environment.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { companyAccess, GRACE_DAYS } from "../api/_billing.js";
import { requireManager } from "../api/_manager-auth.js";
import punch from "../api/employee-punch.js";
import timeOff from "../api/employee-time-off.js";
import { dueReminder, runTrialReminders } from "../api/billing-sync.js";
import { trialReminderEmail } from "../api/_email.js";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER = "11111111-1111-4111-8111-111111111111";
const MAIN = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-20T12:00:00Z"), T = NOW.getTime();
const day = 86400000;
const original = global.fetch;
const originalMain = process.env.TYMRAK_MAIN_ADMIN_AUTH_USER_ID;
test.afterEach(() => { global.fetch = original; process.env.TYMRAK_MAIN_ADMIN_AUTH_USER_ID = originalMain; });
function configure() { process.env.SUPABASE_URL = "https://example.supabase.co"; process.env.SUPABASE_SECRET_KEY = "sb_secret_test"; process.env.TYMRAK_MAIN_ADMIN_AUTH_USER_ID = MAIN; }
const res = () => ({ statusCode: 0, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const iso = ms => new Date(ms).toISOString();

test("access: trial running, grace for 3 days, then locked; complimentary and subscribed are never locked", () => {
  const company = { id: ORG, created_at: iso(T - 10 * day) };
  assert.equal(companyAccess(null, company, NOW).state, "ok", "day 10 of the 30-day trial");
  const ended = { status: "trialing", trial_ends_at: iso(T - 1 * day) };
  const grace = companyAccess(ended, company, NOW);
  assert.equal(grace.state, "grace"); assert.equal(grace.reason, "trial");
  assert.equal(new Date(grace.lockAt) - new Date(grace.endsAt), GRACE_DAYS * day);
  assert.equal(companyAccess({ ...ended, trial_ends_at: iso(T - 3 * day - 1000) }, company, NOW).state, "locked");
  assert.equal(companyAccess({ status: "complimentary", trial_ends_at: iso(T - 90 * day) }, company, NOW).state, "ok");
  assert.equal(companyAccess({ status: "past_due", stripe_subscription_id: "sub_1", trial_ends_at: iso(T - 90 * day) }, company, NOW).state, "ok", "a payment being retried keeps access");
  const cancelled = companyAccess({ status: "canceled", stripe_subscription_id: "sub_1", trial_ends_at: iso(T - 90 * day), current_period_end: iso(T - 4 * day) }, company, NOW);
  assert.equal(cancelled.state, "locked"); assert.equal(cancelled.reason, "cancelled");
  assert.equal(companyAccess({ status: "canceled", stripe_subscription_id: "sub_1", current_period_end: iso(T + 5 * day) }, company, NOW).state, "ok", "cancelled but the paid period isn't over");
  assert.equal(companyAccess(null, { id: ORG }, NOW).state, "ok", "unknown dates never lock a business");
});

function managerFetch({ billing, userId = USER, role = "admin" }) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    url = String(url); calls.push([url, init.method || "GET"]);
    if (url.endsWith("/auth/v1/user")) return Response.json({ id: userId, email: "a@example.com" });
    if (url.includes("/user_roles?")) return Response.json([{ role, organization_id: ORG, organization: { name: "Café", is_active: true } }]);
    if (url.includes("/organizations?id=eq.")) return Response.json([{ id: ORG, created_at: "2026-01-01T00:00:00Z" }]);
    if (url.includes("/company_billing?")) return Response.json(billing ? [billing] : []);
    if (url.endsWith("/rpc/manager_employee_scope")) return Response.json({ employeeIds: [] });
    throw new Error("unexpected " + url);
  };
  return calls;
}
const req = (method, extra = {}) => ({ method, headers: { authorization: "Bearer t", "x-tymrak-organization-id": ORG }, ...extra });
const lockedRow = { status: "trialing", trial_ends_at: "2026-02-01T00:00:00Z" };

test("a locked company's portal is read only: changes are refused, viewing and billing still work", async () => {
  configure();
  managerFetch({ billing: lockedRow });
  const blocked = await requireManager(req("POST"));
  assert.equal(blocked.ok, false); assert.equal(blocked.status, 402); assert.match(blocked.error, /read only/);
  for (const method of ["PATCH", "DELETE"]) assert.equal((await requireManager(req(method))).status, 402);
  assert.equal((await requireManager(req("GET"))).ok, true, "viewing and exporting still work");
  assert.equal((await requireManager(req("POST"), { allowWhenLocked: true })).ok, true, "billing, so an admin can subscribe");
  managerFetch({ billing: lockedRow, userId: MAIN });
  assert.equal((await requireManager(req("POST"))).ok, true, "the Tymrak Main Administrator is never blocked");
  managerFetch({ billing: { status: "active", stripe_subscription_id: "sub_1" } });
  assert.equal((await requireManager(req("POST"))).ok, true, "subscribed");
  const session = managerFetch({ billing: lockedRow });
  const withAccess = await requireManager(req("GET"), { includeAccess: true });
  assert.equal(withAccess.access.state, "locked"); assert.ok(session.some(([u]) => u.includes("company_billing")));
});

test("a billing lookup failure never blocks a business", async () => {
  configure();
  global.fetch = async url => {
    url = String(url);
    if (url.endsWith("/auth/v1/user")) return Response.json({ id: USER, email: "a@example.com" });
    if (url.includes("/user_roles?")) return Response.json([{ role: "admin", organization_id: ORG, organization: { name: "Café", is_active: true } }]);
    return new Response("down", { status: 503 });
  };
  const original = console.error; console.error = () => {};
  try { assert.equal((await requireManager(req("POST"))).ok, true); } finally { console.error = original; }
});

function employeeFetch(billing, rpcResult = { success: true }) {
  const rpc = [];
  global.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.endsWith("/auth/v1/user")) return Response.json({ id: USER });
    if (url.includes("/employees?")) return Response.json([{ organization_id: ORG }]);
    if (url.includes("/organizations?id=eq.")) return Response.json([{ id: ORG, created_at: "2026-01-01T00:00:00Z" }]);
    if (url.includes("/company_billing?")) return Response.json(billing ? [billing] : []);
    if (url.includes("/rpc/")) { rpc.push(url.split("/rpc/")[1]); return Response.json(rpcResult); }
    throw new Error("unexpected " + url);
  };
  return rpc;
}
const punchBody = punchType => ({ requestId: crypto.randomUUID(), punchType, expectedLastId: null });

test("a paused company's employees can't clock in, but can still finish a shift", async () => {
  configure();
  let rpc = employeeFetch(lockedRow);
  let r = res(); await punch({ method: "POST", headers: { authorization: "Bearer s" }, body: punchBody("clock_in") }, r);
  assert.equal(r.statusCode, 402); assert.match(r.body.error, /paused/); assert.equal(rpc.length, 0, "no punch recorded");
  for (const type of ["clock_out", "break_end"]) {
    rpc = employeeFetch(lockedRow);
    r = res(); await punch({ method: "POST", headers: { authorization: "Bearer s" }, body: punchBody(type) }, r);
    assert.equal(r.statusCode, 200, type); assert.deepEqual(rpc, ["record_geofenced_punch"]);
  }
  employeeFetch(lockedRow, { punches: [], lastPunch: null, timeZone: "America/Toronto", workDate: "2026-12-20" });
  r = res(); await punch({ method: "GET", headers: { authorization: "Bearer s" } }, r);
  assert.equal(r.statusCode, 200); assert.equal(r.body.accountPaused, true);
  employeeFetch({ status: "active", stripe_subscription_id: "sub_1" });
  r = res(); await punch({ method: "POST", headers: { authorization: "Bearer s" }, body: punchBody("clock_in") }, r);
  assert.equal(r.statusCode, 200, "subscribed companies clock in normally");
});

test("a paused company's employees can't request time off (cancelling a request still works)", async () => {
  configure();
  let rpc = employeeFetch(lockedRow);
  let r = res(); await timeOff({ method: "POST", headers: { authorization: "Bearer s" }, body: { startDate: "2027-01-10", endDate: "2027-01-11" } }, r);
  assert.equal(r.statusCode, 402); assert.equal(rpc.length, 0);
  rpc = employeeFetch(lockedRow, { success: true });
  r = res(); await timeOff({ method: "DELETE", headers: { authorization: "Bearer s" }, query: { id: "33333333-3333-4333-8333-333333333333" } }, r);
  assert.deepEqual(rpc, ["cancel_time_off"]);
});

test("trial reminders: 7 days, 1 day and the day it ends, each once", () => {
  const access = ends => companyAccess({ status: "trialing", trial_ends_at: iso(ends) }, { id: ORG }, NOW);
  assert.equal(dueReminder(access(T + 10 * day), [], NOW), null);
  assert.equal(dueReminder(access(T + 6 * day), [], NOW), "7d");
  assert.equal(dueReminder(access(T + 6 * day), ["7d"], NOW), null);
  assert.equal(dueReminder(access(T + 0.5 * day), ["7d"], NOW), "1d");
  assert.equal(dueReminder(access(T - 1 * day), ["7d", "1d"], NOW), "ended");
  assert.equal(dueReminder(access(T - 1 * day), ["ended"], NOW), null);
  assert.equal(dueReminder(access(T - 5 * day), [], NOW), null, "nothing new once locked");
  assert.equal(dueReminder(companyAccess({ status: "trialing", stripe_subscription_id: "sub_1", trial_ends_at: iso(T + 2 * day) }, { id: ORG }, NOW), [], NOW), null, "already subscribed");
  assert.equal(dueReminder(companyAccess({ status: "canceled", stripe_subscription_id: "s", current_period_end: iso(T - day) }, { id: ORG }, NOW), [], NOW), null, "they cancelled: no trial emails");
});

test("the daily job emails each company's admins (not the Main Administrator) and remembers what it sent", async () => {
  configure();
  const A = "44444444-4444-4444-8444-444444444444", B = "55555555-5555-4555-8555-555555555555", C = "66666666-6666-4666-8666-666666666666";
  const saved = [];
  global.fetch = async (url, init = {}) => {
    url = String(url);
    if (url.includes("/organizations?")) return Response.json([
      { id: A, name: "Ending Soon", created_at: iso(T - 25 * day) },
      { id: B, name: "Free Forever", created_at: iso(T - 200 * day) },
      { id: C, name: "Already Told", created_at: iso(T - 25 * day) }]);
    if (url.includes("/company_billing?") && init.method === "POST") { saved.push(JSON.parse(init.body)); return new Response(null, { status: 201 }); }
    if (url.includes("/company_billing?")) return Response.json([{ organization_id: B, status: "complimentary" }, { organization_id: C, status: "trialing", trial_ends_at: iso(T + 5 * day), trial_reminders: ["7d"] }]);
    if (url.includes("/user_roles?")) return Response.json([{ auth_user_id: MAIN }, { auth_user_id: USER }]);
    if (url.includes(`/auth/v1/admin/users/${USER}`)) return Response.json({ email: "owner@ending.example" });
    throw new Error("unexpected " + url);
  };
  const sent = [];
  const summary = await runTrialReminders({ supabaseUrl: "https://example.supabase.co", secretKey: "sb_secret_test" }, { now: NOW, send: async m => sent.push(m), siteUrl: "https://app.tymrak.com" });
  assert.equal(sent.length, 1); assert.equal(sent[0].to, "owner@ending.example"); assert.match(sent[0].subject, /ends in 7 days/);
  assert.match(sent[0].text, /https:\/\/app\.tymrak\.com\/billing\.html/);
  assert.equal(saved.length, 1); assert.equal(saved[0].organization_id, A); assert.deepEqual(saved[0].trial_reminders, ["7d"]); assert.equal(saved[0].status, "trialing");
  assert.equal(summary.reminders, 1); assert.equal(summary.failed, 0);
});

test("reminder emails say when the trial ends and when TYMRAK becomes read only", () => {
  const ended = trialReminderEmail({ companyName: "Café", kind: "ended", endsAt: "2026-12-20T15:00:00Z", lockAt: "2026-12-23T15:00:00Z", siteUrl: "https://app.tymrak.com" });
  assert.match(ended.subject, /has ended: subscribe by Wednesday, December 23/);
  assert.match(ended.text, /read only/); assert.match(ended.text, /can't clock in/);
  const soon = trialReminderEmail({ companyName: "Café <b>", kind: "1d", endsAt: "2026-12-20T15:00:00Z", siteUrl: "https://app.tymrak.com" });
  assert.match(soon.subject, /ends tomorrow/); assert.doesNotMatch(soon.html, /<b>/);
});
