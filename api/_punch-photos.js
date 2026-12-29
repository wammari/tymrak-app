import crypto from "node:crypto";
import { databaseHeaders } from "./_employee-management.js";
import { deviceKind } from "./_punch-context.js";

// Clock photos: private files in the "punch-photos" bucket, reachable only by the server.
export const PHOTO_BUCKET = "punch-photos";
export const MAX_PHOTO_BYTES = 90 * 1024;
export const AGREEMENT_VERSION = "2026-12-29";
const DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A small JPEG sent as base64, or null when it isn't one.
export function photoBytes(value) {
  if (typeof value !== "string" || value.length < 200 || value.length > Math.ceil(MAX_PHOTO_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64");
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
  return jpeg ? bytes : null;
}

// The phone's random ID is stored only as a hash. The label is just for managers to read.
export function deviceDetails(req) {
  const raw = req.headers?.["x-tymrak-device-id"];
  const id = Array.isArray(raw) ? raw[0] : raw;
  if (typeof id !== "string" || !DEVICE_ID.test(id)) return {};
  const agent = String(req.headers?.["user-agent"] || "");
  const model = /iPhone/.test(agent) ? "iPhone" : /iPad/.test(agent) ? "iPad" : /Android/.test(agent)
    ? (/Android [\d.]+; ([^;)]{2,40}?)(?: Build|[;)])/.exec(agent)?.[1] || "Android phone").trim() : "Computer or tablet";
  const kind = deviceKind(agent) === "app" ? "TYMRAK app" : "web browser";
  return { deviceHash: crypto.createHash("sha256").update(id.toLowerCase()).digest("hex"), deviceLabel: `${model} (${kind})`.slice(0, 80) };
}

export async function photoRpc({ supabaseUrl, secretKey }, name, body) {
  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
    method: "POST", headers: { ...databaseHeaders(secretKey), "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`Clock photo ${name} failed`);
  return response.status === 204 ? null : response.json().catch(() => null);
}
const objectUrl = (supabaseUrl, path) => `${supabaseUrl}/storage/v1/object/${PHOTO_BUCKET}/${path.split("/").map(encodeURIComponent).join("/")}`;

export async function storePunchPhoto(configuration, { authUserId, requestId, punchType, employeeId, bytes, check }) {
  const place = await photoRpc(configuration, "reserve_punch_photo", { p_auth_user_id: authUserId, p_request_id: requestId, p_punch_type: punchType, ...(employeeId ? { p_employee_id: employeeId } : {}) });
  if (!place?.path) return { error: place?.error || null };
  const saved = await fetch(objectUrl(configuration.supabaseUrl, place.path), {
    method: "POST", headers: { ...databaseHeaders(configuration.secretKey), "Content-Type": "image/jpeg", "x-upsert": "true", "Cache-Control": "no-store" }, body: bytes
  });
  if (!saved.ok) throw new Error("Clock photo could not be saved");
  // What the phone's one-person check said. Only a note for the manager, so it never stops a punch.
  if (["one", "not_seen"].includes(check)) await photoRpc(configuration, "note_photo_check", { p_request_id: requestId, p_check: check }).catch(() => console.error("Clock photo check could not be noted"));
  return { path: place.path };
}

export async function deletePhotoFiles({ supabaseUrl, secretKey }, paths) {
  const response = await fetch(`${supabaseUrl}/storage/v1/object/${PHOTO_BUCKET}`, {
    method: "DELETE", headers: { ...databaseHeaders(secretKey), "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: paths })
  });
  if (!response.ok) throw new Error("Clock photos could not be deleted");
}

// Best effort: anything left behind is removed by the daily clean-up.
export async function discardPhoto(configuration, requestId, path) {
  try { await deletePhotoFiles(configuration, [path]); await photoRpc(configuration, "discard_punch_photo", { p_request_id: requestId }); }
  catch { console.error("Refused clock photo left for the daily clean-up"); }
}

export async function readPhoto({ supabaseUrl, secretKey }, path) {
  const response = await fetch(objectUrl(supabaseUrl, path).replace("/object/", "/object/authenticated/"), { headers: databaseHeaders(secretKey) });
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new Error("Clock photo could not be read");
  return `data:image/jpeg;base64,${Buffer.from(await response.arrayBuffer()).toString("base64")}`;
}

export async function copyPhoto({ supabaseUrl, secretKey }, from, to) {
  const response = await fetch(`${supabaseUrl}/storage/v1/object/copy`, {
    method: "POST", headers: { ...databaseHeaders(secretKey), "Content-Type": "application/json" },
    body: JSON.stringify({ bucketId: PHOTO_BUCKET, sourceKey: from, destinationKey: to })
  });
  if (!response.ok) throw new Error("Clock photo could not be copied");
}
