// The structure editor's model (static/js/arrangement.js): bar lines from a
// beat grid, the blocks a song offers, and the edits made to an arrangement.
//
// Run:  node tests/js/arrangement.test.mjs

import {
  barLines,
  snapToBar,
  barsIn,
  sourceBlocks,
  moveBlock,
  duplicateBlock,
  removeBlock,
  appendBlock,
  arrangementLength,
  blockOffsets,
  toRequestBlocks,
  previewStep,
  MAX_BLOCKS,
} from "../../static/js/arrangement.js";

let pass = 0,
  fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`);
  }
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const names = { phrase: (a, b) => `Bars ${a}-${b}`, part: (n) => `Part ${n}` };

// Half a second a beat: a bar of four every two seconds.
const beats = Array.from({ length: 80 }, (_, i) => i * 0.5);
const grid = { beats, bars: [{ beat: 0, beats_per_bar: 4 }] };

// ─── Bar lines

check("one mark repeats to the end", eq(barLines(grid).slice(0, 3), [0, 2, 4]) && barLines(grid).length === 20);
check(
  "a change of meter starts where its mark is",
  eq(barLines({ beats: beats.slice(0, 14), bars: [{ beat: 0, beats_per_bar: 4 }, { beat: 8, beats_per_bar: 3 }] }), [0, 2, 4, 5.5]),
);
check("no marks counts bars of four", eq(barLines({ beats: beats.slice(0, 9), bars: [] }), [0, 2, 4]));
check("no grid has no bar lines", eq(barLines(null), []) && eq(barLines({ beats: [] }), []));

check("snaps to the nearest bar line", snapToBar(4.9, [0, 2, 4, 6]) === 4 && snapToBar(5.1, [0, 2, 4, 6]) === 6);
check("no bar lines leaves the time", snapToBar(3.3, []) === 3.3);
check("bars in a span", barsIn(2, 10, barLines(grid)) === 4);

// ─── The blocks a song offers

const sections = [
  { id: "c", name: "Chorus", kind: "chorus", start: 16.2, end: 31.7, color: "#ff4a90" },
  { id: "v", name: "Verse", start: 0.3, end: 16.2, color: "#4a7fff" },
  { id: "x", name: "Blip", start: 32.4, end: 32.6, color: "#00c8a0" },
];
const fromSections = sourceBlocks({ sections, grid, duration: 40, names });
check(
  "sections snap to bar lines, in song order",
  eq(fromSections.map((b) => [b.name, b.start, b.end]), [["Verse", 0, 16], ["Chorus", 16, 32]]),
  JSON.stringify(fromSections),
);
check("a section keeps its colour and kind", fromSections[1].color === "#ff4a90" && fromSections[1].kind === "chorus");
check("a section snapped to nothing is left out", !fromSections.some((b) => b.name === "Blip"));

const phrases = sourceBlocks({ sections: [], grid, duration: 41, names });
check(
  "no sections gives phrases of eight bars, the last to the end",
  eq(phrases.map((b) => [b.name, b.start, b.end]), [["Bars 1-8", 0, 16], ["Bars 9-16", 16, 32], ["Bars 17-20", 32, 41]]),
  JSON.stringify(phrases),
);
const parts = sourceBlocks({ sections: null, grid: null, duration: 80, names });
check("no grid gives eight equal parts", parts.length === 8 && parts[7].end === 80 && parts[1].start === 10 && parts[0].name === "Part 1");

// ─── Edits

const a = { start: 0, end: 16, uid: "a" };
const b = { start: 16, end: 32, uid: "b" };
const c = { start: 32, end: 40, uid: "c" };
const list = [a, b, c];

check("move forwards", eq(moveBlock(list, 0, 2).map((x) => x.uid), ["b", "c", "a"]));
check("move backwards", eq(moveBlock(list, 2, 0).map((x) => x.uid), ["c", "a", "b"]));
check("move leaves the list it was given", eq(list.map((x) => x.uid), ["a", "b", "c"]));
const doubled = duplicateBlock(list, 1);
check("duplicate puts a copy right after", doubled.length === 4 && doubled[2].start === 16 && doubled[2].uid !== "b");
check("remove", eq(removeBlock(list, 1).map((x) => x.uid), ["a", "c"]));
check("append copies with a new key", appendBlock(list, b)[3].uid !== "b" && appendBlock(list, b).length === 4);
const full = Array.from({ length: MAX_BLOCKS }, (_, i) => ({ start: 0, end: 1, uid: `f${i}` }));
check("no more than the server takes", appendBlock(full, a).length === MAX_BLOCKS && duplicateBlock(full, 0).length === MAX_BLOCKS);

check("length", arrangementLength([b, b, a]) === 48);
check("offsets", eq(blockOffsets([b, c, a]), [0, 16, 24]));
check("the request is only the spans", eq(toRequestBlocks([{ ...a, name: "x" }, { start: 1.23456, end: 2, uid: "z" }]), [{ start: 0, end: 16 }, { start: 1.235, end: 2 }]));

// ─── Preview

check("stays inside its block", previewStep([b, a], 0, 20) === 0);
check("moves on at the end of its block", previewStep([b, a], 0, 32) === 1);
check("past the last block is done", previewStep([b, a], 1, 16) === -1);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
