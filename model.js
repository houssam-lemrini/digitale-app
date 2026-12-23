// Géométrie, HOG et SVM : réimplémentation exacte de src/handgeom.py et du SVM entraîné.
// Aucune dépendance : ce fichier tourne dans le navigateur et dans Node (tests).

export const WIN = 64;
const CROP = 2.7;
const CHAINS = [[0, 1, 2, 3, 4], [0, 5, 6, 7, 8], [0, 9, 10, 11, 12], [0, 13, 14, 15, 16], [0, 17, 18, 19, 20]];

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = v => Math.hypot(v[0], v[1], v[2]);

/** 10 mesures par doigt à partir des 21 points 3D. Renvoie 5 tableaux de 10. */
export function fingerFeatures(w) {
  const d = (a, b) => len(sub(w[a], w[b]));
  const palm = (d(0, 5) + d(0, 9) + d(0, 17) + d(5, 17)) / 4 + 1e-9;
  const center = [0, 1, 2].map(k => (w[0][k] + w[5][k] + w[9][k] + w[13][k] + w[17][k]) / 5);
  const cosang = (a, b, c) => {
    const u = sub(w[b], w[a]), v = sub(w[c], w[b]);
    return (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (len(u) * len(v) + 1e-9);
  };
  return CHAINS.map(([r, m, p, i, t]) => [
    cosang(r, m, p), cosang(m, p, i), cosang(p, i, t),
    d(t, 0) / palm, d(t, m) / palm, d(p, 0) / palm,
    d(t, 0) / (d(p, 0) + 1e-9),
    len(sub(w[t], center)) / palm,
    d(t, 5) / palm, d(t, 17) / palm,
  ]);
}

/** Similitude image -> fenêtre alignée (poignet en bas, pouce à gauche). p en pixels. */
export function cropMatrix(p, out = 128) {
  const h = (a, b) => Math.hypot(p[a][0] - p[b][0], p[a][1] - p[b][1]);
  let up = [p[9][0] - p[0][0], p[9][1] - p[0][1]];
  const n = Math.hypot(up[0], up[1]);
  up = n > 1e-6 ? [up[0] / n, up[1] / n] : [0, -1];
  const size = Math.max(n, 1.3 * h(5, 17), 1e-3);
  let right = [-up[1], up[0]];
  if ((p[5][0] - p[17][0]) * right[0] + (p[5][1] - p[17][1]) * right[1] > 0) right = [-right[0], -right[1]];
  const k = out / (CROP * size);
  const c = [p[0][0] + up[0] * 0.95 * size, p[0][1] + up[1] * 0.95 * size];
  const a = [[right[0] * k, right[1] * k], [-up[0] * k, -up[1] * k]];
  return a.map(r => [r[0], r[1], out / 2 - (r[0] * c[0] + r[1] * c[1])]);
}

let cropCtx;
/** Découpe la main dans une image ou une vidéo : vignette 64x64 en gris. */
export function cropHand(source, w, h, p) {
  if (!cropCtx) {
    cropCtx = new OffscreenCanvas(128, 128).getContext("2d", { willReadFrequently: true });
  }
  const m = cropMatrix(p), g = cropCtx;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = "#000";
  g.fillRect(0, 0, 128, 128);
  // OpenCV compte les pixels par leur centre, le canvas par leur coin : décalage de 0,5.
  const e = r => r[2] + 0.5 - 0.5 * (r[0] + r[1]);
  g.setTransform(m[0][0], m[1][0], m[0][1], m[1][1], e(m[0]), e(m[1]));
  g.imageSmoothingQuality = "medium";
  g.drawImage(source, 0, 0, w, h);
  const px = g.getImageData(0, 0, 128, 128).data, out = new Uint8Array(WIN * WIN);
  for (let y = 0; y < WIN; y++) for (let x = 0; x < WIN; x++) {
    let s = 0;
    for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
      const q = ((2 * y + j) * 128 + 2 * x + i) * 4;
      s += 0.299 * px[q] + 0.587 * px[q + 1] + 0.114 * px[q + 2];
    }
    out[y * WIN + x] = Math.floor(s / 4 + 0.5);
  }
  return out;
}

/** HOG identique à skimage : 9 orientations, cellules 8x8, blocs 2x2, L2-Hys. */
export function hog(img) {
  const N = WIN, C = 8, B = 9, cells = new Float64Array(C * C * B);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const gy = y > 0 && y < N - 1 ? img[(y + 1) * N + x] - img[(y - 1) * N + x] : 0;
    const gx = x > 0 && x < N - 1 ? img[y * N + x + 1] - img[y * N + x - 1] : 0;
    if (!gx && !gy) continue;
    let a = Math.atan2(gy, gx) * 180 / Math.PI % 180;
    if (a < 0) a += 180;
    if (a >= 180) a -= 180;
    cells[((y >> 3) * C + (x >> 3)) * B + Math.min(B - 1, Math.floor(a / 20))] += Math.hypot(gx, gy) / 64;
  }
  const out = new Float32Array(1764), v = new Float64Array(36);
  let k = 0;
  for (let r = 0; r < C - 1; r++) for (let c = 0; c < C - 1; c++) {
    let q = 0;
    for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) for (let b = 0; b < B; b++)
      v[q++] = cells[((r + i) * C + c + j) * B + b];
    for (let pass = 0; pass < 2; pass++) {
      let s = 1e-10;
      for (const e of v) s += e * e;
      s = Math.sqrt(s);
      for (let i = 0; i < 36; i++) v[i] = pass ? v[i] / s : Math.min(0.2, v[i] / s);
    }
    for (const e of v) out[k++] = e;
  }
  out.cells = cells;
  return out;
}

/** Valeur f(x) de chaque SVM : > 0 doigt levé, < 0 plié, entre -1 et 1 dans la marge. */
export function decide(model, features) {
  return model.svm.map((s, f) => {
    const x = Array.isArray(features[0]) ? features[f] : features;
    if (model.kernel === "linear") {
      let v = s.b;
      for (let i = 0; i < s.w.length; i++) v += s.w[i] * x[i];
      return v;
    }
    const n = s.mean.length, z = new Float64Array(n);
    for (let i = 0; i < n; i++) z[i] = (x[i] - s.mean[i]) / s.scale[i];
    let v = s.b;
    for (let j = 0; j < s.alpha.length; j++) {
      let d = 0;
      for (let i = 0, o = j * n; i < n; i++) { const e = z[i] - s.sv[o + i]; d += e * e; }
      v += s.alpha[j] * Math.exp(-s.gamma * d);
    }
    return v;
  });
}
