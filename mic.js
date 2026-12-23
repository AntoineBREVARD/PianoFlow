// Détection micro pure (sans DOM) : testable sous Node, importable par app.js.
// Entrées : spectre en dB (analyser.getFloatFrequencyData), sampleRate, fftSize.
//
// Paramètres de detect(..., opts) :
//   floor   plancher de bruit en dB (cf. calibrate)            défaut -90
//   margin  marge au-dessus du plancher pour qu'un pic compte   défaut 12 dB
//   w       poids des harmoniques f, 2f, 3f                     défaut [1, .5, .3]
//   wSub    poids de pénalité des sous-harmoniques f/2, f/3     défaut [.5, .3]
//   tol     demi-largeur de recherche du pic, fraction de f     défaut 0.03
//   range   plage dynamique max sous le pic le plus fort (anti fuite spectrale) défaut 60 dB
//   octDb   rejet si le niveau à f/2 dépasse celui de f de ... dB  défaut 3
// Les frappes (attaques) sont suivies par createTracker, plus bas.

const freq = m => 440 * 2 ** ((m - 69) / 12);

// Niveau (dB) du pic autour de f, interpolation parabolique sur 3 points.
function peak(spec, binHz, f, tol) {
  const c = Math.round(f / binHz), w = Math.max(1, Math.round(f * tol / binHz));
  let k = -1, pk = -Infinity;
  for (let i = Math.max(1, c - w); i <= c + w && i < spec.length - 1; i++) if (spec[i] > pk) { pk = spec[i]; k = i; }
  if (k < 0) return -Infinity;
  const a = spec[k - 1], b = spec[k], g = spec[k + 1], d = a - 2 * b + g;
  // interpolation seulement sur un vrai sommet : sinon (bord de la fenêtre, flanc d'un autre pic) elle donnait des niveaux absurdes
  return d < 0 && b >= a && b >= g ? b - 0.125 * (a - g) * (a - g) / d : b;
}

export function levels(spec, sr, fftSize, midis, tol = 0.03) {
  const binHz = sr / fftSize;
  return midis.map(m => peak(spec, binHz, freq(m), tol));
}

export function detect(spec, sr, fftSize, expected, opts = {}) {
  const { floor = -90, margin = 12, w = [1, .5, .3], wSub = [.5, .3], tol = 0.03, octDb = 3, range = 60 } = opts;
  const binHz = sr / fftSize, nyq = sr / 2, out = new Set();
  let top = -Infinity; for (let i = 1; i < spec.length; i++) if (spec[i] > top) top = spec[i];
  const thr = Math.max(floor + margin, top - range);
  for (const m of expected) {
    const f = freq(m);
    const L = k => (f * k < nyq ? peak(spec, binHz, f * k, tol) : -Infinity);
    const e = w.map((_, i) => Math.max(0, L(i + 1) - thr));
    const s = wSub.map((_, i) => Math.max(0, L(1 / (i + 2)) - thr));
    const score = e.reduce((a, x, i) => a + w[i] * x, 0) - s.reduce((a, x, i) => a + wSub[i] * x, 0);
    // fondamentale présente, score positif, et pas simplement l'harmonique 2 d'une note une octave plus bas
    if (e[0] > 0 && score > 0 && !(L(.5) > L(1) + octDb)) out.add(m);
  }
  return out;
}

// Plancher de bruit : médiane des niveaux (dB) de tous les bins sur quelques frames de silence.
export function calibrate(frames) {
  const all = [];
  for (const fr of frames) for (let i = 1; i < fr.length; i++) if (isFinite(fr[i])) all.push(fr[i]);
  if (!all.length) return -90;
  all.sort((a, b) => a - b);
  return all[all.length >> 1];
}

// Suivi des frappes. La FFT longue (~370 ms) donne la hauteur mais noie les attaques : la frappe est détectée sur
// l'énergie d'une fenêtre courte (~46 ms), puis la note n'est validée que si la frappe est bien la sienne :
//  - elle apparaît (son niveau monte), ou
//  - elle résonnait déjà et aucune AUTRE note n'est apparue (même note rejouée).
// Sans frappe, rien ne se valide : une note qui résonne encore ne compte pas.
export const RANGE = Array.from({ length: 61 }, (_, i) => 36 + i); // Do2 → Do7 : notes surveillées
const HARM = [0, 12, -12, 19, -19, 24, -24]; // octaves / quintes : harmoniques, pas « une autre note »
export function createTracker({ riseDb = 3, jumpDb = 1.4, minGapMs = 150, waitMs = 110, windowMs = 500, lookbackMs = 250, minRmsDb = -60 } = {}) {
  let hist = [], attack = null, id = 0, now = new Map(), top = -Infinity;
  const used = new Map(), seen = new Map();
  const lv = (map, m) => map.get(m) ?? -200;
  return {
    // t en ms, rmsDb = énergie courte, levelsByMidi = Map midi → niveau (dB) sur RANGE
    step(t, rmsDb, levelsByMidi) {
      const past = hist.filter(h => t - h.t <= lookbackMs);
      const since = past.filter(h => !attack || h.t >= attack.t + 80); // après une frappe, on repart de sa retombée
      if (past.length >= 3 && since.length && rmsDb > minRmsDb && (!attack || t - attack.t >= minGapMs)) {
        const low = Math.min(...since.map(h => h.rms)), prev = past[past.length - 1].rms;
        if (rmsDb - low >= riseDb || rmsDb - prev >= jumpDb) { // nette remontée, ou saut d'une analyse à l'autre
          const base = new Map();
          for (const m of levelsByMidi.keys()) base.set(m, Math.min(...past.map(h => lv(h.lv, m))));
          attack = { id: ++id, t, base, before: past[past.length - 1].lv };
        }
      }
      hist = [...past, { t, rms: rmsDb, lv: levelsByMidi }];
      now = levelsByMidi; top = Math.max(...now.values());
    },
    // true une seule fois par frappe et par note ; `present` = detect() la voit dans le spectre
    confirm(t, m, present) {
      const loud = present && lv(now, m) >= top - 24, n = loud ? (seen.get(m) || 0) + 1 : 0;
      seen.set(m, n);
      if (n < 2 || !attack || used.get(m) === attack.id) return false;
      const age = t - attack.t;
      if (age < waitMs || age > windowMs) return false; // le spectre met ~100 ms à montrer la nouvelle note
      if (lv(now, m) - lv(attack.base, m) < 6) { // la note sonnait déjà : est-ce une autre qu'on vient de jouer ?
        if (lv(attack.before, m) < top - 30) return false;
        for (const [k, v] of now) if (!HARM.includes(k - m) && Math.abs(k - m) > 0 && v >= top - 10 && v - lv(attack.base, k) >= 12) return false;
      }
      used.set(m, attack.id);
      return true;
    },
  };
}
