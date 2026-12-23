// Digitale : caméra -> track.js (points de la main, 5 SVM par main) -> notes, rubans et clavier.
import { Groove, INSTRUMENTS, SCALES, Synth, freqOf, midiOf, nameOf } from "./music.js";

const $ = id => document.getElementById(id);
const cam = $("cam"), stage = $("stage"), g = stage.getContext("2d");
const TIPS = [4, 8, 12, 16, 20];
const BONES = [[0, 1, 2, 3, 4], [0, 5, 6, 7, 8], [5, 9, 10, 11, 12], [9, 13, 14, 15, 16], [13, 17, 18, 19, 20], [0, 17]];
const NAMES = ["Pouce", "Index", "Majeur", "Annulaire", "Auriculaire"];
// Couleur de chaque demi-ton, d'après le code utilisé en éveil musical (Do rouge, Mi jaune...).
const COLORS = ["#e8112d", "#f2542d", "#ff7a00", "#ffa800", "#ffd400", "#8cd600", "#2fb84c", "#00a88f", "#00a0d6", "#4a66ff", "#8f45e0", "#e5319b"];
const colorOf = midi => COLORS[midi % 12];
const DARK_TEXT = new Set(["#ff7a00", "#ffa800", "#ffd400", "#8cd600"]);

// Partitions en degrés de la gamme (1 = Do) et durées. Toutes dans le domaine public.
const SONGS = {
  joie: ["Ode à la joie", "3 3 4 5 5 4 3 2 1 1 2 3 3: 2. 2: 3 3 4 5 5 4 3 2 1 1 2 3 2: 1. 1:"],
  lune: ["Au clair de la lune", "1 1 1 2 3: 2: 1 3 2 2 1: 1 1 1 2 3: 2: 1 3 2 2 1:"],
  jingle: ["Jingle Bells", "3 3 3: 3 3 3: 3 5 1 2 3: 4 4 4 4 4 3 3 3 3 2 2 3 2: 5:"],
};
const parseSong = s => s.split(" ").map(x => ({ deg: parseInt(x) - 1, len: x.endsWith(":") ? 2 : x.endsWith(".") ? 0.5 : 1 }));

const S = {
  mode: "doigts", scale: "majeur", model: "geo", hood: false, song: null, step: 0, stepAt: 0,
  hands: { R: null, L: null }, held: new Map(), ribbons: [], models: null, ms: { detect: 0, svm: 0, total: 0 }, count: { n: 0, since: 0, cur: 0 },
};
let synth, groove, worker, W = 0, H = 0, dpr = 1, view = { s: 1, x: 0, y: 0 };

/* ---------- Notes ---------- */

const midiFor = degree => midiOf(S.scale, degree);
// Main droite : notes 1 à 5 du pouce à l'auriculaire. Main gauche : notes 6 à 10.
const degreeFor = (side, finger) => (side === "R" ? 0 : 5) + finger;

function play(key, degree, sources, vel) {
  const midi = midiFor(degree), color = colorOf(midi), pan = Math.max(-0.7, Math.min(0.7, (sources()[0]?.x / W || 0.5) * 1.4 - 0.7));
  stop(key);
  synth.noteOn(key, midi, vel, pan);
  groove.noteOn(key, midi, vel, pan, color);
  const rib = sources().map((_, i) => ({ get: () => sources()[i], color, freq: freqOf(midi), born: performance.now(), pts: [], on: true, vel }));
  S.ribbons.push(...rib);
  S.held.set(key, { degree, midi, color, rib });
  if (S.song && SONG()[S.step]?.deg === degree) advance();
}
function stop(key) {
  const h = S.held.get(key);
  if (!h) return;
  synth.noteOff(key);
  groove.noteOff(key);
  for (const r of h.rib) r.on = false;
  S.held.delete(key);
}
const stopAll = () => { for (const k of [...S.held.keys()]) stop(k); S.count = { n: 0, since: 0, cur: 0 }; };

const songs = Object.fromEntries(Object.entries(SONGS).map(([k, v]) => [k, parseSong(v[1])]));
const SONG = () => songs[S.song];
function advance() {
  S.step++;
  S.stepAt = performance.now();
  if (S.step >= SONG().length) { S.done = performance.now(); S.step = 0; }
}

/* ---------- Des SVM aux notes ---------- */

/** La marge du SVM sert d'hystérésis : on ne change d'état qu'en la traversant entièrement. */
function updateHand(side, h, F, t) {
  const m = S.models[S.model];
  h.f = h.f ? h.f.map((v, i) => v + (F[i] - v) * 0.6) : F.slice();
  h.raw = F;
  h.up ??= [false, false, false, false, false];
  h.changed ??= [0, 0, 0, 0, 0];
  for (let i = 0; i < 5; i++) {
    const want = h.up[i] ? h.f[i] > -m.margin : h.f[i] > m.margin;
    if (want === h.up[i] || t - h.changed[i] < 50) continue;
    h.up[i] = want;
    h.changed[i] = t;
    if (S.mode !== "doigts") continue;
    const key = side + i;
    if (want) play(key, degreeFor(side, i), () => [tipOf(side, i)], 0.6 + 0.4 * Math.min(1, Math.max(0, h.speed / 2)));
    else stop(key);
  }
}
const tipOf = (side, i) => { const h = S.hands[side]; return h && { x: h.px[TIPS[i]].x, y: h.px[TIPS[i]].y, size: h.size }; };

function updateCount(t) {
  const c = S.count, tips = [];
  for (const side of ["R", "L"]) S.hands[side]?.up?.forEach((u, i) => u && tips.push([side, i]));
  if (tips.length !== c.n) { c.n = tips.length; c.since = t; }
  // On attend que le compte soit stable : passer de 1 à 3 doigts ne doit pas jouer 2.
  if (c.n === c.cur || t - c.since < (c.n ? 90 : 60)) return;
  stop("count");
  c.cur = c.n;
  if (c.n) play("count", c.n - 1, () => tips.map(([s, i]) => tipOf(s, i)), 0.85);
}

/* ---------- Suivi des mains ---------- */

let busy = false;
/** Envoie l'image la plus récente au fil d'arrière-plan, dès qu'il est libre. */
async function capture() {
  const again = () => cam.requestVideoFrameCallback ? cam.requestVideoFrameCallback(capture) : requestAnimationFrame(capture);
  if (!busy && cam.readyState >= 2 && !document.hidden) {
    busy = true;
    try {
      const t = performance.now(), k = Math.min(1, 960 / cam.videoWidth);
      const image = await createImageBitmap(cam, { resizeWidth: Math.round(cam.videoWidth * k), resizeHeight: Math.round(cam.videoHeight * k), resizeQuality: "low" });
      worker.postMessage({ image, model: S.model, inspect: S.hood, t }, [image]);
    } catch { busy = false; }
  }
  again();
}

function receive({ hands: found, model, t, ms }) {
  busy = false;
  if (model !== S.model) return;      // image calculée avant un changement de modèle
  const now = performance.now(), vw = cam.videoWidth, vh = cam.videoHeight, bright = [];
  // Deux mains du même côté : on tranche avec leur position (image non miroir : main droite à gauche).
  if (found.length === 2 && found[0].side === found[1].side) {
    found.sort((a, b) => a.points[9][0] - b.points[9][0]);
    found[0].side = "R"; found[1].side = "L";
  }
  for (const side of ["R", "L"]) {
    const f = found.find(x => x.side === side), old = S.hands[side];
    if (!f) {
      if (old && now - old.seen > 160) {
        S.hands[side] = null;
        for (let i = 0; i < 5; i++) stop(side + i);
      }
      continue;
    }
    const h = old ?? {};
    // La vitesse de dépliage du doigt donne la force de la note.
    const dt = Math.max(8, t - (h.t ?? t - 33)) / 1000;
    h.speed = h.ext ? Math.max(...f.ext.map((v, i) => (v - h.ext[i]) / dt)) : 1;
    Object.assign(h, { seen: now, t, ext: f.ext, crop: f.crop, cells: f.cells });
    h.goal = f.points.map(([x, y]) => ({ x: W - (view.x + x * vw * view.s), y: view.y + y * vh * view.s }));
    h.px ??= h.goal.map(p => ({ ...p }));
    h.size = Math.max(Math.hypot(h.goal[0].x - h.goal[9].x, h.goal[0].y - h.goal[9].y), 1.3 * Math.hypot(h.goal[5].x - h.goal[17].x, h.goal[5].y - h.goal[17].y));
    S.hands[side] = h;
    updateHand(side, h, f.f, now);
    bright.push(1 - h.goal[9].y / H);
  }
  if (S.mode === "compter") updateCount(now);
  if (bright.length) synth.setBrightness(Math.min(1, Math.max(0, bright.reduce((a, b) => a + b) / bright.length)));
  const avg = (k, v) => S.ms[k] += (v - S.ms[k]) * 0.1;
  avg("detect", ms.detect); avg("svm", ms.svm); avg("total", now - t);
  S.results = (S.results ?? 0) + 1;
}

/** L'image tourne à 60 Hz, le suivi un peu moins : la main dessinée glisse vers sa dernière position connue. */
function glide(dt) {
  const k = 1 - Math.exp(-dt / 28);
  for (const h of [S.hands.R, S.hands.L]) h?.px.forEach((p, i) => { p.x += (h.goal[i].x - p.x) * k; p.y += (h.goal[i].y - p.y) * k; });
}

/* ---------- Dessin ---------- */

function resize() {
  dpr = Math.min(1.5, devicePixelRatio || 1);
  W = innerWidth; H = innerHeight;
  S.bar = $("bar").offsetHeight;
  document.documentElement.style.setProperty("--bar", S.bar + "px");
  stage.width = W * dpr; stage.height = H * dpr;
  if (!cam.videoWidth) return;
  const s = Math.max(W / cam.videoWidth, H / cam.videoHeight);
  view = { s, x: (W - cam.videoWidth * s) / 2, y: (H - cam.videoHeight * s) / 2 };
}

const RISE = 0.42;     // vitesse des rubans, en px par ms
function drawRibbons(t) {
  for (const r of S.ribbons) {
    if (r.on) {
      const p = r.get();
      if (p) { r.w = Math.max(12, Math.min(46, p.size * 0.2)); r.pts.push({ x: p.x, y: p.y, t }); }
    }
    while (r.pts.length > 1 && r.pts[0].y - (t - r.pts[0].t) * RISE < -60) r.pts.shift();
  }
  S.ribbons = S.ribbons.filter(r => r.on || (r.pts.length > 1 && r.pts.at(-1).y - (t - r.pts.at(-1).t) * RISE > -60));
  for (const r of S.ribbons) {
    if (r.pts.length < 2) continue;
    // Contour recalculé tous les 7 px : le ruban reste lisse même si l'image rame.
    const L = [], R = [], add = (x, y, at) => {
      // Il vibre comme une corde : plus vite pour les aigus, moins fort quand la note vieillit.
      const amp = 7 * Math.exp(-(at - r.born) / 900) + 1.5;
      const wob = Math.sin((y + t) * r.freq / 9000) * amp;
      const w = r.w / 2 * Math.min(1, (at - r.born) / 60 + 0.25);
      L.push([x + wob - w, y]); R.push([x + wob + w, y]);
    };
    for (let i = 0; i < r.pts.length; i++) {
      const p = r.pts[i], q = r.pts[i + 1], y = p.y - (t - p.t) * RISE;
      add(p.x, y, p.t);
      if (!q) break;
      const y2 = q.y - (t - q.t) * RISE, n = Math.floor(Math.abs(y2 - y) / 7);
      for (let k = 1; k < n; k++) add(p.x + (q.x - p.x) * k / n, y + (y2 - y) * k / n, p.t + (q.t - p.t) * k / n);
    }
    g.globalAlpha = r.on ? 0.94 : 0.8;
    g.fillStyle = r.color;
    g.beginPath();
    for (const [x, y] of L) g.lineTo(x, y);
    for (const [x, y] of R.reverse()) g.lineTo(x, y);
    g.fill();
  }
  g.globalAlpha = 1;
}

function drawLoops() {
  const now = synth.ctx.currentTime, base = H - laneHeight();
  groove.fired = groove.fired.filter(n => base - (now - n.at - n.dur) * RISE * 1000 > 0);
  for (const n of groove.fired) {
    if (now < n.at) continue;
    const x = keysWidth() * (0.06 + 0.88 * ((n.midi - 60) / 22)), top = base - (now - n.at) * RISE * 1000;
    const bottom = Math.min(base, base - (now - n.at - n.dur) * RISE * 1000);
    g.globalAlpha = 0.7;
    g.fillStyle = n.color;
    g.fillRect(x - 5, top, 10, bottom - top);
  }
  g.globalAlpha = 1;
}

function drawHand(side, h) {
  g.strokeStyle = "rgba(244,244,241,.75)";
  g.lineWidth = Math.max(1.5, h.size * 0.016);
  g.lineJoin = g.lineCap = "round";
  for (const b of BONES) { g.beginPath(); for (const i of b) g.lineTo(h.px[i].x, h.px[i].y); g.stroke(); }
  const r = Math.max(9, Math.min(30, h.size * 0.12));
  for (let i = 0; i < 5; i++) {
    const p = h.px[TIPS[i]], up = h.up?.[i];
    const held = S.mode === "compter" ? S.held.get("count") : S.held.get(side + i);
    const midi = S.mode === "compter" ? held?.midi : midiFor(degreeFor(side, i));
    const color = midi === undefined ? "#f4f4f1" : colorOf(midi);
    g.beginPath();
    g.arc(p.x, p.y, up ? r * 1.25 : r * 0.7, 0, 7);
    g.fillStyle = up ? color : "#0d0e10";
    g.fill();
    g.lineWidth = 2.5;
    g.strokeStyle = color;
    g.stroke();
    if (up && midi !== undefined) {
      g.font = `800 ${r * (S.scale === "majeur" ? 1.05 : 0.85)}px "Bricolage Grotesque"`;
      g.fillStyle = DARK_TEXT.has(color) ? "#0d0e10" : "#fff";
      g.textAlign = "center"; g.textBaseline = "middle";
      g.fillText(nameOf(midi), p.x, p.y + 1);
    }
  }
}

// Le panneau ouvert ne doit pas cacher de touches : le clavier se resserre.
const keysWidth = () => W - (S.hood && W > 900 ? 368 : 0);
const laneHeight = () => Math.max(120, Math.min(210, H * 0.22));
// À l'écran, l'ordre suit les mains de l'utilisateur : auriculaire gauche ... pouces ... auriculaire droit.
const laneOrder = () => S.mode === "compter" ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] : [9, 8, 7, 6, 5, 0, 1, 2, 3, 4];

function drawKeys(t) {
  const hL = laneHeight(), y0 = H - hL, w = keysWidth() / 10, order = laneOrder(), held = new Set([...S.held.values()].map(h => h.degree));
  const m = S.models[S.model], plot = v => y0 + hL * 0.68 - Math.max(-1, Math.min(1, v / (3 * m.margin))) * hL * 0.24;
  const want = S.song ? SONG()[S.step].deg : -1;
  g.textAlign = "center"; g.textBaseline = "alphabetic";
  g.fillStyle = "#0d0e10";
  g.fillRect(0, y0, W, hL);
  order.forEach((deg, k) => {
    const x = k * w, midi = midiFor(deg), color = colorOf(midi), on = held.has(deg);
    g.fillStyle = on ? color : "#16181b";
    g.fillRect(x, y0, w - 2, hL);
    g.fillStyle = color;
    g.fillRect(x, y0, w - 2, 6);
    if (deg === want && !on) {
      g.globalAlpha = 0.35 + 0.2 * Math.sin(t / 160);
      g.fillRect(x, y0, w - 2, hL);
      g.globalAlpha = 1;
    }
    g.fillStyle = on && DARK_TEXT.has(color) ? "#0d0e10" : "#f4f4f1";
    g.font = `800 ${Math.min(34, Math.max(13, w * 0.27))}px "Bricolage Grotesque"`;
    g.fillText(nameOf(midi) + (midi >= 72 ? "’" : ""), x + w / 2, y0 + hL * 0.27);
    if (S.mode === "compter") {
      const small = w < 80;     // téléphone : le chiffre seul, assez grand pour être lu
      g.font = `600 ${small ? 17 : Math.min(18, w * 0.15)}px "Bricolage Grotesque"`;
      g.fillText(small ? deg + 1 : `${deg + 1} doigt${deg ? "s" : ""}`, x + w / 2, y0 + hL * 0.62);
      return;
    }
    // Le clavier est aussi un graphique : la valeur f(x) du SVM de ce doigt et sa marge.
    const side = deg < 5 ? "R" : "L", h = S.hands[side], ink = on ? (DARK_TEXT.has(color) ? "#0d0e10" : "#fff") : "#8b9097";
    const a = plot(m.margin), b = plot(-m.margin);
    g.fillStyle = on ? "rgba(0,0,0,.14)" : "#24272b";
    g.fillRect(x + w * 0.14, a, w * 0.72 - 2, b - a);
    g.fillStyle = ink;
    g.fillRect(x + w * 0.14, plot(0) - 0.5, w * 0.72 - 2, 1);
    if (h?.f) {
      g.beginPath();
      g.arc(x + w / 2, plot(h.f[deg % 5]), Math.min(9, Math.max(5, w * 0.08)), 0, 7);
      g.fillStyle = on ? ink : color;
      g.fill();
    }
  });
}

/** Partition guidée : la prochaine note attend, posée sur sa touche, qu'on la joue. */
function drawSong(t) {
  const notes = SONG(), base = H - laneHeight(), w = keysWidth() / 10, order = laneOrder(), unit = Math.min(62, H * 0.075);
  let y = base - 8 - Math.max(0, 1 - (t - S.stepAt) / 160) * unit;
  for (let i = S.step; i < Math.min(notes.length, S.step + 7) && y > H * 0.2; i++) {
    const n = notes[i], h = unit * n.len ** 0.6, midi = midiFor(n.deg), x = order.indexOf(n.deg) * w;
    g.globalAlpha = i === S.step ? 1 : 0.62 - (i - S.step) * 0.07;
    g.fillStyle = colorOf(midi);
    g.fillRect(x + w * 0.12, y - h + 4, w * 0.76 - 2, h - 4);
    if (i === S.step) {
      g.strokeStyle = "#f4f4f1"; g.lineWidth = 3;
      g.strokeRect(x + w * 0.12, y - h + 4, w * 0.76 - 2, h - 4);
    }
    y -= h;
  }
  g.globalAlpha = 1;
  g.textAlign = "left"; g.textBaseline = "alphabetic";
  g.fillStyle = "#f4f4f1";
  g.font = '600 18px "Bricolage Grotesque"';
  const done = S.done && t - S.done < 3500;
  g.fillText(done ? "Bravo, morceau terminé !" : `${SONGS[S.song][0]}  ${S.step + 1} / ${notes.length}`, 18, S.bar + 32);
}

/* ---------- Sous le capot ---------- */

function drawHood() {
  const h = S.hands.R ?? S.hands.L, m = S.models[S.model];
  if (h?.crop) {
    const c = $("v-crop").getContext("2d"), im = c.createImageData(64, 64);
    h.crop.forEach((v, i) => im.data.set([v, v, v, 255], i * 4));
    c.putImageData(im, 0, 0);
    const q = $("v-hog").getContext("2d");
    q.fillStyle = "#000"; q.fillRect(0, 0, 256, 256);
    q.lineWidth = 2.4;
    const cells = h.cells, max = Math.max(...cells, 1e-6);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) for (let b = 0; b < 9; b++) {
      const v = (cells[(y * 8 + x) * 9 + b] / max) ** 0.6;
      if (v < 0.12) continue;
      const a = (b * 20 + 10) * Math.PI / 180, dx = -Math.sin(a) * 15 * v, dy = Math.cos(a) * 15 * v;
      q.strokeStyle = `rgba(244,244,241,${v})`;
      q.beginPath(); q.moveTo(x * 32 + 16 - dx, y * 32 + 16 - dy); q.lineTo(x * 32 + 16 + dx, y * 32 + 16 + dy); q.stroke();
    }
  }
  const c = $("v-svm").getContext("2d"), X = v => 380 + Math.max(-1, Math.min(1, v / (4 * m.margin))) * 205;
  c.clearRect(0, 0, 600, 330);
  c.fillStyle = "#24272b"; c.fillRect(X(-m.margin), 0, X(m.margin) - X(-m.margin), 290);
  c.strokeStyle = "#3a3e44"; c.lineWidth = 2;
  c.save(); c.beginPath(); c.rect(X(-m.margin), 0, X(m.margin) - X(-m.margin), 290); c.clip();
  for (let x = 0; x < 900; x += 14) { c.beginPath(); c.moveTo(x, 0); c.lineTo(x - 290, 290); c.stroke(); }
  c.restore();
  c.font = '600 22px "Bricolage Grotesque"'; c.textBaseline = "middle";
  NAMES.forEach((n, i) => {
    const y = 30 + i * 57, side = h && h === S.hands.R ? "R" : "L", col = colorOf(midiFor(degreeFor(side, i)));
    c.fillStyle = "#f4f4f1"; c.textAlign = "left"; c.fillText(n, 0, y);
    c.strokeStyle = "#565b62"; c.beginPath(); c.moveTo(170, y); c.lineTo(590, y); c.stroke();
    if (!h?.f) return;
    c.beginPath(); c.arc(X(h.f[i]), y, 13, 0, 7);
    c.fillStyle = h.up[i] ? col : "#16181b"; c.fill();
    c.strokeStyle = col; c.lineWidth = 4; c.stroke(); c.lineWidth = 2;
  });
  c.fillStyle = "#b4b8bd"; c.font = '20px "Bricolage Grotesque"'; c.textAlign = "center";
  const lab = String(m.margin).replace(".", ",");
  c.fillText("plié", 205, 314); c.fillText("−" + lab, X(-m.margin), 314); c.fillText("+" + lab, X(m.margin), 314); c.fillText("levé", 565, 314);
  $("timing").textContent = `Par image : main ${S.ms.detect.toFixed(0)} ms, SVM ${S.ms.svm.toFixed(1).replace(".", ",")} ms, de la caméra à la note ${S.ms.total.toFixed(0)} ms.`;
}

let last = 0;
function frame(t) {
  requestAnimationFrame(frame);
  t = performance.now();
  glide(Math.min(100, t - last));
  last = t;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  drawLoops();
  drawRibbons(t);
  for (const s of ["L", "R"]) if (S.hands[s]) drawHand(s, S.hands[s]);
  if (S.song) drawSong(t);
  drawKeys(t);
  if (S.hood) drawHood();
  const none = !S.hands.R && !S.hands.L;
  if (!none) S.lastSeen = t;
  $("hint").hidden = !(none && t - (S.lastSeen ?? 0) > 1500);
  $("hint").textContent = "Montre ta main à la caméra, poing fermé, puis lève un doigt.";
  const rec = groove.rec, L = $("loop");
  L.className = rec ? (synth.ctx.currentTime < rec.start ? "wait" : "rec") : "";
  L.firstChild.textContent = rec ? (L.className === "wait" ? `Dans ${Math.ceil((rec.start - synth.ctx.currentTime) / (groove.step * 4))}… ` : "Enregistre… ") : "Boucle ";
  $("clear").hidden = !groove.loops.length;
}

/* ---------- Commandes ---------- */

const press = (sel, attr, v) => document.querySelectorAll(sel).forEach(b => b.setAttribute("aria-pressed", b.dataset[attr] === v));
const pct = v => (v * 100).toFixed(1).replace(".", ",") + "\u00a0%";
function setMode(m) { stopAll(); S.mode = m; press("[data-mode]", "mode", m); }
function setModel(m) {
  stopAll();
  S.model = m;
  for (const s of ["R", "L"]) if (S.hands[s]) S.hands[s].f = S.hands[s].up = undefined;
  press("[data-model]", "model", m);
  const k = S.models[m].metrics;
  $("m-text").textContent = `Sur ${k.n} photos de personnes jamais vues : ${pct(k.doigt)} des doigts bien classés, ${pct(k.main)} des mains entièrement justes.`;
}
function setSong(k) {
  stopAll();
  S.song = k || null; S.step = 0; S.stepAt = S.done = 0;
  if (S.song) { S.scale = "majeur"; $("scale").value = "majeur"; }
  $("song").value = k || "";
}
function toggleBeat() { groove.toggleBeat(); $("beat").setAttribute("aria-pressed", groove.beat); }
function toggleHood() { S.hood = !S.hood; $("panel").hidden = !S.hood; $("hood").setAttribute("aria-pressed", S.hood); }

function wire() {
  const fill = (el, items) => { for (const [v, l] of items) el.add(new Option(l, v)); };
  fill($("scale"), Object.entries(SCALES).map(([k, v]) => [k, innerWidth < 600 ? v.label[0].toUpperCase() + v.label.slice(1) : "Gamme " + v.label]));
  fill($("inst"), Object.entries(INSTRUMENTS));
  fill($("song"), [["", "Jeu libre"], ...Object.entries(SONGS).map(([k, v]) => [k, v[0]])]);
  $("scale").onchange = e => { stopAll(); if (e.target.value !== "majeur") setSong(""); S.scale = e.target.value; e.target.blur(); };
  $("inst").onchange = e => { synth.instrument = e.target.value; e.target.blur(); };
  $("song").onchange = e => { setSong(e.target.value); e.target.blur(); };
  document.querySelectorAll("[data-mode]").forEach(b => b.onclick = () => setMode(b.dataset.mode));
  document.querySelectorAll("[data-model]").forEach(b => b.onclick = () => setModel(b.dataset.model));
  $("beat").onclick = toggleBeat;
  $("loop").onclick = () => groove.toggleRec();
  $("clear").onclick = () => groove.clear();
  $("hood").onclick = toggleHood;
  addEventListener("keydown", e => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.target.tagName === "SELECT") return;
    const f = { b: toggleBeat, r: () => groove.toggleRec(), s: toggleHood, c: () => setMode(S.mode === "doigts" ? "compter" : "doigts"),
      m: () => setModel(S.model === "geo" ? "hog" : "geo"), f: () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen() }[e.key.toLowerCase()];
    if (f) { f(); e.preventDefault(); }
  });
  addEventListener("resize", resize);
  cam.addEventListener("resize", resize);      // téléphone tourné : la caméra change de format après la page
  // Personne ne touche l'écran en jouant : sans ça, le téléphone se mettrait en veille.
  const awake = () => navigator.wakeLock?.request("screen").catch(() => {});
  awake();
  // Onglet caché : le navigateur fige l'image, donc on coupe les notes tenues.
  document.addEventListener("visibilitychange", () => document.hidden ? stopAll() : awake());
}

function startWorker() {
  return startWorker.once ??= new Promise((ok, fail) => {
    worker = new Worker("track.js", { type: "module" });
    worker.onmessage = ({ data }) => data.ready ? ok(data.models) : data.error ? fail(new Error(data.error)) : receive(data);
    worker.onerror = e => fail(new Error(e.message || "le fil de calcul n'a pas démarré"));
    worker.postMessage({ init: true });
  }).catch(e => { startWorker.once = null; throw e; });
}

async function begin() {
  const go = $("go"), st = $("status");
  go.disabled = true;
  st.className = "";
  try {
    if (navigator.audioSession) navigator.audioSession.type = "playback";   // iPhone : joue même en mode silencieux
    synth ??= new Synth();
    groove ??= new Groove(synth);
    await synth.ctx.resume();
    st.textContent = "Autorise la caméra dans la fenêtre du navigateur.";
    if (!navigator.mediaDevices) throw new DOMException("", "InsecureContext");
    const loading = startWorker();
    loading.catch(() => {});
    cam.srcObject = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 }, facingMode: "user" }, audio: false });
    await cam.play();
    st.textContent = "Préparation du modèle. La première fois, il faut télécharger environ 24 Mo.";
    S.models = await loading;
    wire();
    setModel("geo");
    $("intro").hidden = true;
    $("bar").hidden = false;
    resize();
    S.lastSeen = last = performance.now();
    capture();
    frame();
  } catch (e) {
    console.error(e);
    go.disabled = false;
    st.className = "error";
    st.textContent = {
      NotAllowedError: "La caméra est bloquée. Autorise-la avec l'icône à gauche de l'adresse, puis réessaie.",
      NotFoundError: "Aucune caméra trouvée. Branche une webcam, puis réessaie.",
      NotReadableError: "La caméra est déjà utilisée par une autre application (Zoom, Teams…). Ferme-la, puis réessaie.",
      InsecureContext: "Le navigateur bloque la caméra sur cette adresse. Ouvre l'application avec python run.py.",
    }[e.name] ?? `Démarrage impossible : ${e.message}`;
  }
}

// Dix rubans d'accueil, aux couleurs des dix notes.
[34, 56, 70, 78, 60, 66, 88, 96, 84, 58].forEach((h, i) => {
  const e = document.createElement("i");
  e.style.cssText = `--h:${h}vh;--c:${colorOf(midiOf("majeur", i))};--d:${i * 45}ms`;
  $("strings").append(e);
});
$("go").onclick = begin;
// Le modèle se prépare dès l'ouverture de la page, une fois l'animation d'accueil finie.
setTimeout(() => startWorker().catch(e => console.warn(e)), 1500);
globalThis.digitale = S;
Object.defineProperty(S, "synth", { get: () => synth });
Object.defineProperty(S, "groove", { get: () => groove });
