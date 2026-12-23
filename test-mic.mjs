// Simulation réaliste du micro : signal de piano synthétique, spectres comme AnalyserNode (fenêtre de Blackman, dB),
// analyse toutes les 40 ms. Vérifie les deux défauts signalés : validation sans jouer, et note répétée ratée.
import assert from 'node:assert/strict';
import { createTracker, detect, levels, calibrate, RANGE } from './mic.js';

let DECAY = 1.8; const SR = 44100, N = 16384, FAST = 2048, f = m => 440 * 2 ** ((m - 69) / 12);
function signal(strikes, dur) { // strikes : [temps s, midi]
  const x = new Float64Array(Math.ceil(dur * SR));
  let seed = 7; const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647) - .5;
  for (let i = 0; i < x.length; i++) x[i] = rnd() * 2e-4; // bruit de pièce
  for (const [t0, m, amp = .25] of strikes) {
    for (let i = Math.floor(t0 * SR); i < x.length; i++) {
      const t = i / SR - t0; let v = 0;
      for (const [k, a] of [[1, 1], [2, .5], [3, .3], [4, .15]]) v += a * Math.sin(2 * Math.PI * f(m) * k * t) * Math.exp(-1.2 * k * t);
      x[i] += amp * v * Math.exp(-DECAY * t) * Math.min(1, t * 200);
    }
  }
  return x;
}
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) for (let k = 0, cr = 1, ci = 0; k < len / 2; k++) {
      const u = i + k, v = u + len / 2, tr = re[v] * cr - im[v] * ci, ti = re[v] * ci + im[v] * cr;
      re[v] = re[u] - tr; im[v] = im[u] - ti; re[u] += tr; im[u] += ti;
      [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
    }
  }
}
const win = Float64Array.from({ length: N }, (_, i) => .42 - .5 * Math.cos(2 * Math.PI * i / N) + .08 * Math.cos(4 * Math.PI * i / N));
function spectrum(x, end) {
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < N; i++) { const j = end - N + i; re[i] = j >= 0 ? x[j] * win[i] : 0; }
  fft(re, im);
  return Float32Array.from({ length: N / 2 }, (_, i) => 20 * Math.log10(Math.hypot(re[i], im[i]) / N + 1e-12));
}
const rms = (x, end) => { let e = 0; for (let j = end - FAST; j < end; j++) e += j >= 0 ? x[j] ** 2 : 0; return 10 * Math.log10(e / FAST + 1e-12); };

// expected : suite de midi attendus, l'un après l'autre (mode « pas à pas »). Rend les instants de validation.
function play(strikes, expected, dur) {
  const x = signal(strikes, dur), tr = createTracker(), hits = [];
  const floor = calibrate([spectrum(signal([], .5), N)]);
  let i = 0;
  for (let ms = 40; ms < dur * 1000; ms += 40) {
    const end = Math.floor(ms / 1000 * SR), spec = spectrum(x, end);
    tr.step(ms, rms(x, end), new Map(levels(spec, SR, N, RANGE).map((v, k) => [RANGE[k], v])));
    const m = expected[i];
    if (m != null && tr.confirm(ms, m, detect(spec, SR, N, new Set([m]), { floor }).has(m))) { hits.push([m, ms]); i++; }
  }
  return hits;
}
const C3 = 48, C4 = 60, D4 = 62, G4 = 67;
const names = h => h.map(x => x[0]);

const cas = [
  ['une frappe tenue : la 2e note identique ne se valide pas seule', [[.5, C4]], [C4, C4], [C4]],
  ['note rejouée 0,8 s après', [[.5, C4], [1.3, C4]], [C4, C4], [C4, C4]],
  ['répétitions rapides (0,35 s)', [[.5, C4], [.85, C4], [1.2, C4]], [C4, C4, C4], [C4, C4, C4]],
  ['mauvaise note pendant que la bonne résonne', [[.5, C4], [1.3, D4]], [C4, C4], [C4]],
  ['Sol non joué après un Do', [[.5, C4]], [C4, G4], [C4]],
  ['Sol qui résonne, on joue Do : le Sol suivant attend', [[.5, G4], [1.1, C4]], [G4, C4, G4], [G4, C4]],
  ['harmonique : l\'octave n\'est pas validée', [[.5, C3]], [C3, C4], [C3]],
  ['silence', [], [C4], []],
  ['mélodie', [[.5, C4], [1.2, G4], [1.9, C4]], [C4, G4, C4], [C4, G4, C4]],
];
let ko = 0;
for (const decay of [0.6, 1.8]) for (const [nom, strikes, expected, ok] of cas) {
  DECAY = decay; const h = play(strikes, expected, 3.2);
  if (String(names(h)) !== String(ok)) { ko++; console.log('ÉCHEC', decay, nom, '→', h.map(x => x.join('@')).join(' ')); }
}
assert.equal(ko, 0, ko + ' cas en échec');
DECAY = 1.8;
const lat = play([[.5, C4]], [C4], 2)[0][1] - 500;
assert.ok(lat <= 320, 'latence raisonnable : ' + lat + ' ms');
console.log('micro OK : ' + cas.length * 2 + ' cas, latence ' + lat + ' ms');
