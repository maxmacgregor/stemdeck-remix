// The remix editor's model (static/js/remix/remixModel.js): the bar grid, the
// layout the player schedules, and the pure edits behind cut, copy, paste,
// duplicate, split and drag.
//
// Run:  node tests/js/remixModel.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  barStarts,
  clipsFromSections,
  createHistory,
  duplicateClips,
  itemAt,
  layout,
  makeClip,
  moveClips,
  nearestBar,
  nudgeClips,
  removeClips,
  sectionBars,
  segments,
  splitClip,
  splitClipsInHalf,
  updateClip,
} from "../../static/js/remix/remixModel.js";

const here = dirname(fileURLToPath(import.meta.url));
const { cases } = JSON.parse(readFileSync(join(here, "..", "fixtures", "remix_grid_cases.json"), "utf8"));

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`FAIL ${name}`);
    throw e;
  }
}

for (const c of cases) {
  test(`barStarts: ${c.name}`, () => {
    const got = barStarts(c.beats, c.duration, c.grid, c.bpm);
    assert.equal(got.length, c.expected.length, JSON.stringify(got));
    got.forEach((t, i) => assert.ok(Math.abs(t - c.expected[i]) < 1e-9, `${i}: ${t} != ${c.expected[i]}`));
  });
}

const STARTS = [0, 2, 4, 6, 8, 10, 12, 14, 16]; // 8 two-second bars
const clip = (id, a, b, extra = {}) => ({ ...makeClip({ from_bar: a, to_bar: b, ...extra }), id });
const ids = (clips) => clips.map((c) => c.id).join(",");

test("nearestBar snaps to the closer line", () => {
  assert.equal(nearestBar(STARTS, 2.9), 1);
  assert.equal(nearestBar(STARTS, 3.1), 2);
  assert.equal(nearestBar(STARTS, 99), 8);
});

test("sections snap to bars and never collapse", () => {
  assert.deepEqual(sectionBars({ start: 0.3, end: 7.6 }, STARTS), [0, 4]);
  assert.deepEqual(sectionBars({ start: 4.1, end: 4.4 }, STARTS), [2, 3]);
  assert.deepEqual(sectionBars({ start: 15.9, end: 16 }, STARTS), [7, 8]);
});

test("the song from its sections covers every bar once, gaps included", () => {
  const clips = clipsFromSections(
    [
      { name: "Chorus", start: 4, end: 8, kind: "chorus" },
      { name: "Verse", start: 0.2, end: 4.1 },
      { name: "Chorus", start: 10, end: 13.2 },
    ],
    STARTS,
  );
  assert.deepEqual(clips.map((c) => [c.label, c.from_bar, c.to_bar]), [
    ["Verse", 0, 2],
    ["Chorus 1", 2, 4],
    ["Bar 5", 4, 5],
    ["Chorus 2", 5, 7],
    ["Bar 8", 7, 8],
  ]);
});

test("no sections: 8-bar phrases", () => {
  const clips = clipsFromSections([], [...Array(21).keys()]);
  assert.deepEqual(clips.map((c) => [c.from_bar, c.to_bar]), [[0, 8], [8, 16], [16, 20]]);
});

test("layout places clips end to end and marks real cuts", () => {
  const lay = layout([clip("a", 0, 2), clip("b", 2, 3), clip("c", 0, 1)], STARTS);
  assert.equal(lay.total, 8);
  assert.deepEqual(lay.items.map((i) => [i.at, i.len, i.srcStart, i.xIn, i.xOut]), [
    [0, 4, 0, false, false],
    [4, 2, 4, false, true],
    [6, 2, 0, true, false],
  ]);
  assert.equal(itemAt(lay, 5.9).clip.id, "b");
  assert.equal(itemAt(lay, 100).clip.id, "c");
});

test("segments merge seamless neighbours only", () => {
  const lay = layout([
    clip("a", 0, 2),
    clip("b", 2, 3),
    clip("c", 3, 4, { mute: ["vocals"] }),
    clip("d", 0, 1, { mute: ["vocals"] }),
  ], STARTS);
  const segs = segments(lay);
  assert.deepEqual(segs.map((s) => [s.at, s.len, s.srcStart, s.mute.join(), s.xIn, s.xOut]), [
    [0, 6, 0, "", false, false],
    [6, 2, 6, "vocals", false, true],
    [8, 2, 0, "vocals", true, false],
  ]);
});

test("fades are in bars and become seconds", () => {
  const [seg] = segments(layout([clip("a", 0, 4, { fade_in: 1, fade_out: 0.5 })], STARTS));
  assert.equal(seg.fadeIn, 2);
  assert.equal(seg.fadeOut, 1);
});

const BASE = [clip("a", 0, 1), clip("b", 1, 2), clip("c", 2, 3), clip("d", 3, 4)];

test("move a block to the front, to the end, and into the middle", () => {
  assert.equal(ids(moveClips(BASE, ["c", "d"], 0)), "c,d,a,b");
  assert.equal(ids(moveClips(BASE, ["a"], 4)), "b,c,d,a");
  assert.equal(ids(moveClips(BASE, ["a", "d"], 2)), "b,a,d,c");
  assert.equal(ids(moveClips(BASE, ["b"], 2)), "a,b,c,d");
});

test("nudge moves a block one place", () => {
  assert.equal(ids(nudgeClips(BASE, ["b", "c"], -1)), "b,c,a,d");
  assert.equal(ids(nudgeClips(BASE, ["b", "c"], 1)), "a,d,b,c");
  assert.equal(ids(nudgeClips(BASE, ["a"], -1)), "a,b,c,d");
});

test("duplicate puts copies right after the selection", () => {
  const { clips, ids: made } = duplicateClips(BASE, ["b", "c"]);
  assert.equal(clips.length, 6);
  assert.deepEqual(clips.slice(3, 5).map((c) => c.id), made);
  assert.deepEqual(clips.slice(3, 5).map((c) => c.from_bar), [1, 2]);
  assert.notEqual(made[0], "b");
});

test("remove drops exactly the selection", () => {
  assert.equal(ids(removeClips(BASE, ["a", "c"])), "b,d");
});

test("split cuts on a bar strictly inside the clip", () => {
  const long = [clip("x", 0, 8, { fade_in: 2, fade_out: 3 })];
  const out = splitClip(long, "x", 3);
  assert.deepEqual(out.clips.map((c) => [c.from_bar, c.to_bar, c.fade_in, c.fade_out]), [[0, 3, 2, 0], [3, 8, 0, 3]]);
  assert.equal(splitClip(long, "x", 0), null);
  assert.equal(splitClip(long, "x", 8), null);
});

test("split in half halves each clip, odd lengths giving the first half the extra bar", () => {
  const clips = [clip("a", 0, 8, { fade_out: 2 }), clip("b", 8, 15), clip("c", 15, 16)];
  const out = splitClipsInHalf(clips, ["a", "b", "c"]);
  assert.deepEqual(out.clips.map((c) => [c.from_bar, c.to_bar, c.fade_out]), [
    [0, 4, 0], [4, 8, 2], [8, 12, 0], [12, 15, 0], [15, 16, 0],
  ]);
  assert.equal(out.ids.length, 5, "the halves, plus the one-bar clip left as it was");
  assert.equal(splitClipsInHalf(clips, ["c"]), null);
});

test("updateClip keeps fades inside the clip", () => {
  const out = updateClip([clip("x", 0, 4, { fade_in: 3, fade_out: 1 })], "x", { to_bar: 2 });
  assert.deepEqual([out[0].fade_in, out[0].fade_out], [2, 0]);
});

test("history: undo, redo, and a new edit clears redo", () => {
  const h = createHistory(1);
  h.push(2);
  h.push(3);
  assert.equal(h.undo(), 2);
  assert.equal(h.undo(), 1);
  assert.equal(h.undo(), null);
  assert.equal(h.redo(), 2);
  h.push(9);
  assert.equal(h.canRedo, false);
  assert.equal(h.current, 9);
});

console.log(`remixModel: ${passed} passed`);
