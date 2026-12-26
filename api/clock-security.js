import { requireManager } from "./_manager-auth.js";
import { databaseRows } from "./_database-pages.js";
import { databaseHeaders } from "./_employee-management.js";
import { canManageEmployee, employeeScopeFilter } from "./_manager-scope.js";
import { photoRpc } from "./_punch-photos.js";

// Clock security for one company: the two settings (admins), each employee's approved phone,
// new-phone requests, and who is exempt from clock photos.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = new Set(["approve_phone", "decline_phone", "reset_phone", "exempt_photo", "require_photo"]);
const MESSAGES = {
  admin_required: [403, "Only this business's admins can change these settings."],
  manager_required: [403, "Manager access is required."],
  employee_not_found: [404, "That employee could not be found."],
  own_account: [403, "Another manager or an admin has to do this for your own account."],
  nothing_pending: [409, "That request was already handled. Refresh the page."]
};

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!["GET", "POST"].includes(req.method)) { res.setHeader("Allow", "GET, POST"); return res.status(405).json({ error: "Method not allowed" }); }
  try {
    const auth = await requireManager(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    const { supabaseUrl, secretKey } = auth.configuration;
    if (req.method === "POST") {
      const { action, employeeId, requirePhoto, requirePhone } = req.body || {};
      let result;
      if (action === "settings") {
        if (typeof requirePhoto !== "boolean" || typeof requirePhone !== "boolean") return res.status(400).json({ error: "Choose the settings to save." });
        result = await photoRpc(auth.configuration, "set_clock_security", { p_manager_id: auth.user.id, p_organization_id: auth.organizationId, p_require_photo: requirePhoto, p_require_phone: requirePhone });
      } else {
        if (!ACTIONS.has(action) || !UUID.test(employeeId || "")) return res.status(400).json({ error: "Choose an employee and an action." });
        if (!canManageEmployee(auth, employeeId)) return res.status(404).json({ error: MESSAGES.employee_not_found[1] });
        result = await photoRpc(auth.configuration, "manage_clock_security", { p_manager_id: auth.user.id, p_organization_id: auth.organizationId, p_employee_id: employeeId, p_action: action });
      }
      if (result?.success === true) return res.status(200).json({ success: true });
      const [status, error] = MESSAGES[result?.error] || [409, "That could not be saved. Refresh and try again."];
      return res.status(status).json({ error, code: result?.error || null });
    }
    const headers = databaseHeaders(secretKey), org = encodeURIComponent(auth.organizationId);
    const [companies, employees, records] = await Promise.all([
      databaseRows(`${supabaseUrl}/rest/v1/organizations?id=eq.${org}&select=id,require_punch_photo,require_approved_phone&order=id.asc`, headers),
      databaseRows(`${supabaseUrl}/rest/v1/employees?organization_id=eq.${org}${employeeScopeFilter(auth)}&is_active=eq.true&select=id,first_name,last_name,auth_user_id&order=last_name.asc,first_name.asc,id.asc`, headers),
      databaseRows(`${supabaseUrl}/rest/v1/employee_clock_security?organization_id=eq.${org}&select=employee_id,photo_exempt,photo_agreed_at,photo_withdrawn_at,device_hash,device_label,device_registered_at,pending_hash,pending_label,pending_at&order=employee_id.asc`, headers)
    ]);
    if (companies.length !== 1) return res.status(403).json({ error: "Active company could not be verified" });
    const byId = new Map(records.map(r => [r.employee_id, r]));
    const nameOf = new Map(employees.map(e => [e.id, `${e.first_name || ""} ${e.last_name || ""}`.trim()]));
    return res.status(200).json({
      canChangeSettings: auth.role === "admin",
      requirePhoto: companies[0].require_punch_photo === true, requirePhone: companies[0].require_approved_phone === true,
      employees: employees.map(e => {
        const r = byId.get(e.id) || {};
        // A coworker's phone: named only when this manager also manages that coworker.
        const owners = r.pending_hash ? records.filter(x => x.employee_id !== e.id && x.device_hash === r.pending_hash) : [];
        return { id: e.id, name: nameOf.get(e.id), canManage: auth.role === "admin" || e.auth_user_id !== auth.user.id,
          photoExempt: r.photo_exempt === true, photoAgreed: Boolean(r.photo_agreed_at), photoDeclined: Boolean(r.photo_withdrawn_at),
          phone: r.device_hash ? { label: r.device_label, since: r.device_registered_at } : null,
          request: r.pending_hash ? { label: r.pending_label, at: r.pending_at, usedBy: owners.length ? owners.map(x => nameOf.get(x.employee_id) || "another employee") : [] } : null };
      })
    });
  } catch (error) {
    console.error("Clock security operation failed", { errorName: error?.name || "Error", message: error?.message || null });
    return res.status(500).json({ error: "Clock security is unavailable right now. Please try again." });
  }
}
