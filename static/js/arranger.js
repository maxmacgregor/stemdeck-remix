// arranger.js — the structure editor: a dialog where the open song's
// sections (or its phrases) are put in a new order, repeated or left out,
// previewed, and rendered as a new song in the library.
//
// The model is arrangement.js; the render is POST /api/jobs/{id}/edits.
// The transport is reached through a bridge set by main.js, as sections.js
// reaches the loop, so this module does not import transport.js.

import { t, plural } from "./i18n.js";
import { fmtTime } from "./utils.js";
import { getSections, flushSectionsSave } from "./sections.js";
import { getCurrentTrackInfo, addFinishedSongToLibrary, openTrackInStudio } from "./catalog.js";
import {
  sourceBlocks,
  barLines,
  barsIn,
  appendBlock,
  moveBlock,
  duplicateBlock,
  removeBlock,
  arrangementLength,
  toRequestBlocks,
  previewStep,
  nextUid,
} from "./arrangement.js";

// Undo steps kept per open dialog.
const UNDO_DEPTH = 50;
// Narrowest a block in the strip is drawn, so a one-bar block can still be
// grabbed and its buttons reached.
const MIN_BLOCK_PX = 72;
// Where a block with no section colour takes its colour from.
const PLAIN_BLOCK_COLOR = "var(--border-strong)";

let _bridge = null;

/// Wire the preview to the transport. Called once, from main.js. Unset, the
/// preview button is hidden rather than broken.
export function setArrangerBridge(bridge) {
  _bridge = bridge;
}

const el = (id) => document.getElementById(id);

// Everything about the dialog while it is open; null when it is closed.
let _open = null;
// Arrangements left unrendered, by song, so closing the dialog by mistake
// does not lose one. Kept for the session only.
const _drafts = new Map();

export function wireArranger() {
  const btn = el("sectionsArrangeBtn");
  const dialog = el("arrangeDialog");
  if (!btn || !dialog) return;
  btn.addEventListener("click", () => {
    if (btn.getAttribute("aria-disabled") === "true") return;
    openArranger();
  });
  el("arrangeClose").addEventListener("click", closeArranger);
  dialog.addEventListener("mousedown", (e) => { if (e.target === dialog) closeArranger(); });
  dialog.addEventListener("keydown", (e) => {
    if (e.code === "Escape") {
      e.stopPropagation();
      closeArranger();
    } else if ((e.metaKey || e.ctrlKey) && e.code === "KeyZ" && !e.shiftKey && e.target.tagName !== "INPUT") {
      e.preventDefault();
      undo();
    }
  });
  el("arrangeUndo").addEventListener("click", undo);
  el("arrangeReset").addEventListener("click", () => edit(songOrder()));
  el("arrangeClearAll").addEventListener("click", () => edit([]));
  el("arrangePreview").addEventListener("click", togglePreview);
  el("arrangeCreate").addEventListener("click", createEdit);
  wireStripDrop(el("arrangeStrip"));
}

async function openArranger() {
  const song = getCurrentTrackInfo();
  if (!song || song.status !== "done" || !(song.duration > 0)) return;
  const dialog = el("arrangeDialog");
  _open = { song, palette: [], lines: [], list: [], history: [], preview: null, busy: false };
  el("arrangeSong").textContent = song.title;
  el("arrangeTitle").value = "";
  el("arrangeTitle").placeholder = t("arrange.defaultTitle", { title: song.title || t("arrange.untitled") });
  setStatus("");
  dialog.classList.remove("hidden");
  el("arrangeClose").focus();

  const grid = await fetchGrid(song.id);
  // Closed, or another song opened, while the grid loaded.
  if (_open?.song.id !== song.id) return;
  _open.lines = barLines(grid);
  _open.palette = sourceBlocks({
    sections: getSections(),
    grid,
    duration: song.duration,
    names: {
      phrase: (first, last) => t("arrange.phrase", { first, last }),
      part: (n) => t("arrange.part", { n }),
    },
  });
  _open.list = _drafts.get(song.id) ?? songOrder();
  render();
}

export function closeArranger() {
  if (!_open) return;
  stopPreview();
  if (_open.list.length) _drafts.set(_open.song.id, _open.list);
  _open = null;
  el("arrangeDialog").classList.add("hidden");
  el("sectionsArrangeBtn")?.focus();
}

async function fetchGrid(jobId) {
  try {
    const res = await fetch(`/api/jobs/${jobId}/beats`);
    // 404 is a song with no beat grid: it is arranged in equal parts.
    return res.ok ? await res.json() : null;
  } catch (e) {
    console.warn("[arranger] could not load the beat grid:", e);
    return null;
  }
}

/** Every block of the palette once, in song order: the song as it is. */
function songOrder() {
  return _open.palette.map((b) => ({ ...b, uid: nextUid() }));
}

/** Make `next` the arrangement, keeping the one it replaces for Undo. */
function edit(next) {
  if (!_open || _open.busy) return;
  stopPreview();
  _open.history.push(_open.list);
  if (_open.history.length > UNDO_DEPTH) _open.history.shift();
  _open.list = next;
  render();
}

function undo() {
  if (!_open?.history.length || _open.busy) return;
  stopPreview();
  _open.list = _open.history.pop();
  render();
}

// ─── Drawing ──────────────────────────────────────────────

function render() {
  if (!_open) return;
  renderPalette();
  renderStrip();
  renderSummary();
  const empty = _open.list.length === 0;
  el("arrangeUndo").disabled = _open.busy || _open.history.length === 0;
  el("arrangeReset").disabled = _open.busy;
  el("arrangeClearAll").disabled = _open.busy || empty;
  el("arrangeCreate").disabled = _open.busy || empty;
  el("arrangeTitle").disabled = _open.busy;
  const preview = el("arrangePreview");
  preview.hidden = !_bridge;
  preview.disabled = _open.busy || empty;
  const playing = Boolean(_open.preview);
  preview.classList.toggle("active", playing);
  preview.setAttribute("aria-pressed", String(playing));
  preview.querySelector(".arrange-preview-label").textContent = t(playing ? "arrange.stopPreview" : "arrange.preview");
}

function blockBars(block) {
  return barsIn(block.start, block.end, _open.lines);
}

function blockMeta(block) {
  const bars = blockBars(block);
  return bars ? plural("arrange.bars", bars) : fmtTime(block.end - block.start);
}

function renderPalette() {
  const host = el("arrangePalette");
  host.replaceChildren(
    ..._open.palette.map((block) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "arrange-chip";
      btn.style.setProperty("--block-color", block.color || PLAIN_BLOCK_COLOR);
      btn.disabled = _open.busy;
      btn.setAttribute("aria-label", t("arrange.addAria", { name: block.name }));
      const name = document.createElement("span");
      name.className = "arrange-chip-name";
      name.textContent = block.name;
      const meta = document.createElement("span");
      meta.className = "arrange-chip-meta";
      meta.textContent = blockMeta(block);
      btn.append(name, meta);
      btn.addEventListener("click", () => {
        edit(appendBlock(_open.list, block));
        el("arrangeStrip").lastElementChild?.scrollIntoView({ block: "nearest", inline: "end" });
      });
      return btn;
    }),
  );
}

function renderStrip() {
  const strip = el("arrangeStrip");
  const total = arrangementLength(_open.list);
  if (!_open.list.length) {
    const empty = document.createElement("p");
    empty.className = "arrange-empty";
    empty.textContent = t("arrange.empty");
    strip.replaceChildren(empty);
    return;
  }
  const count = _open.list.length;
  strip.replaceChildren(
    ..._open.list.map((block, index) => {
      const item = document.createElement("div");
      item.className = "arrange-block";
      item.setAttribute("role", "listitem");
      item.draggable = !_open.busy;
      item.dataset.index = String(index);
      item.style.setProperty("--block-color", block.color || PLAIN_BLOCK_COLOR);
      // Wide as its share of the edit, so the strip reads as a timeline.
      item.style.flexGrow = String((block.end - block.start) / total);
      item.style.minWidth = `${MIN_BLOCK_PX}px`;
      if (_open.preview?.index === index) item.classList.add("playing");

      const name = document.createElement("span");
      name.className = "arrange-block-name";
      name.textContent = block.name;
      const meta = document.createElement("span");
      meta.className = "arrange-block-meta";
      meta.textContent = blockMeta(block);
      const tools = document.createElement("span");
      tools.className = "arrange-block-tools";
      tools.append(
        toolButton("left", t("arrange.moveLeftAria", { name: block.name }), index === 0, () =>
          edit(moveBlock(_open.list, index, index - 1))),
        toolButton("copy", t("arrange.duplicateAria", { name: block.name }), false, () =>
          edit(duplicateBlock(_open.list, index))),
        toolButton("remove", t("arrange.removeAria", { name: block.name }), false, () =>
          edit(removeBlock(_open.list, index))),
        toolButton("right", t("arrange.moveRightAria", { name: block.name }), index === count - 1, () =>
          edit(moveBlock(_open.list, index, index + 1))),
      );
      item.append(name, meta, tools);
      item.addEventListener("dragstart", (e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", String(index));
        item.classList.add("dragging");
      });
      item.addEventListener("dragend", () => {
        item.classList.remove("dragging");
        clearDropMarks();
      });
      return item;
    }),
  );
}

const TOOL_ICONS = {
  left: "M15 18l-6-6 6-6",
  right: "M9 18l6-6-6-6",
  copy: "M9 9h11v11H9z M5 15H4V4h11v1",
  remove: "M18 6 6 18M6 6l12 12",
};

function toolButton(kind, label, disabled, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `arrange-tool arrange-tool-${kind}`;
  btn.disabled = disabled || _open.busy;
  btn.setAttribute("aria-label", label);
  btn.title = label;
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${TOOL_ICONS[kind]}"/></svg>`;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function renderSummary() {
  const length = arrangementLength(_open.list);
  const bars = _open.list.reduce((sum, b) => sum + blockBars(b), 0);
  const parts = [
    plural("arrange.blocks", _open.list.length),
    ...(bars ? [plural("arrange.bars", bars)] : []),
    fmtTime(length),
  ];
  el("arrangeSummary").textContent = `${parts.join(" · ")}  ${t("arrange.originalLength", { time: fmtTime(_open.song.duration) })}`;
}

// ─── Drag to reorder ──────────────────────────────────────
// The buttons on each block do the same with a click or a key.

/** The index a drop at clientX lands at: before the block whose middle it is left of. */
function dropIndex(strip, clientX) {
  const blocks = [...strip.querySelectorAll(".arrange-block")];
  for (const [i, block] of blocks.entries()) {
    const r = block.getBoundingClientRect();
    if (clientX < r.left + r.width / 2) return i;
  }
  return blocks.length;
}

function clearDropMarks() {
  for (const b of document.querySelectorAll(".arrange-block.drop-before, .arrange-block.drop-after")) {
    b.classList.remove("drop-before", "drop-after");
  }
}

function wireStripDrop(strip) {
  strip.addEventListener("dragover", (e) => {
    if (!_open || _open.busy) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    clearDropMarks();
    const at = dropIndex(strip, e.clientX);
    const blocks = strip.querySelectorAll(".arrange-block");
    if (at < blocks.length) blocks[at].classList.add("drop-before");
    else blocks[blocks.length - 1]?.classList.add("drop-after");
  });
  strip.addEventListener("dragleave", (e) => {
    if (!strip.contains(e.relatedTarget)) clearDropMarks();
  });
  strip.addEventListener("drop", (e) => {
    if (!_open || _open.busy) return;
    e.preventDefault();
    clearDropMarks();
    const from = Number(e.dataTransfer.getData("text/plain"));
    if (!Number.isInteger(from)) return;
    const at = dropIndex(strip, e.clientX);
    // Dropping after itself is the same place, once it is taken out.
    const to = at > from ? at - 1 : at;
    if (to !== from) edit(moveBlock(_open.list, from, to));
  });
}

// ─── Preview ──────────────────────────────────────────────
// Plays the arrangement in the studio by jumping the playhead from the end
// of each block to the start of the next. The jumps land within a frame, so
// it is a sketch of the edit; the render cuts at exact samples.

function togglePreview() {
  if (_open?.preview) stopPreview();
  else startPreview();
}

function startPreview() {
  if (!_bridge || !_open?.list.length) return;
  _bridge.clearLoop();
  _bridge.seek(_open.list[0].start);
  _bridge.play();
  _open.preview = { index: 0, frame: requestAnimationFrame(previewTick), started: false };
  render();
}

function previewTick() {
  const preview = _open?.preview;
  if (!preview) return;
  const playing = _bridge.isPlaying();
  // Paused from the footer or the keyboard: the preview is over.
  if (preview.started && !playing) {
    stopPreview();
    return;
  }
  preview.started ||= playing;
  const time = _bridge.getTime();
  if (time != null) {
    const next = previewStep(_open.list, preview.index, time);
    if (next === -1) {
      stopPreview();
      return;
    }
    if (next !== preview.index) {
      preview.index = next;
      _bridge.seek(_open.list[next].start);
      render();
    }
  }
  preview.frame = requestAnimationFrame(previewTick);
}

function stopPreview() {
  const preview = _open?.preview;
  if (!preview) return;
  cancelAnimationFrame(preview.frame);
  _open.preview = null;
  if (_bridge.isPlaying()) _bridge.pause();
  render();
}

// ─── Render ───────────────────────────────────────────────

function setStatus(text, { error = false } = {}) {
  const status = el("arrangeStatus");
  status.textContent = text;
  status.classList.toggle("error", error);
}

async function createEdit() {
  if (!_open || _open.busy || !_open.list.length) return;
  stopPreview();
  const open = _open;
  open.busy = true;
  setStatus(t("arrange.rendering"));
  render();
  try {
    // The edit's sections are cut from the saved ones: save any change first.
    await flushSectionsSave();
    const title = el("arrangeTitle").value.trim();
    const res = await fetch(`/api/jobs/${open.song.id}/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ blocks: toRequestBlocks(open.list), ...(title ? { title } : {}) }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(typeof body?.detail === "string" ? body.detail : `HTTP ${res.status}`);
    addFinishedSongToLibrary(body);
    if (_open === open) {
      open.busy = false;
      closeArranger();
    }
    // After closing, which keeps a draft: this one is made.
    _drafts.delete(open.song.id);
    openTrackInStudio(body.job_id);
  } catch (e) {
    console.warn("[arranger] the edit was not made:", e);
    if (_open !== open) return;
    open.busy = false;
    setStatus(t("arrange.failed", { reason: e.message }), { error: true });
    render();
  }
}
