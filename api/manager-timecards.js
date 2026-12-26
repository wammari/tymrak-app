import { requireManager } from "./_manager-auth.js";
import { databaseRows } from "./_database-pages.js";
import {employeeScopeFilter} from './_manager-scope.js';
import { databaseHeaders } from "./_employee-management.js";
import { PROVINCE_TIME_ZONES, calculationStart, periodInstants, summarizeEmployee } from "./_manager-timecards.js";
import { loadPaySchedule, requestedPayPeriod, todayKey } from "./_pay-schedule.js";
import { estimatePay } from "./_pay-rates.js";
import { nextPayPeriod, payTimelineSummary, previousPayPeriod } from "../pay-periods.js";

async function safeSupabaseError(response) {
  try {
    const body = await response.json();
    return {
      code: typeof body?.code === "string" ? body.code : null,
      message: typeof body?.message === "string"
        ? body.message
        : typeof body?.hint === "string"
          ? body.hint
          : null
    };
  } catch {
    return { code: null, message: null };
  }
}

async function query({ url, secretKey, stage, resource, queryName }) {
  try { return await databaseRows(url, databaseHeaders(secretKey)); }
  catch (failure) {
    const response = failure.response;
    if (!response) throw failure;
    const details = await safeSupabaseError(response);
    console.error("Manager timecard Supabase request failed", {
      stage,
      resource,
      query: queryName,
      status: response.status,
      ...details
    });
    const error = new Error("Manager timecard query failed");
    error.diagnosticLogged = true;
    throw error;
  }
}

export default async function handler(req, res) {
  if (req.method !== "GET") { res.setHeader("Allow", "GET"); return res.status(405).json({ error: "Method not allowed" }); }
  try {
    const authorization = await requireManager(req);
    if (!authorization.ok) return res.status(authorization.status).json({ error: authorization.error });
    const { supabaseUrl, secretKey } = authorization.configuration;
    const schedule = await loadPaySchedule(authorization);
    const now = new Date();
    const current = requestedPayPeriod(null, schedule, now);
    const requested = Array.isArray(req.query?.period) ? req.query.period[0] : req.query?.period;
    const period = requested ? requestedPayPeriod(requested, schedule, now) : current;
    if (!period) return res.status(400).json({ error: "Select a valid current or previous pay period" });
    const { startKey, endKey } = period;

    const employees = await query({
      url: `${supabaseUrl}/rest/v1/employees?organization_id=eq.${authorization.organizationId}${employeeScopeFilter(authorization)}&is_active=eq.true&select=id,first_name,last_name,province,auth_user_id&order=last_name.asc,first_name.asc,id.asc`,
      secretKey, stage: "employees_query", resource: "employees",
      queryName: "active_employee_timecard_fields"
    });
    const rules = await query({
      url: `${supabaseUrl}/rest/v1/overtime_rules?is_active=eq.true&is_default=eq.true&is_special_rule=eq.false&select=province_code,daily_threshold_hours,weekly_threshold_hours,daily_overtime_enabled,weekly_overtime_enabled,calculation_method,week_start_day,overtime_multiplier,double_time_threshold_hours,double_time_multiplier,holiday_rule,holiday_week_threshold_hours,holiday_reduction_hours,effective_from,effective_to`,
      secretKey, stage: "overtime_rules_query", resource: "overtime_rules",
      queryName: "default_jurisdiction_rules"
    });
    const employeeIds = employees.map(employee => employee.id);
    let punches = [];
    let approvals = [];
    let corrections = [];
    let locations = [];
    const photographed = new Set();
    if (employeeIds.length) {
      const earliest = Math.min(...employees.map(employee => {
        const zone = PROVINCE_TIME_ZONES[employee.province] || "America/Toronto";
        return calculationStart(period, 0, zone).getTime();
      }));
      const latest = Math.max(...employees.map(employee => {
        const zone = PROVINCE_TIME_ZONES[employee.province] || "America/Toronto";
        return periodInstants(period, zone).end.getTime();
      })) + 24 * 60 * 60 * 1000;
      const ids = `(${employeeIds.map(id => `"${String(id).replaceAll('"', '')}"`).join(",")})`;
      punches = await query({
        url: `${supabaseUrl}/rest/v1/punches?employee_id=in.${encodeURIComponent(ids)}&punched_at=gte.${encodeURIComponent(new Date(earliest).toISOString())}&punched_at=lte.${encodeURIComponent(new Date(latest).toISOString())}&select=id,employee_id,punch_type,punched_at,location_name&order=punched_at.asc,id.asc`,
        secretKey, stage: "punches_query", resource: "punches",
        queryName: "employee_period_punches"
      });
      approvals = await query({
        url: `${supabaseUrl}/rest/v1/timecard_approvals?employee_id=in.${encodeURIComponent(ids)}&period_start=eq.${startKey}&period_end=eq.${endKey}&select=id,employee_id,status,approved_by,approved_at,period_start,period_end,work_timezone,accounting_timecard_syncs(status,entries)`,
        secretKey, stage: "approvals_query", resource: "timecard_approvals",
        queryName: "employee_period_approvals"
      });
      // Punch corrections shown on the timecard. Before this feature's database change is in
      // place the table doesn't exist yet: the page then simply shows no history.
      const from = encodeURIComponent(new Date(earliest).toISOString()), to = encodeURIComponent(new Date(latest).toISOString());
      try {
        corrections = await databaseRows(`${supabaseUrl}/rest/v1/punch_corrections?employee_id=in.${encodeURIComponent(ids)}&or=(and(after_at.gte.${from},after_at.lte.${to}),and(before_at.gte.${from},before_at.lte.${to}))&select=id,employee_id,punch_id,action,before_type,before_at,after_type,after_at,before_location,reason,corrected_by_label,corrected_at&order=corrected_at.asc`, databaseHeaders(secretKey));
      } catch {
        console.error("Manager timecard corrections unavailable", { stage: "corrections_query", resource: "punch_corrections" });
        corrections = [];
      }
      // Where each punch was made, with any flags for the manager to review. Without the
      // database change (older columns only) the timecard just shows no locations.
      try {
        const punchIds = punches.map(punch => punch.id);
        for (let i = 0; i < punchIds.length; i += 200) {
          locations.push(...await databaseRows(`${supabaseUrl}/rest/v1/punch_location_verifications?punch_id=in.(${punchIds.slice(i, i + 200).map(Number).filter(Number.isFinite).join(",")})&select=punch_id,workplace_name,distance_metres,accuracy_metres,latitude,longitude,network_city,network_distance_km,device_kind,flags`, databaseHeaders(secretKey)));
        }
      } catch {
        console.error("Manager timecard punch locations unavailable", { stage: "locations_query", resource: "punch_location_verifications" });
        locations = [];
      }
      // Which punches have a clock photo (the photo itself loads only when a manager opens it).
      try {
        const punchIds = punches.map(punch => Number(punch.id)).filter(Number.isFinite);
        for (let i = 0; i < punchIds.length; i += 200) {
          for (const row of await databaseRows(`${supabaseUrl}/rest/v1/punch_photos?organization_id=eq.${authorization.organizationId}&punch_id=in.(${punchIds.slice(i, i + 200).join(",")})&select=punch_id&order=punch_id.asc`, databaseHeaders(secretKey))) photographed.add(String(row.punch_id));
        }
      } catch {
        console.error("Manager timecard clock photos unavailable", { stage: "photos_query", resource: "punch_photos" });
        photographed.clear();
      }
    }
    // Pay rates: admins only. Managers' responses never include rates or pay.
    const isAdmin = authorization.role === "admin";
    let payRates = [];
    if (isAdmin && employeeIds.length) {
      const ids = `(${employeeIds.map(id => `"${String(id).replaceAll('"', '')}"`).join(",")})`;
      payRates = await query({
        url: `${supabaseUrl}/rest/v1/employee_pay_rates?employee_id=in.${encodeURIComponent(ids)}&organization_id=eq.${authorization.organizationId}&effective_from=lte.${endKey}&select=employee_id,hourly_rate,effective_from&order=effective_from.asc`,
        secretKey, stage: "pay_rates_query", resource: "employee_pay_rates",
        queryName: "employee_pay_rates_for_period"
      });
    }
    const withPay = (card, rule) => isAdmin
      ? { ...card, pay: estimatePay(card.days, payRates.filter(rate => rate.employee_id === card.employee.id), rule, period) }
      : card;
    const correctionsFor = employee => corrections.filter(c => c.employee_id === employee.id).map(c => ({
      id: c.id, punchId: c.punch_id === null || c.punch_id === undefined ? null : String(c.punch_id), action: c.action,
      beforeType: c.before_type, beforeAt: c.before_at, afterType: c.after_type, afterAt: c.after_at,
      beforeLocation: c.before_location, reason: c.reason, correctedBy: c.corrected_by_label || null, correctedAt: c.corrected_at }));
    const locationsFor = employeePunches => {
      const ids = new Set(employeePunches.map(punch => String(punch.id)));
      const found = Object.fromEntries(locations.filter(l => ids.has(String(l.punch_id))).map(l => [String(l.punch_id), {
        workplace: l.workplace_name, distanceMetres: Math.round(l.distance_metres), accuracyMetres: Math.round(l.accuracy_metres),
        latitude: l.latitude, longitude: l.longitude, networkCity: l.network_city || null,
        networkDistanceKm: l.network_distance_km === null || l.network_distance_km === undefined ? null : Math.round(l.network_distance_km),
        device: l.device_kind || null, flags: l.flags || [] }]));
      return { punchPhotos: [...ids].filter(id => photographed.has(id)), punchLocations: found, flaggedPunches: Object.values(found).filter(l => l.flags.length).length };
    };
    const cards = employees.map(employee => {
      const employeePunches = punches.filter(punch => punch.employee_id === employee.id);
      const applicable = rules.filter(rule => rule.province_code === employee.province && rule.effective_from <= endKey && (!rule.effective_to || rule.effective_to >= startKey));
      // A rule is not needed to truthfully render an active employee with no time.
      // Previously, such an employee could make the entire manager list fail merely
      // because their jurisdiction did not yet have a configured overtime rule.
      const approval = approvals.find(record => record.employee_id === employee.id && record.status === "approved");
      // Sent (or being sent, or partly sent) to QuickBooks: locked, so the page shows that instead of "Reopen".
      const sync = [approval?.accounting_timecard_syncs].flat().find(Boolean);
      const sentToAccounting = Boolean(sync && (sync.status === "sending" || sync.status === "synced" || (sync.entries || []).length > 0));
      if (employeePunches.length === 0) {
        return withPay({ ...summarizeEmployee(employee, [], null, period),
          approvalStatus: approval ? "Approved" : "Not approved", approval: approval || null, sentToAccounting,
          corrections: correctionsFor(employee),
          // The signed-in person's own timecard: someone else must approve or reopen it.
          isSelf: Boolean(employee.auth_user_id) && employee.auth_user_id === authorization.user.id }, null);
      }
      if (applicable.length !== 1) {
        console.error("Manager timecard overtime rule resolution failed", {
          stage: "overtime_rule_resolution",
          resource: "overtime_rules",
          query: "default_jurisdiction_rules",
          employeeId: employee.id,
          province: employee.province || null,
          matchingRuleCount: applicable.length,
          period: period.key
        });
        const error = new Error("A unique overtime rule is required for each employee with punches");
        error.diagnosticLogged = true;
        throw error;
      }
      return withPay({ ...summarizeEmployee(employee, employeePunches, applicable[0], period), ...locationsFor(employeePunches),
        approvalStatus: approval ? "Approved" : "Not approved", approval: approval || null, sentToAccounting,
        corrections: correctionsFor(employee),
          // The signed-in person's own timecard: someone else must approve or reopen it.
          isSelf: Boolean(employee.auth_user_id) && employee.auth_user_id === authorization.user.id }, applicable[0]);
    });
    return res.status(200).json({
      period: {
        key: period.key,
        start: periodInstants(period, "America/Toronto").start.toISOString(),
        end: periodInstants(period, "America/Toronto").end.toISOString(),
        startDate: startKey,
        endDate: endKey,
        current: period.key === current.key,
        // The manager page moves between periods with these codes, so it never has to know
        // how this company's schedule works.
        previousKey: previousPayPeriod(period, schedule).key,
        nextKey: period.key === current.key ? null : nextPayPeriod(period, schedule).key
      },
      paySchedule: payTimelineSummary(schedule, todayKey(now)),
      timecards: cards,
      showPay: isAdmin,
      approvalPersistence: false
    });
  } catch (error) {
    if (!error?.diagnosticLogged) {
      console.error("Manager timecard operation failed", {
        stage: "manager_timecards",
        errorName: error?.name || "Error",
        message: error?.message || null
      });
    }
    return res.status(500).json({ error: "Unable to load manager timecards" });
  }
}
