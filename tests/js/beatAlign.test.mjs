// Lining two songs' drums up (static/js/remix/beatAlign.js).
import assert from "node:assert/strict";
import { hitOffset, nudgeBetween } from "../../static/js/remix/beatAlign.js";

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
console.log("beatAlign: passed");
