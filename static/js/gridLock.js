// Grid lock: the browser's half of app/pipeline/grid_lock.py.
//
// The server conforms an export to a steady tempo. This module answers, before
// anything is downloaded, the questions the UI needs: what tempo the grid runs
// at, whether a target can be locked at all, and which beats look wrong. The
// rules mirror the Python ones (MAX_STRETCH, _MAX_SEGMENT_RATIO,
// grid_per_beat, lock_label) so the menu never offers what the server refuses.
//
// Pure: no DOM, so node can test it (tests/js/grid-lock.test.mjs).

export const LOCK_BPM_MIN = 40;
export const LOCK_BPM_MAX = 300;
const MAX_STRETCH = 1.25;
const MAX_SEGMENT_RATIO = 2.0;

// A beat interval this far from its neighbourhood's is flagged in the grid
// editor: a missing beat doubles one interval, an extra beat halves two.
// Real tempo drift never moves a single interval by a third.
const SUSPECT_LOW = 0.75;
const SUSPECT_HIGH = 1.33;
const SUSPECT_WINDOW = 8;

function median(xs) {
  if (!xs.length) return NaN;
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function intervals(beats) {
  const out = [];
  for (let i = 1; i < beats.length; i++) out.push(beats[i] - beats[i - 1]);
  return out;
}

/** The grid's tempo: 60 over its median interval, or NaN for no grid. */
export function gridBpm(beats) {
  const iv = intervals(beats || []).filter((d) => d > 0);
  const m = median(iv);
  return m > 0 ? 60 / m : NaN;
}

/**
 * Grid beats per target beat: 1, or 2 / 0.5 when the grid runs at double /
 * half the target (so 64 locks a half-time 128 grid instead of slowing the
 * song down). null when the target is too far from all three.
 */
export function gridPerBeat(songBpm, target) {
  if (!(Number.isFinite(target) && target > 0 && songBpm > 0)) return null;
  let best = 1;
  let bestDist = Infinity;
  for (const k of [0.5, 1, 2]) {
    const d = Math.abs(Math.log(songBpm / (k * target)));
    if (d < bestDist) { bestDist = d; best = k; }
  }
  const stretch = songBpm / (best * target);
  return stretch >= 1 / MAX_STRETCH && stretch <= MAX_STRETCH ? best : null;
}

/**
 * Why `target` cannot be locked, or null when it can:
 *   { kind: "range" }           outside LOCK_BPM_MIN..MAX
 *   { kind: "far", songBpm }    more than 25% from the song (any of /2, x1, x2)
 *   { kind: "gap", at }         a missing or extra beat at `at` seconds
 *   { kind: "grid" }            no usable grid
 */
export function lockProblem(beats, target) {
  if (!Array.isArray(beats) || beats.length < 4) return { kind: "grid" };
  if (!(target >= LOCK_BPM_MIN && target <= LOCK_BPM_MAX)) return { kind: "range" };
  const songBpm = gridBpm(beats);
  const k = gridPerBeat(songBpm, target);
  if (k === null) return { kind: "far", songBpm };
  const period = 60 / (target * k);
  for (let i = 1; i < beats.length; i++) {
    const ratio = period / Math.max(beats[i] - beats[i - 1], 1e-9);
    if (ratio > MAX_SEGMENT_RATIO || ratio < 1 / MAX_SEGMENT_RATIO) {
      return { kind: "gap", at: beats[i - 1] };
    }
  }
  return null;
}

/**
 * Indices of beats whose following interval disagrees with the local tempo:
 * the places a lock would stretch hard, and almost always a beat the
 * detector missed or added.
 */
export function suspectBeats(beats) {
  const iv = intervals(beats || []);
  const out = [];
  for (let i = 0; i < iv.length; i++) {
    const lo = Math.max(0, i - SUSPECT_WINDOW);
    const hi = Math.min(iv.length, i + SUSPECT_WINDOW + 1);
    const local = median(iv.slice(lo, i).concat(iv.slice(i + 1, hi)));
    if (!(local > 0)) continue;
    const r = iv[i] / local;
    if (r < SUSPECT_LOW || r > SUSPECT_HIGH) out.push(i);
  }
  return out;
}

/** The default lock tempo for a grid: its tempo to the nearest whole BPM. */
export function defaultLockBpm(beats) {
  const bpm = gridBpm(beats);
  if (!Number.isFinite(bpm)) return null;
  return Math.min(LOCK_BPM_MAX, Math.max(LOCK_BPM_MIN, Math.round(bpm)));
}

/** "128bpm", "127_5bpm": app/api/stems.py lock_label (Python's %g). */
export function lockLabel(bpm) {
  return `${parseFloat(Number(bpm).toPrecision(6))}`.replace(".", "_") + "bpm";
}

// Halving and doubling keep every bar line where it was: a bar mark stays on
// the same beat time and its length in beats is scaled, so the bars last as
// long as before. Only the pulse inside them changes.

/** Every other beat, keeping the first downbeat's parity. */
export function halveBeats(beats, bars) {
  const phase = bars?.length ? bars[0].beat % 2 : 0;
  const out = beats.filter((_, i) => i % 2 === phase);
  const outBars = (bars || [])
    .filter((b) => b.beat % 2 === phase)
    .map((b) => ({
      beat: (b.beat - phase) / 2,
      beats_per_bar: Math.max(1, Math.round(b.beats_per_bar / 2)),
    }));
  return { beats: out, bars: outBars };
}

/** A beat between every pair. */
export function doubleBeats(beats, bars) {
  const out = [];
  for (let i = 0; i < beats.length; i++) {
    out.push(beats[i]);
    if (i + 1 < beats.length) out.push((beats[i] + beats[i + 1]) / 2);
  }
  const outBars = (bars || []).map((b) => ({
    beat: b.beat * 2,
    beats_per_bar: Math.min(32, b.beats_per_bar * 2),
  }));
  return { beats: out, bars: outBars };
}
