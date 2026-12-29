// Counts the faces in a clock photo, on the phone itself. Nothing is sent anywhere, and nobody is
// identified: it only answers "one", "many" or "none" ("unchecked" when it can't run).
// Uses the face-finding part of face-api (see face-api.LICENSE.txt); loaded only when needed.
const MIN_CONFIDENCE = 0.45;
const BACKGROUND = 0.4; // faces under 40% of the biggest face's height are people in the background
const PATIENCE = 12000;

export function countPeople(faces) {
  const seen = faces.filter(face => face.score >= MIN_CONFIDENCE);
  if (!seen.length) return "none";
  const biggest = Math.max(...seen.map(face => face.height));
  return seen.filter(face => face.height >= biggest * BACKGROUND).length === 1 ? "one" : "many";
}

let loading = null;
export function loadFaceCounter(load = () => import("./face-api.esm.js")) {
  loading ??= (async () => {
    const api = await load();
    if (!await api.tf.setBackend("webgl").catch(() => false)) await api.tf.setBackend("cpu");
    await api.tf.ready();
    await api.nets.ssdMobilenetv1.loadFromUri("/");
    const options = new api.SsdMobilenetv1Options({ minConfidence: MIN_CONFIDENCE });
    const count = async canvas => countPeople((await api.detectAllFaces(canvas, options)).map(face => ({ score: face.score, height: face.box.height })));
    // The first run is slow (it prepares the graphics chip), so do it while the person is posing.
    const warm = document.createElement("canvas"); warm.width = 48; warm.height = 64; warm.getContext("2d").fillRect(0, 0, 48, 64);
    await count(warm);
    return count;
  })();
  loading.catch(() => { loading = null; });
  return loading;
}

// Never blocks anyone because the check itself failed: the photo is then marked "unchecked".
export async function checkFaces(canvas, { counter = loadFaceCounter, patience = PATIENCE } = {}) {
  let timer;
  try {
    return await Promise.race([(async () => (await counter())(canvas))(), new Promise(resolve => { timer = setTimeout(resolve, patience, "unchecked"); })]);
  } catch { return "unchecked"; } finally { clearTimeout(timer); }
}
