// The live photo at clock-in and clock-out. It comes straight from the camera (there is no
// "choose from gallery"), only while this screen is open, and is shrunk on the phone before it
// is sent. Works in the TYMRAK app and in a browser.
import { checkFaces, loadFaceCounter } from "./face-counter.js";
export const PHOTO_PUNCHES = new Set(["clock_in", "clock_out"]);
const MAX_BASE64 = 110000; // the server accepts up to 90 KB
const WIDTH = 480;

export function cameraMessage(error, inApp = false) {
  const name = error?.name || "";
  if (/NotAllowed|Security|Permission/.test(name)) return inApp
    ? "Allow the camera for TYMRAK to clock in or out: open your phone's Settings, choose TYMRAK, then turn on Camera."
    : "Allow the camera in your browser settings to clock in or out.";
  if (/NotFound|Overconstrained|DevicesNotFound/.test(name)) return "No camera was found. Use a phone or tablet with a camera, or ask your manager.";
  if (/NotReadable|TrackStart|Abort/.test(name)) return "The camera is being used by another app. Close it and try again.";
  return "The camera could not be opened. Close TYMRAK, open it again and retry.";
}

// Shrinks a frame to a small JPEG (base64, without the "data:" part).
export function encodeFrame(canvas, maxLength = MAX_BASE64) {
  for (const quality of [0.72, 0.6, 0.48, 0.36, 0.25]) {
    const data = canvas.toDataURL("image/jpeg", quality).split(",")[1] || "";
    if (data && data.length <= maxLength) return data;
  }
  throw new Error("That photo could not be saved. Please try again.");
}
export function tooDark(pixels) {
  let total = 0, count = 0;
  for (let i = 0; i < pixels.length; i += 64) { total += 0.3 * pixels[i] + 0.59 * pixels[i + 1] + 0.11 * pixels[i + 2]; count += 1; }
  return count > 0 && total / count < 18;
}

const STYLE = `.tk-cam{position:fixed;inset:0;z-index:1000;background:#1c0e05;color:#fff;display:flex;flex-direction:column;align-items:center;gap:14px;overflow:auto;padding:calc(16px + env(safe-area-inset-top)) 16px calc(16px + env(safe-area-inset-bottom));box-sizing:border-box;font-family:inherit;text-align:center}
.tk-cam>:first-child{margin-top:auto}.tk-cam>:last-child{margin-bottom:auto}
.tk-cam h2{margin:0;font-size:22px;color:#fff}.tk-cam p{margin:0;font-size:15px;line-height:1.45;max-width:420px;color:#f3e6d6}.tk-cam video{width:min(100%,380px,42vh);aspect-ratio:3/4;flex:none;object-fit:cover;border-radius:18px;background:#000;transform:scaleX(-1)}
.tk-cam button{width:min(100%,380px);padding:15px;border:0;border-radius:12px;font:inherit;font-weight:800;font-size:17px;cursor:pointer}.tk-cam .go{background:#efbf63;color:#351b0c}.tk-cam .go:disabled{opacity:.5}.tk-cam .no{background:none;color:#fff;border:1px solid #a98a6c}
.tk-cam .box{background:#fff;color:#35271e;border-radius:16px;padding:22px 20px;max-width:440px;text-align:left;display:grid;gap:12px;justify-items:stretch}.tk-cam .box h2,.tk-cam .box p,.tk-cam .box li{color:#35271e}.tk-cam .box ul{margin:0;padding-left:20px;display:grid;gap:7px;font-size:15px;line-height:1.4}.tk-cam .box .go{background:#8d5316;color:#fff;width:100%}.tk-cam .box .no{color:#70400e;border-color:#d9c3a0;width:100%}
@media(max-height:480px) and (orientation:landscape){.tk-cam.shot{display:grid;grid-template-columns:auto minmax(0,340px);column-gap:24px;row-gap:10px;justify-content:center;align-content:center}.tk-cam.shot>*{margin:0;grid-column:2}.tk-cam.shot video{grid-column:1;grid-row:1/span 4;width:auto;height:78vh}}`;

function overlay(doc, label) {
  if (!doc.getElementById("tk-cam-style")) { const style = doc.createElement("style"); style.id = "tk-cam-style"; style.textContent = STYLE; doc.head.append(style); }
  const root = doc.createElement("div");
  root.className = "tk-cam"; root.setAttribute("role", "dialog"); root.setAttribute("aria-modal", "true"); root.setAttribute("aria-label", label);
  doc.body.append(root);
  return root;
}
const make = (doc, tag, props) => Object.assign(doc.createElement(tag), props);

// Resolves with { photo, check }: check is "one", "not_seen" (accepted after three tries without a
// clear face, for the manager to look at) or "unchecked" (the face check could not run). A photo
// with more than one person is never accepted. Rejects with a plain message when it's cancelled or the camera fails.
export async function takePunchPhoto(punchType, { doc = document, devices = navigator.mediaDevices, inApp = false, check = checkFaces, prepare = loadFaceCounter } = {}) {
  if (!devices?.getUserMedia) throw new Error(cameraMessage({ name: "NotFoundError" }, inApp));
  prepare().catch(() => {});
  let stream;
  try { stream = await devices.getUserMedia({ audio: false, video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } } }); }
  catch (error) { throw new Error(cameraMessage(error, inApp)); }
  const verb = punchType === "clock_out" ? "clock out" : "clock in";
  const root = overlay(doc, `Photo to ${verb}`);
  root.classList.add("shot");
  const track = stream.getVideoTracks()[0];
  let onHide = null, slow = null;
  const stop = () => { stream.getTracks().forEach(item => item.stop()); if (onHide) doc.removeEventListener("visibilitychange", onHide); clearTimeout(slow); root.remove(); };
  try {
    const hint = make(doc, "p", { textContent: "Look at the camera. Only you should be in the picture." });
    hint.setAttribute("role", "status");
    const video = make(doc, "video", { autoplay: true, muted: true, playsInline: true, srcObject: stream });
    video.setAttribute("playsinline", ""); // needed on iPhone, or the video opens full screen
    const go = make(doc, "button", { type: "button", className: "go", textContent: `Take photo and ${verb}`, disabled: true });
    const no = make(doc, "button", { type: "button", className: "no", textContent: "Cancel" });
    root.append(make(doc, "h2", { textContent: "Quick photo" }), video, hint, go, no);
    // A call, Siri or another app can take the camera away; an iPhone then shows a frozen picture.
    // The photo has to be live, so the button works only while the camera is really running.
    const live = () => Boolean(video.videoWidth) && !track?.muted && track?.readyState !== "ended";
    let busy = false, misses = 0;
    const ready = () => { go.disabled = busy || !live(); };
    track?.addEventListener?.("mute", ready); track?.addEventListener?.("unmute", ready);
    slow = setTimeout(() => { if (go.disabled) hint.textContent = "The camera is slow to start. If nothing shows, tap Cancel and try again."; }, 8000);
    video.addEventListener("loadeddata", ready); video.addEventListener("playing", ready);
    video.play?.()?.catch?.(() => {});
    return await new Promise((resolve, reject) => {
      no.addEventListener("click", () => reject(new Error(`You need to take the photo to ${verb}.`)));
      // Leaving the app or locking the phone closes the camera, so it's never on in the background.
      onHide = () => { if (doc.visibilityState === "hidden") reject(new Error("The camera was closed because you left TYMRAK. Please try again.")); };
      doc.addEventListener("visibilitychange", onHide);
      track?.addEventListener?.("ended", () => reject(new Error("The camera stopped. Please try again.")));
      go.addEventListener("click", async () => {
        try {
          if (busy || !live()) { ready(); return; }
          // Keep exactly what the preview shows (3:4, centred), nothing beside it.
          const width = Math.min(video.videoWidth, video.videoHeight * 0.75), height = width / 0.75;
          const canvas = doc.createElement("canvas"), scale = Math.min(1, WIDTH / width);
          canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
          const context = canvas.getContext("2d", { willReadFrequently: true });
          context.drawImage(video, (video.videoWidth - width) / 2, (video.videoHeight - height) / 2, width, height, 0, 0, canvas.width, canvas.height);
          if (tooDark(context.getImageData(0, 0, canvas.width, canvas.height).data)) { hint.textContent = "It's too dark to see you. Move somewhere brighter and try again."; return; }
          busy = true; go.disabled = true; hint.textContent = "Checking the photo…";
          const people = await check(canvas);
          busy = false; ready();
          if (people === "many") { hint.textContent = "Only you should be in the photo. Ask others to step out of the picture and try again."; return; }
          if (people === "none" && (misses += 1) < 3) { hint.textContent = "We can't see your face clearly. Face the camera in good light, hold still and try again."; return; }
          resolve({ photo: encodeFrame(canvas), check: people === "none" ? "not_seen" : people });
        } catch (error) { reject(error); }
      });
      go.focus?.();
    });
  } finally { stop(); }
}

// Explains clock photos before the first one. Resolves true (agree) or false.
export function askPhotoAgreement({ doc = document } = {}) {
  const root = overlay(doc, "Clock photos"), box = make(doc, "div", { className: "box" }), list = doc.createElement("ul");
  for (const text of [
    "Your company asks for a photo of you each time you clock in and clock out, to confirm it's you. No photo is taken for breaks or at any other time.",
    "Your company's admins and the managers who manage you can see it. It isn't public or used for anything else.",
    "Your phone checks that one face is in the photo. It only counts faces: it doesn't recognise who you are. TYMRAK does not use face recognition. A person looks at the photo.",
    "Each photo is deleted after 90 days. Your manager may keep one as a comparison photo while you work here.",
    "You can say no, or change your mind later on this page. Ask your manager for another way to clock in."
  ]) list.append(make(doc, "li", { textContent: text }));
  const yes = make(doc, "button", { type: "button", className: "go", textContent: "I agree" }), no = make(doc, "button", { type: "button", className: "no", textContent: "Not now" });
  box.append(make(doc, "h2", { textContent: "Photos when you clock in and out" }), list, yes, no);
  root.append(box); yes.focus?.();
  return new Promise(resolve => { const done = value => { root.remove(); resolve(value); }; yes.addEventListener("click", () => done(true)); no.addEventListener("click", () => done(false)); });
}
