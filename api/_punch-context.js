// Connection details for a location-checked punch, taken from the request as Vercel delivers
// it (Vercel sets the client address and the network's approximate location itself; a phone
// can't supply these). They're evidence for the manager and the optional workplace internet
// rule; the GPS check itself is unchanged.
const header = (req, name) => { const v = req.headers?.[name]; return Array.isArray(v) ? v[0] : v; };
const number = value => { const n = Number(value); return value !== undefined && value !== '' && Number.isFinite(n) ? n : undefined; };

export function clientAddress(req) {
  const real = header(req, 'x-real-ip');
  const forwarded = header(req, 'x-forwarded-for');
  const ip = String(real || (forwarded || '').split(',')[0] || '').trim();
  return /^[0-9a-f:.]{2,45}$/i.test(ip) ? ip : null;
}

// "app" only when the TYMRAK app says so in its user agent; "computer_browser" only for a
// desktop browser (an iPad reports itself as a Mac, so a touch screen counts as a phone/tablet).
export function deviceKind(userAgent = '', touchPoints) {
  if (/TYMRAK-App/.test(userAgent)) return 'app';
  const desktop = /Mozilla\//.test(userAgent) && /(Windows NT|Macintosh|X11|CrOS)/.test(userAgent) && !/(Mobile|Android|iPhone|iPad|iPod)/.test(userAgent);
  if (desktop) return Number(touchPoints) > 1 ? 'phone_browser' : 'computer_browser';
  return /(Mobile|Android|iPhone|iPad|iPod|CFNetwork|okhttp|Dalvik)/.test(userAgent) ? 'phone_browser' : null;
}

export function punchContext(req) {
  const userAgent = String(header(req, 'user-agent') || '').slice(0, 300);
  let city = header(req, 'x-vercel-ip-city');
  try { city = city ? decodeURIComponent(city) : undefined; } catch { city = undefined; }
  const context = {
    ip: clientAddress(req),
    networkLatitude: number(header(req, 'x-vercel-ip-latitude')),
    networkLongitude: number(header(req, 'x-vercel-ip-longitude')),
    networkCity: city ? city.slice(0, 100) : undefined,
    device: deviceKind(userAgent, req.body?.location?.touchPoints),
    userAgent: userAgent || undefined
  };
  return Object.fromEntries(Object.entries(context).filter(([, v]) => v !== undefined && v !== null));
}
