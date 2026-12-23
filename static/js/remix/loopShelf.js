// loopShelf.js: the user's own sound loops on the Arrange screen.
//
// Bring in short recordings, listen to them at the remix's tempo, and put them
// under clips by button or by dragging. They belong to the library, so every
// remix can use them (app/core/loops.py).
//
// The page (remixApp.js) owns the player and every edit; this asks it through
// `app`: { loops(), bpm(), used(), refresh(), audition(id), lay(id), append(id),
//          press(event, loop, onClick), toast(msg, opts) }.

const $ = (id) => document.getElementById(id);
const el = {
  panel: $("rxLoops"), chips: $("rxLoopChips"), hint: $("rxLoopHint"), tools: $("rxLoopTools"),
  beats: $("rxLoopBeats"), lay: $("rxLoopLay"), own: $("rxLoopOwn"), del: $("rxLoopDelete"),
  file: $("rxLoopFile"), add: $("rxLoopAdd"),
};

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const LENGTHS = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128];
const beatsText = (n) => (n % 4 === 0 ? `${n / 4} bar${n === 4 ? "" : "s"}` : `${n} beat${n === 1 ? "" : "s"}`);

/** The lengths that play at `bpm` without stretching the loop too far, and the one it has. */
export function lengthsFor(loop, bpm) {
  const fits = LENGTHS.filter((n) => {
    const ratio = (n * 60) / loop.seconds / bpm;
    return ratio >= 1 / 1.25 && ratio <= 1.25;
  });
  return [...new Set([...fits, loop.beats])].sort((a, b) => a - b);
}

export function createLoopShelf(app) {
  let picked = null;
  let playing = null;

  const current = () => app.loops().find((l) => l.id === picked);

  function render() {
    const loops = app.loops();
    const used = app.used();
    el.chips.innerHTML = loops.map((l) => `
      <button type="button" class="rx-loop-chip${l.id === picked ? " picked" : ""}${l.id === playing ? " playing" : ""}${used.includes(l.id) ? " used" : ""}"
        data-id="${l.id}" title="${esc(l.name)} · ${beatsText(l.beats)}. Click to listen, drag onto a clip to play it there.">${esc(l.name)}</button>`).join("");
    el.hint.classList.toggle("hidden", loops.length > 0);
    const loop = current();
    el.tools.classList.toggle("hidden", !loop);
    if (!loop) return;
    el.beats.innerHTML = lengthsFor(loop, app.bpm())
      .map((n) => `<option value="${n}"${n === loop.beats ? " selected" : ""}>${beatsText(n)}</option>`).join("");
    el.del.textContent = el.del.dataset.armed === loop.id ? "Delete?" : "Delete";
  }

  async function load() {
    try {
      await app.refresh();
    } catch (e) {
      app.toast(`Could not read your loops: ${e.message}`, { error: true });
    }
  }

  async function send(path, opts) {
    const res = await fetch(`/api/loops${path}`, opts);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof body.detail === "string" ? body.detail : `HTTP ${res.status}`);
    return body;
  }

  async function add(files) {
    let last = null;
    for (const file of files) {
      const form = new FormData();
      form.append("file", file);
      form.append("bpm", String(app.bpm()));
      try {
        last = await send("", { method: "POST", body: form });
      } catch (e) {
        app.toast(`${file.name}: ${e.message}`, { error: true, ms: 6000 });
      }
    }
    if (!last) return;
    picked = last.id;
    await load();
    app.toast("Click a loop to hear it in time, then drag it onto a clip", { ms: 4000 });
  }

  function showPlaying(id) {
    if (id === playing) return;
    playing = id;
    for (const c of el.chips.children) c.classList.toggle("playing", c.dataset.id === id);
  }

  el.add.addEventListener("click", () => el.file.click());
  el.file.addEventListener("change", () => { add([...el.file.files]); el.file.value = ""; });
  el.panel.addEventListener("dragover", (e) => { e.preventDefault(); el.panel.classList.add("dropping"); });
  el.panel.addEventListener("dragleave", () => el.panel.classList.remove("dropping"));
  el.panel.addEventListener("drop", (e) => {
    e.preventDefault();
    el.panel.classList.remove("dropping");
    add([...e.dataTransfer.files]);
  });

  el.chips.addEventListener("pointerdown", (e) => {
    const loop = app.loops().find((l) => l.id === e.target.closest(".rx-loop-chip")?.dataset.id);
    if (!loop || e.button !== 0) return;
    e.preventDefault();
    app.press(e, loop, () => {
      picked = loop.id;
      delete el.del.dataset.armed;
      render();
      app.audition(loop.id);
    });
  });
  el.beats.addEventListener("change", async () => {
    try {
      await send(`/${picked}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ beats: Number(el.beats.value) }),
      });
    } catch (e) {
      app.toast(e.message, { error: true });
    }
    el.beats.blur();
    await load();
  });
  el.lay.addEventListener("click", () => app.lay(picked));
  el.own.addEventListener("click", () => app.append(picked));
  el.del.addEventListener("click", async () => {
    const loop = current();
    if (el.del.dataset.armed !== loop.id) {
      el.del.dataset.armed = loop.id;
      if (app.used().includes(loop.id)) app.toast("This remix uses it. Delete it anyway?");
      render();
      return;
    }
    delete el.del.dataset.armed;
    try {
      await send(`/${loop.id}`, { method: "DELETE" });
      picked = null;
    } catch (e) {
      app.toast(e.message, { error: true });
    }
    await load();
  });

  return { render, load, showPlaying };
}
