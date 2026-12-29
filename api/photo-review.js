import { requireManager } from "./_manager-auth.js";
import { databaseRows } from "./_database-pages.js";
import { databaseHeaders } from "./_employee-management.js";
import { canManageEmployee, employeeScopeFilter } from "./_manager-scope.js";
import { photoRpc } from "./_punch-photos.js";

// The Photo review page: which clock photos were taken in a period, and the manager's decision
// on each. The pictures themselves come one at a time from /api/punch-photo.
const DAY = 86400000;
const MESSAGES = {
  manager_required: [403, "Manager access is required."],
  photo_not_found: [404, "There's no photo for this punch any more."],
  own_account: [403, "Another manager or an admin has to review your own photos."]
};

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!["GET", "POST"].includes(req.method)) { res.setHeader("Allow", "GET, POST"); return res.status(405).json({ error: "Method not allowed" }); }
  try {
    const auth = await requireManager(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    if (req.method === "POST") {
      const { punchId, verdict } = req.body || {};
      if (typeof punchId !== "string" || !/^\d{1,18}$/.test(punchId) || !["ok", "not_them"].includes(verdict)) return res.status(400).json({ error: "Choose a photo and a decision." });
      const result = await photoRpc(auth.configuration, "review_punch_photo", { p_manager_id: auth.user.id, p_organization_id: auth.organizationId, p_punch_id: Number(punchId), p_verdict: verdict });
      if (result?.success === true) return res.status(200).json({ success: true });
      const [status, error] = MESSAGES[result?.error] || [409, "That could not be saved. Refresh and try again."];
      return res.status(status).json({ error });
    }
    const from = Date.parse(req.query?.from || ""), to = Date.parse(req.query?.to || "");
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 8 * DAY) return res.status(400).json({ error: "Choose a day." });
    const { supabaseUrl, secretKey } = auth.configuration, headers = databaseHeaders(secretKey), org = encodeURIComponent(auth.organizationId);
    const [photos, employees, records] = await Promise.all([
      databaseRows(`${supabaseUrl}/rest/v1/punch_photos?organization_id=eq.${org}&punch_id=not.is.null&created_at=gte.${new Date(from).toISOString()}&created_at=lt.${new Date(to).toISOString()}&select=punch_id,employee_id,face_check,review&order=created_at.desc,request_id.asc`, headers),
      databaseRows(`${supabaseUrl}/rest/v1/employees?organization_id=eq.${org}${employeeScopeFilter(auth)}&select=id,first_name,last_name,auth_user_id&order=id.asc`, headers),
      databaseRows(`${supabaseUrl}/rest/v1/employee_clock_security?organization_id=eq.${org}&reference_path=not.is.null&select=employee_id&order=employee_id.asc`, headers)
    ]);
    const people = new Map(employees.map(e => [e.id, e])), compared = new Set(records.map(r => r.employee_id));
    const mine = photos.filter(p => canManageEmployee(auth, p.employee_id) && people.has(p.employee_id));
    const punches = new Map();
    for (let i = 0; i < mine.length; i += 200) {
      const ids = mine.slice(i, i + 200).map(p => Number(p.punch_id)).join(",");
      for (const row of await databaseRows(`${supabaseUrl}/rest/v1/punches?id=in.(${ids})&select=id,punch_type,punched_at&order=id.asc`, headers)) punches.set(String(row.id), row);
    }
    return res.status(200).json({ photos: mine.filter(p => punches.has(String(p.punch_id))).map(p => {
      const person = people.get(p.employee_id), punch = punches.get(String(p.punch_id));
      return { punchId: String(p.punch_id), name: `${person.first_name || ""} ${person.last_name || ""}`.trim(), type: punch.punch_type, at: punch.punched_at,
        check: p.face_check, review: p.review || null, hasReference: compared.has(p.employee_id), canReview: auth.role === "admin" || person.auth_user_id !== auth.user.id };
    }) });
  } catch (error) {
    console.error("Photo review operation failed", { errorName: error?.name || "Error", message: error?.message || null });
    return res.status(500).json({ error: "Photo review is unavailable right now. Please try again." });
  }
}
