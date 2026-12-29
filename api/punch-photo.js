import crypto from "node:crypto";
import { requireManager } from "./_manager-auth.js";
import { databaseRows } from "./_database-pages.js";
import { databaseHeaders } from "./_employee-management.js";
import { canManageEmployee } from "./_manager-scope.js";
import { copyPhoto, deletePhotoFiles, photoRpc, readPhoto } from "./_punch-photos.js";

// One clock photo for a manager who manages that employee, with the comparison photo if one is
// set. POST keeps this photo as the comparison photo. Files are never given a public address.
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!["GET", "POST"].includes(req.method)) { res.setHeader("Allow", "GET, POST"); return res.status(405).json({ error: "Method not allowed" }); }
  const raw = req.method === "GET" ? req.query?.punchId : req.body?.punchId;
  if (typeof raw !== "string" || !/^\d{1,18}$/.test(raw)) return res.status(400).json({ error: "Choose a punch." });
  try {
    const auth = await requireManager(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    const { supabaseUrl, secretKey } = auth.configuration, headers = databaseHeaders(secretKey), org = encodeURIComponent(auth.organizationId);
    const [photo] = await databaseRows(`${supabaseUrl}/rest/v1/punch_photos?punch_id=eq.${raw}&organization_id=eq.${org}&select=request_id,employee_id,storage_path&order=request_id.asc`, headers);
    if (!photo || !canManageEmployee(auth, photo.employee_id)) return res.status(404).json({ error: "There's no photo for this punch. Photos are deleted after 90 days." });
    if (req.method === "POST") {
      const path = `reference/${auth.organizationId}/${photo.employee_id}/${crypto.randomUUID()}.jpg`;
      await copyPhoto(auth.configuration, photo.storage_path, path);
      const result = await photoRpc(auth.configuration, "set_reference_photo", { p_manager_id: auth.user.id, p_organization_id: auth.organizationId, p_employee_id: photo.employee_id, p_path: path }).catch(() => null);
      if (result?.success !== true) { await deletePhotoFiles(auth.configuration, [path]).catch(() => {}); return res.status(409).json({ error: "The comparison photo could not be saved. Please try again." }); }
      if (result.oldPath) await deletePhotoFiles(auth.configuration, [result.oldPath]).catch(() => console.error("Old comparison photo could not be deleted"));
      return res.status(200).json({ success: true });
    }
    const [record] = await databaseRows(`${supabaseUrl}/rest/v1/employee_clock_security?employee_id=eq.${photo.employee_id}&organization_id=eq.${org}&select=employee_id,reference_path&order=employee_id.asc`, headers);
    const [image, reference] = await Promise.all([readPhoto(auth.configuration, photo.storage_path), record?.reference_path ? readPhoto(auth.configuration, record.reference_path) : null]);
    if (!image) return res.status(404).json({ error: "This photo is no longer available." });
    return res.status(200).json({ photo: image, reference });
  } catch (error) {
    console.error("Clock photo operation failed", { errorName: error?.name || "Error", message: error?.message || null });
    return res.status(500).json({ error: "The photo could not be loaded. Please try again." });
  }
}
