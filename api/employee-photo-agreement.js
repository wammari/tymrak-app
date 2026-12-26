import { getBearerToken, getSupabaseConfiguration } from "./_manager-auth.js";
import { CHOOSE_BUSINESS_MESSAGE, chosenEmployeeId } from "./_chosen-employee.js";
import { AGREEMENT_VERSION, photoRpc } from "./_punch-photos.js";

// The signed-in employee agrees to clock photos, or takes that agreement back.
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).json({ error: "Method not allowed" }); }
  const token = getBearerToken(req);
  if (!token) return res.status(401).json({ error: "Authentication required" });
  const configuration = getSupabaseConfiguration();
  if (!configuration) return res.status(503).json({ error: "TYMRAK configuration unavailable" });
  const employeeId = chosenEmployeeId(req);
  if (employeeId === null) return res.status(400).json({ error: "Invalid business choice" });
  if (typeof req.body?.agree !== "boolean") return res.status(400).json({ error: "Choose whether you agree." });
  try {
    const check = await fetch(`${configuration.supabaseUrl}/auth/v1/user`, { headers: { apikey: configuration.secretKey, Authorization: `Bearer ${token}` } });
    if (!check.ok) return res.status(check.status >= 500 ? 503 : 401).json({ error: "Session expired. Please sign in again." });
    const user = await check.json();
    if (!user?.id) return res.status(401).json({ error: "Invalid session" });
    const result = await photoRpc(configuration, "set_photo_agreement", { p_auth_user_id: user.id, p_agree: req.body.agree, p_version: AGREEMENT_VERSION, ...(employeeId ? { p_employee_id: employeeId } : {}) });
    if (result?.error === "choose_business") return res.status(409).json({ error: CHOOSE_BUSINESS_MESSAGE, code: "choose_business" });
    if (result?.success !== true) return res.status(403).json({ error: "This employee account is unavailable. Please contact your manager." });
    return res.status(200).json({ agreed: req.body.agree });
  } catch { return res.status(503).json({ error: "Your choice could not be saved. Please try again." }); }
}
