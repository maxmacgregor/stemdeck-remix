// Lining two songs' drums up (static/js/remix/beatAlign.js).
import assert from "node:assert/strict";
import { attacks, fitBeats, hitOffset, nudgeBetween, tapTempo } from "../../static/js/remix/beatAlign.js";

const SR = 44100;
let seed = 1;
const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 1073741823.5 - 1; };

/** Drum hits every beat, `late` seconds after it, a few ms loose, over some bleed. */
function drums(period, beats, late, loose = 0.004) {
  const out = new Float32Array(Math.round(period * beats * SR) + SR);
  for (let i = 0; i < out.length; i++) out[i] = rand() * 0.004;
  for (let b = 0; b < beats; b++) {
    const at = Math.round((b * period + late + rand() * loose) * SR);
    for (let i = 0; i < 4000; i++) if (at + i >= 0) out[at + i] += 0.4 * rand() * Math.exp(-i / 900);
  }
  return out;
}

for (const late of [-0.03, -0.012, 0, 0.021, 0.04]) {
  const got = hitOffset(drums(0.484, 80, late), SR, 0.484);
  assert.ok(Math.abs(got - late) < 0.004, `${late}: ${got}`);
}
assert.equal(hitOffset(new Float32Array(SR * 30), SR, 0.5), null); // no drums
const noise = Float32Array.from({ length: SR * 30 }, () => rand() * 0.2);
assert.equal(hitOffset(noise, SR, 0.5), null); // nothing on the beat
assert.equal(nudgeBetween(0.01, 0.031), -21);
assert.equal(nudgeBetween(null, 0.01), null);

/** A drum part on `beats`: kick, snare, and quieter off-beat hats. */
function kit(beats) {
  const out = new Float32Array(Math.round((beats[beats.length - 1] + 1) * SR));
  const hit = (t, g, decay) => {
    const at = Math.round(t * SR);
    for (let i = 0; i < 4000 && at + i < out.length; i++) out[at + i] += g * rand() * Math.exp(-i / decay);
  };
  beats.forEach((t, i) => {
    hit(t, i % 2 ? 0.3 : 0.5, 900);
    if (i + 1 < beats.length) hit((t + beats[i + 1]) / 2, 0.12, 150);
  });
  return out;
}
const worst = (got, want) => Math.max(...want.map((t) => Math.min(...got.map((g) => Math.abs(g - t)))));

// Even, from a tempo that is a little off, as typed or tapped.
const even = Array.from({ length: 200 }, (_, i) => 0.31 + (i * 60) / 126.4);
const hits = attacks(kit(even), SR);
for (const [bpm, reach] of [[126, 0.01], [123, 0.04], [129, 0.04]]) {
  const got = fitBeats(hits, bpm, 96, { reach });
  assert.ok(worst(got, even) < 0.012, `${bpm}: ${worst(got, even)}`);
  assert.ok(Math.abs(got.length - 200) < 6, `${bpm}: ${got.length} beats`);
}
// A band that speeds up and slows down.
const loose = [0.4];
for (let i = 1; i < 200; i++) loose.push(loose[i - 1] + 0.5 * (1 + 0.012 * Math.sin(i / 20)));
assert.ok(worst(fitBeats(attacks(kit(loose), SR), 120, 102, { reach: 0.03 }), loose) < 0.02);
// No drums: an even count from where the first beat was.
assert.deepEqual(fitBeats([], 120, 2, { start: 1.25 }), [0.25, 0.75, 1.25, 1.75]);

assert.equal(tapTempo([0, 0.5, 1]), null);
assert.ok(Math.abs(tapTempo([0, 0.51, 1, 1.49, 2, 3, 3.5]) - 120) < 2); // one tap missed
console.log("beatAlign: passed");
