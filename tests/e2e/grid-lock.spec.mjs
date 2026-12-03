// Lock to steady tempo, and the grid tools that prepare a song for it.
//
// The export menu's lock row: filled from the grid, holding off what a locked
// export cannot do (a region, a count-in), refusing a tempo the server would,
// and asking the real server for locked files. The grid editor's tempo
// readout, half/double, and the jump to a beat that breaks the tempo.
//
// The warp itself is covered by tests/test_grid_lock.py; the rules the menu
// applies by tests/js/grid-lock.test.mjs.

import { test, expect } from "@playwright/test";
import { openStudio, exportUi, waitForClickTrack, JOB_ID } from "./helpers.mjs";

async function openLock(page) {
  await openStudio(page);
  await waitForClickTrack(page, { revealOptions: false });
  const ui = exportUi(page);
  await ui.open();
  return ui;
}

test.describe("export: lock to steady tempo", () => {
  test("the tempo box starts at the grid's tempo and the note says what will happen", async ({ page }) => {
    await openLock(page);
    await expect(page.locator("#t-export-lock-wrap")).toBeVisible();
    await expect(page.locator("#t-export-lock-bpm")).toHaveValue("120");
    await expect(page.locator("#t-export-lock-note")).toBeHidden();
    await page.locator("#t-export-lock").check();
    await expect(page.locator("#t-export-lock-note")).toBeVisible();
    await expect(page.locator("#t-export-lock-note")).toContainText("120 BPM");
    // The panel stayed open: ticking an option is not "away".
    await expect(page.locator("#t-export-panel")).not.toHaveClass(/hidden/);
  });

  test("a lock holds off the count-in and the region, and gives them back", async ({ page }) => {
    await openLock(page);
    const countIn = page.locator("#t-export-count-in");
    await expect(countIn).toBeEnabled();
    await page.locator("#t-export-lock").check();
    await expect(countIn).toBeDisabled();
    await expect(page.locator("#t-export-region")).toHaveAttribute("aria-disabled", "true");
    await page.locator("#t-export-lock").uncheck();
    await expect(countIn).toBeEnabled();
  });

  test("Export Extracted Stems asks the server for locked files", async ({ page, request }) => {
    const ui = await openLock(page);
    await page.locator("#t-export-lock").check();
    await page.locator("#t-export-lock-bpm").fill("118");
    const download = page.waitForEvent("download");
    await ui.stems.click();
    const dl = await download;
    const url = new URL(dl.url());
    expect(url.pathname).toBe(`/api/jobs/${JOB_ID}/stems/all.zip`);
    expect(url.searchParams.get("lock_bpm")).toBe("118");
    expect(dl.suggestedFilename()).toMatch(/_stems_118bpm\.zip$/);
    const res = await request.get(url.pathname + url.search);
    expect(res.status()).toBe(200);
    expect((await res.body()).includes(Buffer.from("_118bpm_"))).toBe(true);
  });

  test("Export Mix asks for a locked whole-song mix", async ({ page, request }) => {
    const ui = await openLock(page);
    await page.locator("#t-export-lock").check();
    const download = page.waitForEvent("download");
    await ui.mix.click();
    const dl = await download;
    const url = new URL(dl.url());
    expect(url.searchParams.get("lock_bpm")).toBe("120");
    expect(url.searchParams.has("start")).toBe(false);
    expect(url.searchParams.has("count_in")).toBe(false);
    expect(dl.suggestedFilename()).toMatch(/_120bpm\.wav$/);
    const res = await request.get(url.pathname + url.search);
    expect(res.status()).toBe(200);
  });

  test("a tempo too far from the song is refused before anything downloads", async ({ page }) => {
    const ui = await openLock(page);
    await page.locator("#t-export-lock").check();
    await page.locator("#t-export-lock-bpm").fill("85");
    await expect(page.locator("#t-export-lock-note")).toHaveClass(/problem/);
    await expect(page.locator("#t-export-lock-note")).toContainText("too far");
    let downloaded = false;
    page.on("download", () => { downloaded = true; });
    await ui.stems.click();
    await expect(ui.error).toContainText("too far");
    expect(downloaded).toBe(false);
  });

  test("the lock row goes with the other audio-only rows under MP4", async ({ page }) => {
    await openLock(page);
    await page.evaluate(() => document.querySelector("#t-export-panel").classList.add("fmt-mp4"));
    await expect(page.locator("#t-export-lock-wrap")).toBeHidden();
  });
});

test.describe("grid editor: tempo tools", () => {
  async function openGrid(page) {
    await openStudio(page);
    await waitForClickTrack(page);
    await page.locator("#t-metro-edit").click();
    await expect(page.locator("#beatgrid-toolbar")).not.toHaveClass(/hidden/);
  }
  const beatCount = (page) =>
    page.evaluate(async () => (await import("/js/beatgrid.js")).getBeats().length);

  test("half and double change the pulse, the readout follows, undo restores", async ({ page }) => {
    await openGrid(page);
    await expect(page.locator("#bg-tempo")).toHaveText("120.00 BPM");
    const n = await beatCount(page);
    await page.locator("#bg-halve").click();
    await expect(page.locator("#bg-tempo")).toHaveText("60.00 BPM");
    expect(await beatCount(page)).toBe(Math.ceil(n / 2));
    await page.locator("#bg-double").click();
    await expect(page.locator("#bg-tempo")).toHaveText("120.00 BPM");
    await page.locator("#bg-undo").click();
    await expect(page.locator("#bg-tempo")).toHaveText("60.00 BPM");
    await page.locator("#bg-undo").click();
    expect(await beatCount(page)).toBe(n);
  });

  test("a missing beat is flagged and the jump lands the playhead before it", async ({ page }) => {
    await openGrid(page);
    const suspect = page.locator("#bg-suspect");
    await expect(suspect).toBeHidden();
    // Delete the beat at 3.0 s with the Delete tool, as a person would.
    await page.locator("#bg-tool-delete").click();
    const box = await page.locator("#beatgrid-canvas").boundingBox();
    const duration = await page.evaluate(async () => (await import("/js/beatgrid.js")).getGridDuration());
    // Near the top: the footer overlaps the canvas's lower half.
    await page.mouse.click(box.x + (3.0 / duration) * box.width, box.y + 40);
    await expect(suspect).toBeVisible();
    await expect(suspect).toContainText("1");
    await suspect.click();
    // One beat before the gap (2.5 s -> lead-in from 2.0 s).
    const t = await page.evaluate(async () => (await import("/js/transport.js")).transport()?.getCurrentTime?.());
    expect(t).toBeCloseTo(2.0, 1);
  });
});
