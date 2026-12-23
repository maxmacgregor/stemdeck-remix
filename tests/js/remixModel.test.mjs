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
  beatCounter,
  canStretch,
  clearOver,
  clipsFromSections,
  createHistory,
  addLoop,
  beatClicks,
  isSilenced,
  loopClip,
  removeLoop,
  duplicateClips,
  remixClicks,
  songParts,
  steadyClicks,
  guestClips,
  isGuestClip,
  itemAt,
  keyShift,
  layOver,
  layout,
  makeClip,
  moveClips,
  nearestBar,
  nearestLine,
  nudgeClips,
  remixBarLines,
  removeClips,
  sectionBars,
  segments,
  shiftOver,
  snapLines,
  snapTrim,
  splitClip,
  splitClipsInHalf,
  splitRange,
  steadyStarts,
  tempoChange,
  updateClip,
  recount,
  recountOver,
  barBeats,
  fitClips,
  addShot,
  loopToShots,
  loudnessMatch,
  remixShots,
  removeShot,
  shiftShots,
} from "../../static/js/remix/remixModel.js";

const here = dirname(fileURLToPath(import.meta.url));
const { cases, steady_cases: steadyCases } = JSON.parse(readFileSync(join(here, "..", "fixtures", "remix_grid_cases.json"), "utf8"));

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

test("a blend is a segment of its own, half either side of the join", () => {
  const lay = layout([clip("a", 0, 4), clip("b", 4, 8, { blend: 1, bass_swap: false, mute: ["drums"] }), clip("c", 0, 4, { blend: 2, bass_swap: false, levels: { bass: -6 } })], STARTS);
  assert.deepEqual(lay.items.map((it) => it.blendIn), [0, 1, 2]);
  const segs = segments(lay);
  assert.deepEqual(segs.map((s) => [s.at, s.len, s.srcStart, s.with?.srcStart]), [
    [0, 7, 0, undefined], [7, 2, 7, 7], [9, 5, 9, undefined], [14, 4, 14, -2], [18, 6, 2, undefined],
  ]);
  // The music carries straight on at the first join, and jumps at the second.
  assert.deepEqual([segs[1].cut, segs[1].with.cut, segs[3].cut, segs[3].with.cut], [false, false, true, true]);
  assert.equal(segs.at(-1).levels.bass, -6);
  assert.equal(segs.reduce((n, s) => n + s.len, 0), lay.total);
});

test("a blend that swaps the bass is cut at the join", () => {
  const [, a, b] = segments(layout([clip("a", 0, 4), clip("b", 0, 4, { blend: 2 })], STARTS));
  assert.deepEqual([a.at, a.len, a.bass, a.with.bass], [6, 2, true, false]);
  assert.deepEqual([b.at, b.len, b.bass, b.with.bass], [8, 2, false, true]);
  // The join itself is the bass's: everything else carries on through it.
  assert.deepEqual([a.xOut, b.with.xIn, a.cut], [false, false, true]);
  assert.deepEqual([a.ramp, b.with.ramp], [{ dir: "out", off: 0, len: 4 }, { dir: "in", off: 2, len: 4 }]);
  assert.equal(b.with.srcStart, 0);
});

test("a blend takes half of each clip at most, and gives way to a fade", () => {
  const width = (a, b) => layout([clip("a", 0, 1, a), clip("b", 4, 8, { blend: 16, ...b })], STARTS).items[1].blendIn;
  assert.equal(width({}, {}), 1);
  assert.equal(width({ fade_out: 0.5 }, {}), 0);
  assert.equal(width({}, { fade_in: 0.5 }), 0);
  assert.equal(layout([clip("a", 0, 1, { blend: 4 })], STARTS).items[0].blendIn, 0);
});

test("only the first half of a split clip keeps its blend", () => {
  const { clips } = splitClip([clip("a", 0, 4, { blend: 2 })], "a", 2);
  assert.deepEqual(clips.map((c) => c.blend), [2, 0]);
});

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

test("remixBarLines: a line per bar of the remix, clip edges included", () => {
  const lay = layout([clip("a", 4, 6), clip("b", 0, 3)], STARTS);
  const { times, firsts } = remixBarLines(lay, STARTS);
  assert.deepEqual(times, [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(firsts, [0, 2]);
});

test("snapLines counts the snap from each span's start and keeps its edges", () => {
  assert.deepEqual(snapLines([[0, 3], [3, 8]], 1), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(snapLines([[0, 6], [6, 16]], 4), [0, 4, 6, 10, 14, 16]);
  assert.deepEqual(snapLines([[0, 8]], 0), [0, 1, 2, 3, 4, 5, 6, 7, 8], "a bad snap counts as 1");
});

test("nearestLine picks the closest snap line by time", () => {
  const lines = [0, 4, 8];
  assert.equal(nearestLine(lines, STARTS, 3.9), 0);
  assert.equal(nearestLine(lines, STARTS, 4.1), 4);
  assert.equal(nearestLine(lines, STARTS, 12.5), 8);
});

test("splitRange cuts out remix bars, across clips, without moving anything", () => {
  // Remix bars: a = 0..3 (source 0–4), b = 4..7 (source 4–8).
  const clips = [clip("a", 0, 4, { fade_in: 1 }), clip("b", 4, 8, { fade_out: 1 })];
  const out = splitRange(clips, STARTS, 2, 6);
  assert.deepEqual(out.clips.map((c) => [c.from_bar, c.to_bar]), [[0, 2], [2, 4], [4, 6], [6, 8]]);
  assert.equal(out.ids.length, 2);
  assert.deepEqual(out.ids.map((id) => out.clips.find((c) => c.id === id).from_bar), [2, 4]);
  // The source runs on unbroken, so the player hears the same thing.
  const before = layout(clips, STARTS);
  const after = layout(out.clips, STARTS);
  assert.equal(after.total, before.total);
  assert.equal(segments(after).length, segments(before).length);
});

test("splitRange on clip edges splits nothing", () => {
  const clips = [clip("a", 0, 4), clip("b", 4, 8)];
  const out = splitRange(clips, STARTS, 0, 4);
  assert.equal(out.clips, clips);
  assert.deepEqual(out.ids, ["a"]);
  assert.deepEqual(splitRange(clips, STARTS, 0, 8).ids, ["a", "b"]);
});

test("splitRange works on a repeated clip by its place in the remix", () => {
  const clips = [clip("a", 0, 4), clip("b", 0, 4)];
  const out = splitRange(clips, STARTS, 5, 7);
  assert.deepEqual(out.clips.map((c) => [c.from_bar, c.to_bar]), [[0, 4], [0, 1], [1, 3], [3, 4]]);
  assert.equal(out.ids.length, 1);
  assert.deepEqual([out.clips[2].from_bar, out.clips[2].to_bar], [1, 3]);
});

test("snapTrim keeps the length a whole number of snaps from the fixed edge", () => {
  const c = { from_bar: 2, to_bar: 6 };
  assert.deepEqual(snapTrim(c, "r", 5, 1, 8), { to_bar: 5 });
  assert.deepEqual(snapTrim(c, "r", 7, 4, 8), { to_bar: 6 }, "7 is closer to 1 x 4 bars than 2");
  assert.deepEqual(snapTrim(c, "r", 9, 4, 8), { to_bar: 8 }, "cut to the song's end");
  assert.deepEqual(snapTrim(c, "r", 1, 4, 8), { to_bar: 6 }, "never shorter than one snap");
  assert.deepEqual(snapTrim(c, "l", 0, 2, 8), { from_bar: 0 });
  assert.deepEqual(snapTrim(c, "l", 5, 2, 8), { from_bar: 4 });
  assert.deepEqual(snapTrim(c, "l", 1, 2, 8), { from_bar: 0 });
  assert.deepEqual(snapTrim({ from_bar: 1, to_bar: 3 }, "l", 0, 4, 8), { from_bar: 0 }, "cut to the song's start");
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

// ─── A steady tempo and a second song ────────────────────────

const near = (got, want) => {
  assert.equal(got.length, want.length);
  got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) < 1e-9, `${i}: ${v} is not ${want[i]}`));
};

for (const c of steadyCases) {
  test(c.name, () => near(steadyStarts(c.steady, c.grid), c.expected));
}

const JOB = "b1b2c3d4e5f6";
const BARS = [0, 2, 4, 6, 8, 10, 12, 14, 16]; // 120 BPM, 4/4
const guest = { jobId: JOB, starts: BARS, bpm: 120 };
const beats = beatCounter(BARS, 120);
const swap = { jobId: JOB, part: "vocals", stems: ["vocals", "drums"], fromBar: 2 };

test("vocals laid over several clips run on as one unbroken stretch", () => {
  const clips = [makeClip({ from_bar: 0, to_bar: 2 }), makeClip({ from_bar: 5, to_bar: 6 })];
  const laid = layOver(clips, clips.map((c) => c.id), swap, beats);
  assert.deepEqual(laid.map((c) => c.mute), [["vocals"], ["vocals"]]);
  const { items } = layout(laid, BARS, guest);
  assert.deepEqual(items.map((i) => i.over.srcStart), [4, 8]);
  // The first song jumps there, the second does not.
  assert.equal(items[0].xOut, true);
  assert.equal(items[0].over.xOut, false);
  assert.equal(items[1].over.xIn, false);
});

test("splitting a clip leaves the second song where it was", () => {
  const [clip] = layOver([makeClip({ from_bar: 0, to_bar: 4 })], [], swap, beats);
  const laid = layOver([clip], [clip.id], swap, beats);
  const { clips } = splitClip(laid, clip.id, 1, beats);
  const segs = segments(layout(clips, BARS, guest));
  assert.equal(clips.length, 2);
  assert.equal(segs.length, 1); // still plays as one
  assert.equal(segs[0].over.srcStart, 4);
  assert.equal(segs[0].len, 8);
});

test("trimming a clip's start keeps the second song in step with the first", () => {
  const over = { job_id: JOB, from_bar: 2, skip: 0, stems: ["vocals"], gain_db: 0 };
  assert.equal(shiftOver(over, 0, 1, beats).skip, 4);
  assert.equal(shiftOver(over, 1, 0, beats).skip, -4);
  assert.equal(shiftOver(null, 0, 1, beats), null);
});

test("a swap replaces the last one, keeps mutes made by hand, and can be taken out", () => {
  const start = [makeClip({ from_bar: 0, to_bar: 2, mute: ["drums"] })];
  const ids = start.map((c) => c.id);
  const vocals = layOver(start, ids, swap, beats);
  assert.deepEqual(vocals[0].mute, ["vocals", "drums"]);
  const inst = layOver(vocals, ids, { ...swap, part: "instrumental" }, beats);
  assert.deepEqual(inst[0].mute, ["drums", "bass", "guitar", "piano", "other"]);
  assert.deepEqual(inst[0].over.stems, ["drums"]);
  assert.deepEqual([clearOver(inst, ids)[0].over, clearOver(inst, ids)[0].mute], [null, []]);
});

test("the click follows each clip's own beats, high on the first of the bar", () => {
  const clicks = beatClicks([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5], { beats_per_bar: 4, downbeat: 0 });
  const lay = layout([makeClip({ from_bar: 1, to_bar: 2 }), makeClip({ from_bar: 0, to_bar: 1 })], [0, 2, 4]);
  const got = remixClicks(lay, clicks);
  assert.deepEqual(got.map((c) => c.t), [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5]);
  assert.deepEqual(got.filter((c) => c.strong).map((c) => c.t), [0, 2]);
});

test("at a steady tempo every bar line has a high click, silence before the song included", () => {
  const steady = { period: 0.5, first: 1, beats: 20, duration: 10.3 };
  const grid = { beats_per_bar: 4, downbeat: 2 };
  const strong = steadyClicks(steady, grid).filter((c) => c.strong).map((c) => c.t);
  const lines = steadyStarts(steady, grid);
  assert.deepEqual(lines.slice(0, -1).filter((t) => !strong.includes(t)), []);
});

test("nudging the second song moves what is heard, not which bars it is", () => {
  const over = { job_id: JOB, from_bar: 2, skip: 0, stems: ["vocals"], gain_db: 0 };
  const [item] = layout([makeClip({ from_bar: 0, to_bar: 1, over })], BARS, { ...guest, nudge: 0.03 }).items;
  assert.ok(Math.abs(item.over.srcStart - (guest.starts[2] - 0.03)) < 1e-9);
  assert.equal(item.over.gridStart, guest.starts[2]);
});

test("a song with no sections still has parts to drag", () => {
  const starts = Array.from({ length: 21 }, (_, i) => i * 2);
  assert.deepEqual(songParts([], starts).map((p) => [p.from, p.to]), [[0, 8], [8, 16], [16, 20]]);
});

test("a loop goes round across neighbouring clips, and starts again after a gap", () => {
  const loop = "0123456789ab";
  const clips = [[0, 1], [3, 4], [1, 2], [0, 1]].map(([a, b]) => makeClip({ from_bar: a, to_bar: b }));
  const laid = addLoop(clips, [0, 1, 3].map((i) => clips[i].id), loop);
  const lay = layout(laid, BARS);
  assert.deepEqual(lay.items.map((i) => i.loops.map((l) => [l.srcStart, l.xIn, l.xOut])), [
    [[0, true, false]], [[lay.items[0].len, false, true]], [], [[0, true, true]],
  ]);
  assert.deepEqual(removeLoop(laid, laid.map((c) => c.id), loop).flatMap((c) => c.loops), []);
  // A split clip still plays as one.
  const whole = addLoop([{ ...makeClip({ from_bar: 0, to_bar: 4 }), id: "w" }], ["w"], loop);
  assert.equal(segments(layout(splitClip(whole, "w", 1).clips, BARS)).length, 1);
});

test("a loop on its own mutes the first song and keeps to its whole bars", () => {
  const starts = [-1, 2, 4, 6, 8, 10, 13];
  const clip = loopClip({ id: "0123456789ab", name: "Break" }, 8, starts);
  assert.ok(isSilenced(clip));
  assert.deepEqual([clip.from_bar, clip.to_bar], [1, 5]);
});

test("a section of the second song goes in as a clip of its own", () => {
  // Twelve 2 s bars in the first song, forty in the second, at 120 BPM.
  const line = (n) => Array.from({ length: n + 1 }, (_, i) => i * 2);
  const grid = { starts: line(12), guestStarts: line(40), bpm: 120 };
  const part = { jobId: JOB, stems: ["vocals", "drums"], label: "Drop", color: "#ffffff" };
  const [clip, ...none] = guestClips({ ...part, from: 8, to: 12 }, { ...grid, after: 3 });
  assert.equal(none.length, 0);
  assert.ok(isGuestClip(clip));
  assert.deepEqual([clip.from_bar, clip.to_bar], [3, 7]); // on from the clip before it
  const at = { jobId: JOB, starts: grid.guestStarts, bpm: 120 };
  const [item] = layout([clip], grid.starts, at).items;
  assert.deepEqual([item.len, item.over.srcStart], [8, 16]);

  // Longer than the first song: more clips, one unbroken stretch.
  const long = guestClips({ ...part, from: 2, to: 25 }, grid);
  const { items, total } = layout(long, grid.starts, at);
  assert.equal(total, 46);
  assert.ok(items.length > 1 && items.every((i, k) => k === 0 || !i.over.xIn));

  // Taking the second song out removes them; swapping vocals leaves them be.
  assert.deepEqual(clearOver([clip], [clip.id]), []);
  assert.deepEqual(layOver([clip], [clip.id], swap, beats), [clip]);
});

test("a clip laid from another song plays nothing from this one", () => {
  const over = { job_id: "ffffffffffff", from_bar: 0, skip: 0, stems: ["vocals"], gain_db: 0 };
  const { items } = layout([makeClip({ from_bar: 0, to_bar: 1, over })], BARS, guest);
  assert.equal(items[0].over, null);
});

test("the key change is the short way round, and relative keys already fit", () => {
  const minor = (key) => ({ key, scale: "Natural Minor" });
  const major = (key) => ({ key, scale: "Major" });
  assert.equal(keyShift(minor("A"), major("C")), 0);
  assert.equal(keyShift(minor("A"), minor("F#")), 3);
  assert.equal(keyShift(major("C"), major("Bb")), 2);
  assert.equal(keyShift(major("C"), major("D")), -2);
  assert.equal(keyShift(major("C"), {}), null);
});

test("half and double time count as the same tempo", () => {
  assert.ok(Math.abs(tempoChange(70, 140)) < 1e-9);
  assert.ok(Math.abs(tempoChange(174, 87)) < 1e-9);
  assert.equal(tempoChange(null, 120), null);
  assert.equal(canStretch(tempoChange(117, 124)), true);
  assert.equal(canStretch(tempoChange(82, 124)), false);
});

test("clips stay on the same music when the beats are counted again", () => {
  const slow = [0, 4, 8, 12, 16];
  const fast = [0, 2, 4, 6, 8, 10, 12, 14, 16];
  const clips = [makeClip({ from_bar: 1, to_bar: 3, fade_in: 1 }), makeClip({ from_bar: 3, to_bar: 4 })];
  const twice = recount(clips, slow, fast);
  assert.deepEqual(twice.map((c) => [c.from_bar, c.to_bar, c.fade_in]), [[2, 6, 2], [6, 8, 0]]);
  assert.deepEqual(recount(twice, fast, slow), clips);
  // A clip shorter than one of the new bars still gets one.
  const [short] = recount([makeClip({ from_bar: 7, to_bar: 8 })], fast, slow);
  assert.equal(short.to_bar - short.from_bar, 1);

  const over = { job_id: "ffffffffffff", from_bar: 2, skip: 0, stems: ["vocals"], gain_db: 0 };
  const [laid, plain] = recountOver([{ ...clips[0], over }, clips[1]], slow, fast);
  assert.deepEqual([laid.over.from_bar, laid.from_bar, plain], [4, 1, clips[1]]);
});

test("a second song and one-shots stay where they were when the beats are counted again", () => {
  assert.deepEqual([barBeats(62, 62, 4), barBeats(62, 124, 4), barBeats(124, 124, 4), barBeats(88, 90, 3)], [4, 8, 4, 3]);
  const slow = [0, 4, 8, 12, 16];
  const fast = [0, 2, 4, 6, 8, 10, 12, 14, 16];
  const over = (skip) => ({ job_id: "ffffffffffff", from_bar: 2, skip, stems: ["vocals"], gain_db: 0 });
  const clips = [
    makeClip({ from_bar: 1, to_bar: 3, over: over(4) }),
    makeClip({ from_bar: 3, to_bar: 4, over: over(12), shots: [{ id: "aaaaaaaaaaaa", at: 2 }] }),
  ];
  const facts = (list) => list.map((c) => [c.over.skip, ...c.shots.map((s) => s.at)]);
  // From 60 BPM to 120: twice as many beats for the same stretch.
  assert.deepEqual(facts(recount(clips, slow, fast)), [[8], [24, 4]]);
  // A remix at 120 all along had those beats already.
  assert.deepEqual(facts(recount(clips.map((c, i) => ({ ...c, over: over([4, 20][i]) })), slow, fast, 8, 4)), [[4], [20, 2]]);
  // The second song counted at half: its bar 4 (from 6 s) starts halfway through a bar.
  const [half] = recountOver([{ ...clips[0], over: { ...over(1), from_bar: 3 } }], fast, slow);
  assert.deepEqual([half.over.from_bar, half.over.skip], [1, 3]);
});

test("pasted clips keep only what the remix can play", () => {
  const over = { job_id: "ffffffffffff", from_bar: 2, skip: 0, stems: ["vocals"], gain_db: 0 };
  const c = makeClip({ from_bar: 0, to_bar: 2, mute: ["vocals"], over, loops: ["aaaaaaaaaaaa"] });
  assert.deepEqual(fitClips([c], { bpm: 120, guestId: over.job_id }), [c]);
  const [plain] = fitClips([c], { bpm: null });
  assert.deepEqual([plain.over, plain.mute, plain.loops], [null, [], []]);
});

test("one-shots move with their clip, split with it, and are heard only inside it", () => {
  const id = "aaaaaaaaaaaa";
  const starts = [0, 2, 4, 6, 8]; // 120 BPM
  const count = beatCounter(starts, 120);
  const [first, second] = [makeClip({ from_bar: 2, to_bar: 4 }), makeClip({ from_bar: 0, to_bar: 1 })];
  let clips = addShot(addShot([first, second], first.id, id, 5), first.id, id, 1);
  const heard = (list) => remixShots(layout(list, starts), 120).map((s) => s.t);
  assert.deepEqual(heard(clips), [0.5, 2.5]);
  assert.deepEqual(heard([clips[1], clips[0]]), [2.5, 4.5]);
  const split = splitClip(clips, first.id, 3, count).clips;
  assert.deepEqual(split.map((c) => c.shots.map((s) => s.at)), [[1], [1], []]);
  assert.deepEqual(heard(split), [0.5, 2.5]);

  // Trimmed out and back in again, it is where it was.
  const c = clips[0];
  const cut = { ...c, from_bar: 3, shots: shiftShots(c.shots, 2, 3, count) };
  assert.deepEqual(heard([cut]), [0.5]);
  assert.deepEqual(shiftShots(cut.shots, 3, 2, count), c.shots);
  assert.deepEqual(remixShots(layout(clips, starts), null), []);
  clips = removeShot(clips, first.id, 0);
  assert.deepEqual(heard(clips), [2.5]);
});

test("a loop that becomes a one-shot plays once at the start of each run", () => {
  const id = "aaaaaaaaaaaa";
  const on = () => makeClip({ from_bar: 0, to_bar: 1, loops: [id] });
  const out = loopToShots([on(), on(), makeClip({ from_bar: 0, to_bar: 1 }), on()], id);
  assert.deepEqual(out.map((c) => [c.loops.length, c.shots.length]), [[0, 1], [0, 0], [0, 0], [0, 1]]);
});

test("the second song is matched in loudness, within reason", () => {
  assert.equal(loudnessMatch(-8.2, -11), 3);
  assert.equal(loudnessMatch(-20, -5), -12);
  assert.equal(loudnessMatch(-8, null), null);
});

console.log(`remixModel: ${passed} passed`);
