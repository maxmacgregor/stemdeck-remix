// beatAlign.js: how far a song's drums really land from its beat grid.
//
// A detected beat can sit a few hundredths of a second off the hit, the same way
// all through a song. On its own nobody hears that; over another song it flams.
// So the second song is nudged until both songs' drums miss their grids by the
// same amount. Pure; tested by tests/js/beatAlign.test.mjs.

const REACH = 0.07; // seconds either side of the beat: past this it is another hit, not a late one
const STEP = 0.001;
const MIN_BEATS = 16;

/**
 * Where the drums' attack usually is against beats every `period` seconds from
 * 0, in seconds (+ is late), or null when they don't agree on a place.
 */
export function hitOffset(samples, sampleRate, period) {
  const hop = Math.round(sampleRate * STEP);
  const half = Math.round(REACH / STEP);
  const width = 2 * half + 1;
  const beats = Math.floor(samples.length / sampleRate / period);
  const sum = new Float64Array(width);
  let heard = 0;
  for (let b = 1; b < beats; b++) {
    const mid = Math.round(b * period * sampleRate);
    let last = null;
    let peak = 0;
    const rise = new Float64Array(width);
    for (let k = 0; k < width; k++) {
      const from = mid + (k - half) * hop;
      let e = 0;
      for (let i = Math.max(0, from); i < Math.min(samples.length, from + hop); i++) e += samples[i] * samples[i];
      e = Math.sqrt(e / hop);
      if (last != null) rise[k] = Math.max(0, e - last);
      // A slow fall, so one hit counts once and its ringing doesn't.
      last = last == null ? e : Math.max(e, last * 0.97);
      peak = Math.max(peak, rise[k]);
    }
    if (peak < 0.01) continue;
    heard++;
    for (let k = 0; k < width; k++) sum[k] += rise[k] / peak;
  }
  if (heard < MIN_BEATS) return null;
  // The 9 ms that hold the most attacks, and their centre.
  let best = 4;
  const near = (k) => { let s = 0; for (let j = k - 4; j <= k + 4; j++) s += sum[j]; return s; };
  for (let k = 5; k < width - 4; k++) if (near(k) > near(best)) best = k;
  const total = sum.reduce((a, x) => a + x, 0);
  if (near(best) < 0.3 * total) return null;
  let at = 0;
  for (let j = best - 4; j <= best + 4; j++) at += j * sum[j];
  return (at / near(best) - half) * STEP;
}

/** Milliseconds later the second song has to play for its drums to meet the first's, or null. */
export function nudgeBetween(host, guest) {
  if (host == null || guest == null) return null;
  return Math.round((host - guest) * 1000);
}
