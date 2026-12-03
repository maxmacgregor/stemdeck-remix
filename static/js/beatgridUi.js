// Toolbar wiring for the beat grid editor.
//
// Kept separate from beatgrid.js so that module stays pure grid logic and
// canvas rendering, with no knowledge of which buttons happen to drive it.

import {
  bgToolbar, bgUndoBtn, bgRedoBtn, bgResetBtn, bgDoneBtn,
  bgRippleEl, bgSnapEl, bgBarLenEl, bgHintEl, metronome, metroEditBtn,
  bgTempoEl, bgHalveBtn, bgDoubleBtn, bgSuspectBtn,
} from "./state.js";
import {
  setBeatGridEditing, isBeatGridEditing, setBeatGridTool, getBeatGridTool,
  setBeatGridRipple, getBeatGridRipple, setBeatGridSnap, getBeatGridSnap,
  undoBeatGrid, redoBeatGrid, resetBeatGrid, canUndo, canRedo,
  barLengthAt, setBarLengthAt, getBeats,
  halveBeatGrid, doubleBeatGrid, getSuspectBeats, getGridBpm, getGridDuration, onBeatGridCommit,
} from "./beatgrid.js";
import {
  applyMetronomeAccent, toggleMetronome, onMetronomeToggle, setPlayheadTime, transport,
} from "./transport.js";
import { t } from "./i18n.js";

const TOOL_BTNS = [
  ["bg-tool-move", "move", "Drag a beat to retime the region. Alt-drag moves one beat."],
  ["bg-tool-insert", "insert", "Click anywhere on the waveform to add a beat."],
  ["bg-tool-delete", "delete", "Click a beat to remove it. Right-click works in any tool."],
  ["bg-tool-bar", "bar", "Click a beat to mark it as a downbeat, or unmark it."],
];

let _available = false;

function _syncTools() {
  const active = getBeatGridTool();
  for (const [id, tool, hint] of TOOL_BTNS) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    const on = tool === active;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-checked", on ? "true" : "false");
    // The hint is cut to one line beside the tempo tools; the title keeps it whole.
    if (on && bgHintEl) bgHintEl.textContent = bgHintEl.title = hint;
  }
}

export function syncBeatGridButtons() {
  if (bgUndoBtn) bgUndoBtn.disabled = !canUndo();
  if (bgRedoBtn) bgRedoBtn.disabled = !canRedo();
  _syncGridReadout();
}

/** The tempo readout and the suspect-beat counter, from the grid as edited. */
function _syncGridReadout() {
  const bpm = getGridBpm();
  if (bgTempoEl) {
    bgTempoEl.textContent = Number.isFinite(bpm) ? t("beatgrid.tempo", { bpm: bpm.toFixed(2) }) : "–";
  }
  if (bgSuspectBtn) {
    const n = getSuspectBeats().length;
    bgSuspectBtn.classList.toggle("hidden", n === 0);
    bgSuspectBtn.textContent = t("beatgrid.suspect", { n });
  }
}

/**
 * Move the playhead to just before the next suspect beat after it, wrapping
 * to the first, and bring it into view: the beat is checked by ear, so the
 * playhead lands a beat early to hear the lead-in to it.
 */
function _jumpToNextSuspect() {
  const beats = getBeats();
  const suspects = getSuspectBeats();
  if (!suspects.length) return;
  const now = transport()?.getCurrentTime?.() ?? 0;
  const lead = (i) => Math.max(0, beats[Math.max(0, i - 1)]);
  const next = suspects.find((i) => lead(i) > now + 0.05) ?? suspects[0];
  const at = lead(next);
  setPlayheadTime(at);
  const wave = document.getElementById("wave-scroll");
  const duration = getGridDuration();
  if (wave && duration > 0 && wave.scrollWidth > wave.clientWidth) {
    const x = (beats[next] / duration) * wave.scrollWidth;
    if (x < wave.scrollLeft + 24 || x > wave.scrollLeft + wave.clientWidth - 160) {
      wave.scrollLeft = Math.max(0, x - wave.clientWidth / 3);
    }
  }
}

/** Reflect the bar length in force at the current grid position. */
function _syncBarLen() {
  if (bgBarLenEl) bgBarLenEl.value = String(barLengthAt(0));
}

export function setBeatGridAvailable(on) {
  _available = !!on;
  if (metroEditBtn) metroEditBtn.disabled = !_available;
  if (!_available && isBeatGridEditing()) toggleBeatGridEditor(false);
}

export function toggleBeatGridEditor(force) {
  if (!bgToolbar) return;
  const next = force === undefined ? !isBeatGridEditing() : !!force;
  if (next && !_available) return;
  // The editor is a click-track tool: it edits the beats the click plays, and
  // the way to check an edit is to hear it. So opening it switches the click
  // on, the same way choosing a vocal mode switches vocals on, and switching
  // the click off closes it (see wireBeatGridUi). Otherwise Grid could stay
  // lit inside the panel of a feature that is off (#655).
  if (next) toggleMetronome(true);
  setBeatGridEditing(next);
  bgToolbar.classList.toggle("hidden", !next);
  // The Grid button is a press-to-open toggle like the click and count-in
  // buttons beside it, so its lit state is synced here -- the one place every
  // open and close runs through, including Done, Escape and losing the grid.
  if (metroEditBtn) {
    metroEditBtn.classList.toggle("active", next);
    metroEditBtn.setAttribute("aria-pressed", next ? "true" : "false");
  }
  if (next) {
    _syncTools();
    _syncBarLen();
    syncBeatGridButtons();
  }
}

export function wireBeatGridUi() {
  if (!bgToolbar) return;

  for (const [id, tool] of TOOL_BTNS) {
    document.getElementById(id)?.addEventListener("click", () => {
      setBeatGridTool(tool);
      _syncTools();
    });
  }

  if (bgRippleEl) {
    bgRippleEl.checked = getBeatGridRipple();
    bgRippleEl.addEventListener("change", () => setBeatGridRipple(bgRippleEl.checked));
  }
  if (bgSnapEl) {
    bgSnapEl.checked = getBeatGridSnap();
    bgSnapEl.addEventListener("change", () => setBeatGridSnap(bgSnapEl.checked));
  }
  bgBarLenEl?.addEventListener("change", () => {
    const n = parseInt(bgBarLenEl.value, 10);
    if (Number.isFinite(n)) {
      setBarLengthAt(0, n);
      bgBarLenEl.value = String(barLengthAt(0));
    }
  });

  metroEditBtn?.addEventListener("click", () => toggleBeatGridEditor());
  onMetronomeToggle((on) => {
    if (!on && isBeatGridEditing()) toggleBeatGridEditor(false);
  });

  bgHalveBtn?.addEventListener("click", () => { halveBeatGrid(); _syncBarLen(); syncBeatGridButtons(); });
  bgDoubleBtn?.addEventListener("click", () => { doubleBeatGrid(); _syncBarLen(); syncBeatGridButtons(); });
  bgSuspectBtn?.addEventListener("click", _jumpToNextSuspect);
  // Every committed change (a drag, an insert, undo, a new song) refreshes
  // the readout, whichever control made it.
  onBeatGridCommit(() => {
    _syncGridReadout();
    if (bgUndoBtn) bgUndoBtn.disabled = !canUndo();
    if (bgRedoBtn) bgRedoBtn.disabled = !canRedo();
  });

  bgUndoBtn?.addEventListener("click", () => { undoBeatGrid(); syncBeatGridButtons(); });
  bgRedoBtn?.addEventListener("click", () => { redoBeatGrid(); syncBeatGridButtons(); });
  bgDoneBtn?.addEventListener("click", () => toggleBeatGridEditor(false));

  bgResetBtn?.addEventListener("click", async () => {
    const grid = await resetBeatGrid();
    if (grid) {
      // Push the restored grid straight into the click so the change is
      // audible immediately rather than on the next track load.
      metronome?.setBeats?.(getBeats());
      applyMetronomeAccent();
    }
    _syncBarLen();
    syncBeatGridButtons();
  });

  // Undo/redo while the editor is open. Scoped to the editor so it cannot
  // shadow anything else the app binds these to.
  document.addEventListener("keydown", (e) => {
    if (!isBeatGridEditing()) return;
    if (e.target instanceof HTMLInputElement) return;
    const meta = e.metaKey || e.ctrlKey;
    if (meta && e.code === "KeyZ") {
      e.preventDefault();
      if (e.shiftKey) redoBeatGrid();
      else undoBeatGrid();
      syncBeatGridButtons();
    } else if (e.code === "Escape") {
      e.preventDefault();
      toggleBeatGridEditor(false);
    }
  });
}
