import crypto from "node:crypto";
import { getSupabaseConfiguration } from "./_manager-auth.js";
import { deletePhotoFiles, photoRpc } from "./_punch-photos.js";

// Runs once a day (Vercel scheduled job, see vercel.json) and deletes clock photos that are due:
// 90 days old, refused or removed punches, deleted accounts, unneeded comparison photos. The
// file goes first, then its record, so a failure is simply tried again the next day.
function authorized(req, secret) {
  if (!secret || secret.length < 16) return false;
  const given = Buffer.from(String(req.headers?.authorization || "")), expected = Buffer.from(`Bearer ${secret}`);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

export async function runPhotoCleanup(configuration, { batch = 500, maxBatches = 40 } = {}) {
  let deleted = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const rows = await photoRpc(configuration, "punch_photos_due", { p_limit: batch });
    if (!Array.isArray(rows)) throw new Error("Clock photo list was invalid");
    const paths = rows.map(row => row.storage_path);
    if (!paths.length) break;
    await deletePhotoFiles(configuration, paths);
    await photoRpc(configuration, "punch_photos_deleted", { p_paths: paths });
    deleted += paths.length;
  }
  return { deleted };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") { res.setHeader("Allow", "GET"); return res.status(405).json({ error: "Method not allowed" }); }
  if (!authorized(req, process.env.CRON_SECRET)) return res.status(401).json({ error: "Not authorized" });
  const configuration = getSupabaseConfiguration();
  if (!configuration) return res.status(503).json({ error: "Not configured" });
  try { return res.status(200).json(await runPhotoCleanup(configuration)); }
  catch (error) { console.error("Clock photo clean-up failed", { message: error?.message || null }); return res.status(500).json({ error: "Clean-up failed" }); }
}
