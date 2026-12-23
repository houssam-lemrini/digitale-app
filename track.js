// Fil d'arrière-plan : tout le calcul du modèle se fait ici, pour que l'image et le son restent fluides.
// Reçoit une image de la caméra, renvoie pour chaque main ses 21 points et les cinq f(x).
import { HandLandmarker } from "./vendor/vision_bundle.mjs";
import { cropHand, decide, fingerFeatures, hog } from "./model.js";

const at = p => new URL(p, import.meta.url).href;
let solo, duo, models;

async function init() {
  models = await (await fetch(at("model.json"))).json();
  const files = { wasmLoaderPath: at("vendor/wasm/vision_wasm_module_internal.js"), wasmBinaryPath: at("vendor/wasm/vision_wasm_module_internal.wasm") };
  const make = async (delegate, numHands) => {
    // La bibliothèque efface son chargeur après usage : on le lui redonne pour chaque suiveur.
    globalThis.ModuleFactory = (await import(files.wasmLoaderPath)).default;
    const l = await HandLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: at("vendor/hand_landmarker.task"), delegate }, runningMode: "VIDEO", numHands,
      minHandDetectionConfidence: 0.5, minTrackingConfidence: 0.5,
    });
    // Premier passage à vide : la carte graphique compile ses programmes maintenant, pas en plein jeu.
    const c = new OffscreenCanvas(640, 360);
    c.getContext("2d").fillRect(0, 0, 640, 360);
    l.detectForVideo(c, performance.now());
    return l;
  };
  let delegate = "GPU";
  duo = await make("GPU", 2).catch(() => make(delegate = "CPU", 2));
  solo = await make(delegate, 1);
  const info = Object.fromEntries(Object.entries(models).map(([k, m]) => [k, { margin: m.margin, metrics: m.metrics }]));
  postMessage({ ready: true, models: info, delegate });
}

// Réglé sur deux mains, MediaPipe refait une recherche complète à chaque image tant qu'il n'en voit
// qu'une, ce qui double le temps de calcul. On suit donc une main seule avec un suiveur léger, et on
// ne lance la recherche complète que de temps en temps, pour voir si une deuxième main est arrivée.
let alone = 0, lastSearch = 0;
function detect(image) {
  const t = performance.now();
  if (alone >= 3 && t - lastSearch < 600) {
    const r = solo.detectForVideo(image, t);
    if (!r.landmarks.length) alone = 0;
    return r;
  }
  const r = duo.detectForVideo(image, t);
  lastSearch = performance.now();
  alone = r.landmarks.length === 1 ? alone + 1 : 0;
  return r;
}

function track({ image, model, inspect, t }) {
  const t0 = performance.now(), { width: w, height: h } = image, m = models[model];
  const r = detect(image);
  const t1 = performance.now();
  const hands = r.landmarks.map((lm, k) => {
    const geo = fingerFeatures(r.worldLandmarks[k].map(p => [p.x, p.y, p.z]));
    const out = { side: r.handedness[k][0].categoryName === "Left" ? "L" : "R", points: lm.map(p => [p.x, p.y]), ext: geo.map(v => v[6]) };
    let H;
    if (m.features === "hog" || inspect) {
      out.crop = cropHand(image, w, h, lm.map(p => [p.x * w, p.y * h]));
      H = hog(out.crop);
      out.cells = H.cells;
    }
    out.f = decide(m, m.features === "hog" ? H : geo.flat());
    return out;
  });
  image.close();
  postMessage({ hands, model, t, ms: { detect: t1 - t0, svm: performance.now() - t1 } });
}

onmessage = e => {
  if (e.data.init) init().catch(err => postMessage({ error: String(err?.message ?? err) }));
  else track(e.data);
};
