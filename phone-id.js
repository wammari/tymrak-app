// A random ID for this phone (or browser), so a company can accept punches from an employee's
// approved phone only. It says nothing about the phone or its owner, and stays after signing out.
const KEY = "tymrak-device-id";
const VALID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function phoneId(storage = globalThis.localStorage, randomUUID = () => globalThis.crypto.randomUUID()) {
  try {
    const saved = storage.getItem(KEY);
    if (VALID.test(saved || "")) return saved;
    const created = randomUUID();
    storage.setItem(KEY, created);
    return storage.getItem(KEY) === created ? created : null;
  } catch { return null; }
}
export const phoneHeaders = (id = phoneId()) => (id ? { "x-tymrak-device-id": id } : {});
