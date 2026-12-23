// Moteur sonore : Web Audio pur, aucun fichier son.

export const SOLFEGE = ["Do", "Do♯", "Ré", "Ré♯", "Mi", "Fa", "Fa♯", "Sol", "Sol♯", "La", "La♯", "Si"];

export const SCALES = {
  majeur:       { label: "majeure",      steps: [0, 2, 4, 5, 7, 9, 11] },
  pentatonique: { label: "pentatonique", steps: [0, 3, 5, 7, 10] },
  hijaz:        { label: "hijaz",        steps: [0, 1, 4, 5, 7, 8, 10] },
  blues:        { label: "blues",        steps: [0, 3, 5, 6, 7, 10] },
};
export const INSTRUMENTS = { piano: "Piano électrique", synthe: "Synthé", corde: "Corde pincée", cloche: "Cloche" };

/** Note MIDI du n-ième degré (0 = premier) d'une gamme qui part du Do central. */
export function midiOf(scale, degree, root = 60) {
  const s = SCALES[scale].steps;
  return root + 12 * Math.floor(degree / s.length) + s[degree % s.length];
}
export const freqOf = midi => 440 * 2 ** ((midi - 69) / 12);
export const nameOf = midi => SOLFEGE[((midi % 12) + 12) % 12];

export class Synth {
  constructor(ctx = new AudioContext({ latencyHint: "interactive" })) {
    this.ctx = ctx;
    this.instrument = "piano";
    this.voices = new Map();
    this.bright = 0.6;
    this.strings = new Map();
    const c = ctx;
    this.master = c.createGain();
    this.master.gain.value = 0.75;
    this.tone = c.createBiquadFilter();
    this.tone.type = "lowpass";
    this.tone.frequency.value = 5200;
    const comp = c.createDynamicsCompressor();
    comp.threshold.value = -16; comp.ratio.value = 5; comp.attack.value = 0.003; comp.release.value = 0.18;
    const wet = c.createGain(), rev = c.createConvolver();
    wet.gain.value = 0.3;
    rev.buffer = this.#room(2.4);
    this.bus = c.createGain();
    this.bus.connect(this.tone);
    this.tone.connect(this.master);
    this.tone.connect(rev).connect(wet).connect(this.master);
    this.drums = c.createGain();
    this.drums.gain.value = 0.7;
    this.drums.connect(this.master);
    // Dernier rempart : un accord de dix notes ne doit jamais saturer.
    const soft = c.createWaveShaper();
    soft.curve = Float32Array.from({ length: 2049 }, (_, i) => Math.tanh((i / 1024 - 1) * 2) * 0.98);
    const half = c.createGain();
    half.gain.value = 0.5;      // le WaveShaper n'accepte que [-1, 1] : on lui donne x/2, la courbe calcule tanh(x)
    this.master.connect(comp).connect(half).connect(soft).connect(c.destination);
    this.noise = c.createBuffer(1, c.sampleRate, c.sampleRate);
    const d = this.noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }

  #room(sec) {
    const n = this.ctx.sampleRate * sec | 0, b = this.ctx.createBuffer(2, n, this.ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = b.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < n; i++) {
        const k = i / n;
        lp += (Math.random() * 2 - 1 - lp) * (0.75 - 0.6 * k);
        d[i] = lp * (1 - k) ** 3;
      }
    }
    return b;
  }

  /** Brillance 0..1 : suit la hauteur de la main. */
  setBrightness(v) {
    this.bright += (v - this.bright) * 0.2;
    this.tone.frequency.setTargetAtTime(700 * 2 ** (this.bright * 4.2), this.ctx.currentTime, 0.04);
  }

  noteOn(key, midi, vel = 0.8, pan = 0, when = 0, instrument = this.instrument) {
    this.noteOff(key, when);
    const c = this.ctx, t = Math.max(when, c.currentTime), f = freqOf(midi);
    const out = c.createGain(), p = c.createStereoPanner();
    p.pan.value = pan;
    out.connect(p).connect(this.bus);
    const v = { out, nodes: [], release: 0.25, midi };
    this[`_${instrument}`](v, f, vel, t);
    this.voices.set(key, v);
  }

  noteOff(key, when = 0) {
    const v = this.voices.get(key);
    if (!v) return;
    this.voices.delete(key);
    const t = Math.max(when, this.ctx.currentTime);
    v.out.gain.cancelAndHoldAtTime ? v.out.gain.cancelAndHoldAtTime(t) : v.out.gain.cancelScheduledValues(t);
    v.out.gain.setTargetAtTime(0, t, v.release / 3);
    for (const n of v.nodes) n.stop(t + v.release * 3);
  }

  allOff() { for (const k of [...this.voices.keys()]) this.noteOff(k); }

  #osc(v, type, f, t, detune = 0) {
    const o = this.ctx.createOscillator();
    o.type = type; o.frequency.value = f; o.detune.value = detune;
    o.start(t);
    v.nodes.push(o);
    return o;
  }

  #fm(v, f, ratio, index, tau, t, dest) {
    const car = this.#osc(v, "sine", f, t), mod = this.#osc(v, "sine", f * ratio, t), g = this.ctx.createGain();
    g.gain.setValueAtTime(f * index, t);
    g.gain.setTargetAtTime(f * index * 0.08, t, tau);
    mod.connect(g).connect(car.frequency);
    car.connect(dest);
  }

  _piano(v, f, vel, t) {
    const g = v.out.gain, a = this.ctx.createGain();
    a.gain.value = 0.35;
    a.connect(v.out);
    this.#fm(v, f, 1, 1.6 * vel, 0.35, t, v.out);
    this.#fm(v, f, 14, 0.5 * vel, 0.03, t, a);
    g.setValueAtTime(0, t);
    g.linearRampToValueAtTime(0.42 * vel, t + 0.004);
    g.setTargetAtTime(0.05 * vel, t + 0.004, 1.1);
    v.release = 0.35;
  }

  _synthe(v, f, vel, t) {
    const lp = this.ctx.createBiquadFilter();
    lp.type = "lowpass"; lp.Q.value = 5;
    lp.frequency.setValueAtTime(f * 1.5, t);
    lp.frequency.linearRampToValueAtTime(f * 7, t + 0.05);
    lp.frequency.setTargetAtTime(f * 3.2, t + 0.05, 0.25);
    for (const d of [-9, 0, 8]) this.#osc(v, "sawtooth", f, t, d).connect(lp);
    this.#osc(v, "square", f / 2, t).connect(lp);
    lp.connect(v.out);
    const g = v.out.gain;
    g.setValueAtTime(0, t);
    g.linearRampToValueAtTime(0.15 * vel, t + 0.012);
    g.setTargetAtTime(0.11 * vel, t + 0.03, 0.2);
    v.release = 0.4;
  }

  /** Karplus-Strong : un bruit court qui tourne dans une boucle filtrée, comme une vraie corde. */
  _corde(v, f, vel, t) {
    const sr = this.ctx.sampleRate;
    let b = this.strings.get(f);
    if (!b) {
      const n = sr * 3 | 0, N = sr / f - 0.5, L = Math.floor(N), fr = N - L;
      b = this.ctx.createBuffer(1, n, sr);
      const d = b.getChannelData(0);
      for (let i = 0; i <= L + 1; i++) d[i] = Math.random() * 2 - 1;
      const at = i => (i < 0 ? 0 : d[i]);
      const damp = Math.min(0.9995, 0.9925 + 0.006 * Math.min(1, 220 / f) + 0.0005);
      for (let i = L + 2; i < n; i++) {
        const a = at(i - L) * (1 - fr) + at(i - L - 1) * fr, z = at(i - L - 1) * (1 - fr) + at(i - L - 2) * fr;
        d[i] = damp * 0.5 * (a + z);
      }
      this.strings.set(f, b);
    }
    const s = this.ctx.createBufferSource();
    s.buffer = b;
    s.connect(v.out);
    s.start(t);
    v.nodes.push(s);
    v.out.gain.setValueAtTime(1.3 * vel, t);
    v.release = 0.5;
  }

  _cloche(v, f, vel, t) {
    this.#fm(v, f, 3.5, 2.2 * vel, 0.6, t, v.out);
    this.#fm(v, f * 2, 1.41, 0.8, 0.25, t, v.out);
    const g = v.out.gain;
    g.setValueAtTime(0, t);
    g.linearRampToValueAtTime(0.24 * vel, t + 0.002);
    g.setTargetAtTime(0.0001, t + 0.002, 0.9);
    v.release = 1.6;
  }

  drum(kind, t) {
    const c = this.ctx, g = c.createGain();
    g.connect(this.drums);
    if (kind === "kick") {
      const o = c.createOscillator();
      o.frequency.setValueAtTime(150, t);
      o.frequency.exponentialRampToValueAtTime(46, t + 0.09);
      g.gain.setValueAtTime(0.9, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.32);
      o.connect(g); o.start(t); o.stop(t + 0.34);
      return;
    }
    const s = c.createBufferSource(), f = c.createBiquadFilter(), long = kind === "clap" ? 0.16 : 0.045;
    s.buffer = this.noise;
    f.type = kind === "clap" ? "bandpass" : "highpass";
    f.frequency.value = kind === "clap" ? 1700 : 8200;
    g.gain.setValueAtTime(kind === "clap" ? 0.5 : 0.16, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + long);
    s.connect(f).connect(g);
    s.start(t, Math.random() * 0.5); s.stop(t + long + 0.02);
  }
}

/** Boîte à rythme et boucleur, calés sur l'horloge audio. */
export class Groove {
  constructor(synth, bpm = 96) {
    this.synth = synth;
    this.step = 60 / bpm / 4;
    this.bars = 2;
    this.beat = false;
    this.rec = null;       // { start, notes }
    this.loops = [];
    this.playing = false;
    this.fired = [];       // notes de boucle à dessiner
  }
  get length() { return this.step * 16 * this.bars; }
  get now() { return this.synth.ctx.currentTime; }

  start() {
    if (this.playing) return;
    this.playing = true;
    // On démarre à la 2e mesure : une boucle enregistrée à froid commence après une mesure de décompte.
    this.i = 16;
    this.t0 = this.now + 0.08 - 16 * this.step;
    this.timer = setInterval(() => this.tick(), 25);
  }
  stopIfIdle() {
    if (this.beat || this.rec || this.loops.length) return;
    clearInterval(this.timer);
    this.playing = false;
  }
  toggleBeat() {
    this.beat = !this.beat;
    this.beat ? this.start() : this.stopIfIdle();
  }
  /** Enregistre 2 mesures après un décompte, puis les rejoue en boucle. */
  toggleRec() {
    if (this.rec) { this.rec = null; this.stopIfIdle(); return; }
    this.start();
    const n = Math.ceil((this.now + 0.3 - this.t0) / this.length);
    this.rec = { start: this.t0 + n * this.length, notes: [], open: new Map() };
  }
  clear() { this.loops = []; this.rec = null; this.stopIfIdle(); }

  noteOn(key, midi, vel, pan, color) {
    const r = this.rec, t = this.now;
    if (!r || t < r.start - 0.12) return;
    const n = { at: Math.max(0, t - r.start), dur: 0.2, midi, vel, pan, color, inst: this.synth.instrument };
    r.notes.push(n);
    r.open.set(key, n);
  }
  noteOff(key) {
    const n = this.rec?.open.get(key);
    if (!n) return;
    n.dur = Math.max(0.1, this.now - this.rec.start - n.at);
    this.rec.open.delete(key);
  }

  #fire(loop, j, at) {
    const n = loop.notes[j], key = `${loop.id}-${j}`;
    this.synth.noteOn(key, n.midi, n.vel * 0.8, n.pan, at, n.inst);
    this.synth.noteOff(key, at + n.dur);
    this.fired.push({ at, dur: n.dur, color: n.color, midi: n.midi });
  }

  tick() {
    const r = this.rec, end = r && r.start + this.length;
    if (r && this.now >= end) {
      for (const n of r.open.values()) n.dur = Math.max(0.1, this.length - n.at);
      this.rec = null;
      if (r.notes.length) {
        const loop = { notes: r.notes, id: `loop${Math.round(end * 1000)}` }, done = this.t0 + this.i * this.step;
        this.loops.push(loop);
        // Les pas déjà planifiés juste après la fin de l'enregistrement sont rattrapés ici.
        loop.notes.forEach((n, j) => end + n.at < done && this.#fire(loop, j, end + n.at));
      }
      this.stopIfIdle();
    }
    if (!this.playing) return;
    while (this.t0 + this.i * this.step < this.now + 0.12) {
      const t = this.t0 + this.i * this.step, k = this.i % 16;
      if (this.beat) {
        if (k === 0 || k === 7 || k === 10) this.synth.drum("kick", t);
        if (k === 4 || k === 12) this.synth.drum("clap", t);
        if (k % 2 === 0) this.synth.drum("hat", t);
      } else if (this.rec && k % 4 === 0) this.synth.drum(k ? "hat" : "clap", t);     // décompte
      const from = (this.i % (16 * this.bars)) * this.step;
      for (const loop of this.loops) loop.notes.forEach((n, j) => {
        if (n.at >= from && n.at < from + this.step) this.#fire(loop, j, t + n.at - from);
      });
      this.i++;
    }
  }
}
