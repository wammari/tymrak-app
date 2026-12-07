// How a punch's verified location reads on manager timecards (computer and phone screens).
const FLAGS = {
  computer_browser: () => "Made from a computer's web browser",
  network_far: loc => `Internet connection about ${loc.networkDistanceKm} km away${loc.networkCity ? ` (${loc.networkCity})` : ""}`,
  repeated_coordinates: () => "Exactly the same coordinates as an earlier punch",
  unusual_accuracy: () => "Unusually precise location reading",
  impossible_travel: () => "Moved impossibly fast since the previous punch"
};
const DEVICES = { app: "TYMRAK app", phone_browser: "phone browser", computer_browser: "computer browser" };

export function locationSummary(loc) {
  if (!loc) return "";
  const device = DEVICES[loc.device] ? ` · ${DEVICES[loc.device]}` : "";
  return `${loc.workplace}: ${loc.distanceMetres} m from centre (±${loc.accuracyMetres} m)${device}`;
}
export function flagTexts(loc) { return (loc?.flags || []).map(flag => (FLAGS[flag] || (() => "Needs review"))(loc)); }
export function mapUrl(loc) {
  const lat = Number(loc?.latitude), lon = Number(loc?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return `https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&mlon=${lon.toFixed(6)}#map=18/${lat.toFixed(6)}/${lon.toFixed(6)}`;
}
export const FLAG_HELP = "Flagged punches were still recorded. A flag means something about the location looks unusual: check with the employee before approving.";
