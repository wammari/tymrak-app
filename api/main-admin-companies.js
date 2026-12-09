import { getBearerToken, getSupabaseConfiguration } from "./_manager-auth.js";
import { databaseHeaders } from "./_employee-management.js";
import { normalizePaySchedule, normalizePayTimeline, payTimelineSummary, scheduleChangeProblem } from "../pay-periods.js";
import { todayKey } from "./_pay-schedule.js";
import { billingSummary, priceCents } from "./_billing.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCHEDULE_FIELDS = "pay_frequency,pay_period_anchor,pay_schedule_changes(id,pay_frequency,pay_period_anchor,effective_from)";

export default async function handler(req, res) {
  if (!["GET", "POST", "PATCH", "DELETE"].includes(req.method)) {
    res.setHeader("Allow", "GET, POST, PATCH, DELETE");
    return res.status(405).json({ error: "Method not allowed" });
  }
  const configuration = getSupabaseConfiguration();
  const designatedId = process.env.TYMRAK_MAIN_ADMIN_AUTH_USER_ID;
  const token = getBearerToken(req);
  if (!configuration || !UUID.test(designatedId || "")) {
    return res.status(503).json({ error: "Main Administrator provisioning is not configured" });
  }
  if (!token) return res.status(401).json({ error: "Authentication required" });
  const { supabaseUrl, secretKey, publishableKey } = configuration;
  const identity = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: publishableKey, Authorization: `Bearer ${token}` }
  });
  if (!identity.ok) return res.status(401).json({ error: "Invalid or expired session" });
  const user = await identity.json();
  if (user.id !== designatedId) return res.status(403).json({ error: "Main Administrator access required" });

  const headers = databaseHeaders(secretKey);
  const memberships = await fetch(
    `${supabaseUrl}/rest/v1/user_roles?auth_user_id=eq.${encodeURIComponent(user.id)}&role=eq.admin&select=organization_id&limit=1`,
    { headers }
  );
  if (!memberships.ok) return res.status(502).json({ error: "Administrator verification unavailable" });
  const assigned = await memberships.json();
  if (!Array.isArray(assigned) || !assigned.length) return res.status(403).json({ error: "Administrator membership required" });
  const activeMembership = await fetch(`${supabaseUrl}/rest/v1/organizations?id=eq.${encodeURIComponent(assigned[0].organization_id)}&is_active=eq.true&select=id&limit=1`, { headers });
  if (!activeMembership.ok) return res.status(502).json({ error: "Administrator membership verification unavailable" });
  if (!(await activeMembership.json()).length) return res.status(403).json({ error: "Active administrator membership required" });

  if (req.method === "GET" && req.query?.view === "billing") return subscriptionsOverview(res, { supabaseUrl, headers });
  if (req.method === "GET") {
    const response = await fetch(`${supabaseUrl}/rest/v1/organizations?select=id,name,company_code,is_active,created_at,require_workplace_location,${SCHEDULE_FIELDS}&order=name.asc`, { headers });
    if (!response.ok) return res.status(502).json({ error: "Unable to list companies" });
    const today = todayKey();
    const companies = (await response.json()).map(company => {
      const { pay_schedule_changes: changes, ...rest } = company;
      return { ...rest, paySchedule: payTimelineSummary(company, today) };
    });
    return res.status(200).json({ today, companies });
  }

  if (req.method === "PATCH" && typeof req.body?.requireWorkplaceLocation === "boolean") return changeLocationRule(req, res, { supabaseUrl, headers });
  if (req.method === "PATCH") return changeSchedule(req, res, { supabaseUrl, headers, user });
  if (req.method === "DELETE") return cancelScheduleChange(req, res, { supabaseUrl, headers });

  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (name.length < 2 || name.length > 150) return res.status(400).json({ error: "Company name must be 2–150 characters" });
  // The pay schedule is chosen once, here, and is locked in the database afterwards.
  if (typeof req.body?.payFrequency !== "string" || !req.body.payFrequency) return res.status(400).json({ error: "Choose a pay schedule" });
  let schedule;
  try {
    schedule = normalizePaySchedule({ frequency: req.body.payFrequency, anchorDate: req.body.payPeriodAnchor || null });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  const duplicate = await fetch(
    `${supabaseUrl}/rest/v1/organizations?select=id&name=ilike.${encodeURIComponent(name)}&limit=1`,
    { headers }
  );
  if (!duplicate.ok) return res.status(502).json({ error: "Unable to verify company name" });
  if ((await duplicate.json()).length) return res.status(409).json({ error: "A company with this name already exists" });

  // The company and its first administrator (the Main Administrator) are saved in one
  // database transaction, so a company can never be left without an administrator.
  const created = await fetch(`${supabaseUrl}/rest/v1/rpc/create_company_with_admin`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      p_name: name, p_pay_frequency: schedule.frequency,
      p_pay_period_anchor: schedule.anchorDate, p_admin_user_id: user.id
    })
  });
  if (!created.ok) {
    console.error("Company creation failed; nothing was saved", { status: created.status });
    return res.status(502).json({ error: "Unable to create company. Nothing was saved, so you can try again." });
  }
  const rows = await created.json();
  const company = Array.isArray(rows) ? rows[0] : rows;
  if (!UUID.test(company?.id || "")) return res.status(502).json({ error: "Invalid company creation response" });
  return res.status(201).json({ company });
}

// The database refuses changes with a plain-language reason (check_violation); pass that on.
async function databaseRefusal(response) {
  try {
    const body = await response.json();
    return response.status === 400 && body?.code === "23514" && typeof body.message === "string" ? body.message : null;
  } catch { return null; }
}

// Schedules a pay schedule change from a future period. The rules are checked here for a
// clear message, and again by the database, which has the final say.
async function changeSchedule(req, res, { supabaseUrl, headers, user }) {
  const companyId = req.body?.companyId, frequency = req.body?.payFrequency, effectiveFrom = req.body?.effectiveFrom;
  if (!UUID.test(companyId || "")) return res.status(400).json({ error: "Choose a company" });
  const lookup = await fetch(`${supabaseUrl}/rest/v1/organizations?id=eq.${encodeURIComponent(companyId)}&select=id,${SCHEDULE_FIELDS}&limit=1`, { headers });
  if (!lookup.ok) return res.status(502).json({ error: "Unable to load the company's pay schedule" });
  const [company] = await lookup.json();
  if (!company) return res.status(404).json({ error: "Company not found" });
  const today = todayKey();
  const problem = scheduleChangeProblem(normalizePayTimeline(company), { frequency, effectiveFrom }, today);
  if (problem) return res.status(400).json({ error: problem });
  const saved = await fetch(`${supabaseUrl}/rest/v1/rpc/change_company_pay_schedule`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ p_organization_id: companyId, p_pay_frequency: frequency, p_effective_from: effectiveFrom, p_changed_by: user.id })
  });
  if (!saved.ok) {
    const reason = await databaseRefusal(saved);
    if (reason) return res.status(400).json({ error: reason });
    console.error("Pay schedule change failed", { companyId, status: saved.status });
    return res.status(502).json({ error: "Unable to change the pay schedule. Nothing was changed." });
  }
  const rows = await saved.json();
  const change = Array.isArray(rows) ? rows[0] : rows;
  const updated = normalizePayTimeline({ ...company, pay_schedule_changes: [...(company.pay_schedule_changes || []), change] });
  return res.status(200).json({ change, paySchedule: payTimelineSummary(updated, today) });
}

// Cancels a change that has not started yet.
async function cancelScheduleChange(req, res, { supabaseUrl, headers }) {
  const companyId = req.body?.companyId, changeId = Number(req.body?.changeId);
  if (!UUID.test(companyId || "") || !Number.isSafeInteger(changeId) || changeId <= 0) {
    return res.status(400).json({ error: "Choose the pay schedule change to cancel" });
  }
  const cancelled = await fetch(`${supabaseUrl}/rest/v1/rpc/cancel_pay_schedule_change`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ p_organization_id: companyId, p_change_id: changeId })
  });
  if (!cancelled.ok) {
    console.error("Pay schedule change cancellation failed", { companyId, status: cancelled.status });
    return res.status(502).json({ error: "Unable to cancel the pay schedule change" });
  }
  if ((await cancelled.json()) !== true) {
    return res.status(409).json({ error: "That change has already started or no longer exists. Refresh the page." });
  }
  return res.status(200).json({ cancelled: true });
}

// Turns "Require workplace location to clock in" on or off for one company.
async function changeLocationRule(req, res, { supabaseUrl, headers }) {
  const companyId = req.body.companyId, required = req.body.requireWorkplaceLocation;
  if (!UUID.test(companyId || "")) return res.status(400).json({ error: "Choose a company" });
  const saved = await fetch(`${supabaseUrl}/rest/v1/organizations?id=eq.${encodeURIComponent(companyId)}&select=id,name,require_workplace_location`, {
    method: "PATCH", headers: { ...headers, "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify({ require_workplace_location: required })
  });
  if (!saved.ok) { console.error("Location rule change failed", { companyId, status: saved.status }); return res.status(502).json({ error: "Unable to change the location setting. Nothing was changed." }); }
  const [company] = await saved.json();
  if (!company) return res.status(404).json({ error: "Company not found" });
  return res.status(200).json({ companyId: company.id, requireWorkplaceLocation: company.require_workplace_location });
}

// Every company's subscription, for the Main Administrator's Subscriptions page. Read only.
export function subscriptionRow(company, row, employees, now = new Date()) {
  const summary = billingSummary(row, company, employees, now);
  const billed = summary.subscribed ? Math.max(1, row?.billed_employees ?? employees) : Math.max(1, employees);
  const interval = summary.interval || "month";
  const cents = summary.complimentary ? 0 : priceCents(billed, interval);
  const paying = summary.subscribed && ["active", "past_due"].includes(summary.status) && !summary.complimentary;
  const state = summary.complimentary ? "complimentary"
    : summary.subscribed ? (summary.cancelAtPeriodEnd ? "cancelling" : summary.status === "trialing" ? "subscribed_trial" : summary.status)
    : summary.status === "canceled" ? "canceled" : summary.trialOver ? "trial_over" : "trial";
  const nextDate = summary.subscribed ? (summary.status === "trialing" && !summary.cancelAtPeriodEnd ? summary.trialEndsAt : summary.currentPeriodEnd)
    : state === "trial" || state === "trial_over" ? summary.trialEndsAt : null;
  return {
    id: company.id, name: company.name, isActive: company.is_active !== false, createdAt: company.created_at || null,
    state, needsAction: summary.needsAction || state === "trial_over", interval: summary.interval, employees, billedEmployees: summary.subscribed ? billed : null,
    priceCents: cents, monthlyRevenueCents: paying && !summary.cancelAtPeriodEnd ? Math.round(cents / (interval === "year" ? 12 : 1)) : 0,
    nextDate, trialDaysLeft: summary.trialDaysLeft, setupStatus: summary.setupStatus,
    stripeCustomerId: row?.stripe_customer_id || null
  };
}

async function subscriptionsOverview(res, { supabaseUrl, headers }) {
  const [companies, billing, employees] = await Promise.all([
    fetch(`${supabaseUrl}/rest/v1/organizations?select=id,name,is_active,created_at&order=name.asc`, { headers }),
    fetch(`${supabaseUrl}/rest/v1/company_billing?select=organization_id,status,stripe_customer_id,stripe_subscription_id,billing_interval,billed_employees,trial_ends_at,current_period_end,cancel_at_period_end,setup_status`, { headers }),
    fetch(`${supabaseUrl}/rest/v1/employees?is_active=eq.true&select=organization_id`, { headers })
  ]);
  if (!companies.ok || !billing.ok || !employees.ok) return res.status(502).json({ error: "Unable to load subscriptions" });
  const rows = new Map((await billing.json()).map(row => [row.organization_id, row]));
  const counts = new Map();
  for (const { organization_id: org } of await employees.json()) counts.set(org, (counts.get(org) || 0) + 1);
  const now = new Date();
  const list = (await companies.json()).map(company => subscriptionRow(company, rows.get(company.id), counts.get(company.id) || 0, now));
  const key = process.env.STRIPE_SECRET_KEY || "";
  const totals = {
    companies: list.length,
    paying: list.filter(c => c.state === "active" || c.state === "past_due").length,
    subscribedTrial: list.filter(c => c.state === "subscribed_trial").length,
    trial: list.filter(c => c.state === "trial").length,
    needsAction: list.filter(c => c.needsAction).length,
    monthlyRevenueCents: list.reduce((sum, c) => sum + c.monthlyRevenueCents, 0)
  };
  return res.status(200).json({ testMode: !/^(sk|rk)_live_/.test(key), companies: list, totals });
}
