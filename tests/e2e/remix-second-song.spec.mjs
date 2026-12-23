// The Arrange screen's second song: pick one, swap its vocals into the remix,
// and get the same thing back after a reload, an undo and an export.
//
// The matching itself is covered by tests/test_steady.py, and where each clip
// plays the second song from by tests/js/remixModel.test.mjs.

import { test, expect } from "@playwright/test";
import { JOB_ID, SIBLING_JOB_ID } from "./helpers.mjs";

const loaded = (page) => expect(page.locator("#rxLoading")).toBeHidden({ timeout: 30_000 });

/** A 16-bit mono WAV of a tone. */
function tone(seconds) {
  const n = Math.round(44100 * seconds);
  const pcm = Buffer.alloc(44 + 2 * n);
  pcm.write("RIFF", 0); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write("WAVEfmt ", 8);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
  pcm.writeUInt32LE(44100, 24); pcm.writeUInt32LE(88200, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34);
  pcm.write("data", 36); pcm.writeUInt32LE(2 * n, 40);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(6000 * Math.sin(i / 20)), 44 + 2 * i);
  return pcm;
}

async function openWithSecondSong(page) {
  await page.goto(`/remix.html?job=${JOB_ID}`);
  await loaded(page);
  await page.locator("#rxNew").click();
  await loaded(page);
  await page.locator("#rxGuestAdd").click();
  await page.locator(`.rx-pick[data-id="${SIBLING_JOB_ID}"]`).click();
  await expect(page.locator("#rxGuestVocals")).toBeVisible({ timeout: 30_000 });
  await loaded(page);
}

test.describe("remix: a second song", () => {
  test("its vocals are swapped in, saved, and exported", async ({ page, request }) => {
    await openWithSecondSong(page);
    // Two songs stay in time only at a steady tempo, so it can't be turned off.
    await expect(page.locator("#rxSteady")).toBeChecked();
    await expect(page.locator("#rxSteady")).toBeDisabled();

    await page.locator("#rxGuestVocals").click();
    const badges = page.locator(".rx-over-badge");
    await expect(badges.first()).toHaveText("2: VOCALS");
    await expect(page.locator(".rx-mute-badge").first()).toHaveText("VOC");
    await expect(page.locator("#rxSave")).toHaveText("Saved");

    const count = await badges.count();
    const id = await page.locator("#rxRemixSelect").inputValue();
    await page.reload();
    await loaded(page);
    await expect(badges).toHaveCount(count);

    const res = await request.get(`/api/jobs/${JOB_ID}/remixes/${id}/export.wav`);
    expect(res.status()).toBe(200);
  });

  test("a clip sets a level for each stem and blends in, and keeps both", async ({ page, request }) => {
    await openWithSecondSong(page);
    const pick = () => page.locator(".rx-clip").nth(1).locator(".rx-clip-head").click();
    await page.locator(".rx-clip .rx-clip-head").first().click();
    await page.keyboard.press("Shift+S");
    await pick();
    await page.locator("#rxGuestVocals").click();
    const own = page.locator('[data-level="drums"][data-deck=""]');
    const theirs = page.locator('[data-level="vocals"][data-deck="over"]');
    await own.fill("-9");
    await own.dispatchEvent("change");
    await theirs.fill("-4");
    await theirs.dispatchEvent("change");
    await page.locator("#rxBlend").selectOption("0.5");
    await expect(page.locator(".rx-fade.blend")).toHaveCount(2);
    await expect(page.locator("#rxSave")).toHaveText("Saved");

    const id = await page.locator("#rxRemixSelect").inputValue();
    await page.reload();
    await loaded(page);
    await pick();
    await expect(own).toHaveValue("-9");
    await expect(theirs).toHaveValue("-4");
    await expect(page.locator("#rxBlend")).toHaveValue("0.5");
    await own.dblclick();
    await expect(own).toHaveValue("0");
    expect((await request.get(`/api/jobs/${JOB_ID}/remixes/${id}/export.wav`)).status()).toBe(200);
  });

  test("a section of it is dragged in as its own clip, and leaves with it", async ({ page }) => {
    await openWithSecondSong(page);
    const clips = page.locator(".rx-clip");
    const before = await clips.count();
    const from = await page.locator("#rxGuestSections .rx-src-chip").first().boundingBox();
    const to = await clips.first().boundingBox();
    await page.mouse.move(from.x + 5, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 20, to.y + 20, { steps: 5 });
    await page.mouse.move(to.x + 2, to.y + 20);
    await page.mouse.up();
    await expect(clips).toHaveCount(before + 1);
    await expect(clips.first().locator(".rx-over-badge")).toHaveText("2: ALL");
    await expect(clips.first().locator(".rx-mute-badge")).toHaveCount(0);

    await page.locator("#rxGuestRemove").click();
    await expect(clips).toHaveCount(before);
  });

  test("removing it brings the first song's vocals back, and undo brings it back", async ({ page }) => {
    await openWithSecondSong(page);
    await page.locator("#rxGuestVocals").click();
    await page.locator("#rxGuestRemove").click();
    await expect(page.locator("#rxGuestAdd")).toBeVisible();
    await expect(page.locator(".rx-over-badge")).toHaveCount(0);
    await expect(page.locator(".rx-mute-badge")).toHaveCount(0);

    await page.locator("#rxUndo").click();
    await expect(page.locator(".rx-over-badge").first()).toHaveText("2: VOCALS");
    await expect(page.locator("#rxGuestVocals")).toBeVisible();
  });

  test("a tempo out of reach is refused and the remix stays as it was", async ({ page }) => {
    await openWithSecondSong(page);
    const bpm = page.locator("#rxSteadyBpm");
    const before = await bpm.inputValue();
    await bpm.fill("165");
    await bpm.press("Enter");
    await expect(page.locator("#rxToast")).toContainText("too far");
    await loaded(page);
    await expect(bpm).toHaveValue(before);
  });

  test("a miscounted song is put right without leaving the screen, and put back", async ({ page }) => {
    await page.goto(`/remix.html?job=${JOB_ID}`);
    await loaded(page);
    await page.locator("#rxNew").click();
    await loaded(page);
    const bpm = page.locator("#rxBpm");
    const before = await bpm.textContent();
    await page.locator("#rxFix").click();
    await expect(page.locator("#rxBeatNote")).toContainText("Press play");
    await expect(page.locator("#rxBeatSave")).toBeDisabled(); // nothing changed yet
    await page.locator("#rxBeatHalf").click();
    await page.locator("#rxBeatSave").click();
    await expect(bpm).toHaveText(`${Math.round(parseInt(before, 10) / 2)} BPM`);
    await loaded(page);

    await page.locator("#rxFix").click();
    await page.locator("#rxBeatReset").click();
    await expect(bpm).toHaveText(before);
  });

  test("a one-shot is dropped on a beat, and the remix is kept as stems and as a song", async ({ page, request }) => {
    await page.goto(`/remix.html?job=${JOB_ID}`);
    await loaded(page);
    await page.locator("#rxNew").click();
    await loaded(page);
    await page.locator("#rxLoopFile").setInputFiles({ name: "Air horn.wav", mimeType: "audio/wav", buffer: tone(0.5) });
    const chip = page.locator(".rx-loop-chip", { hasText: "Air horn" });
    const from = await chip.boundingBox();
    const to = await page.locator(".rx-clip").first().boundingBox();
    await page.mouse.move(from.x + 10, from.y + 10);
    await page.mouse.down();
    await page.mouse.move(to.x + 30, to.y + 60, { steps: 5 });
    await page.mouse.up();
    await expect(page.locator(".rx-shot")).toHaveText("Air horn", { timeout: 30_000 });
    await expect(page.locator("#rxSave")).toHaveText("Saved");

    const id = await page.locator("#rxRemixSelect").inputValue();
    expect((await request.get(`/api/jobs/${JOB_ID}/remixes/${id}/stems.zip`)).status()).toBe(200);
    const made = page.waitForResponse((r) => r.url().endsWith("/song"));
    await page.locator("#rxExport").click();
    await page.locator("#rxToLibrary").click();
    const { job_id: song } = await (await made).json();
    await expect(page.locator("#rxToast")).toContainText("in your library");
    await page.goto(`/remix.html?job=${song}`);
    await loaded(page);
    await expect(page.locator(".rx-clip").first()).toBeVisible();

    await request.delete(`/api/jobs/${song}`);
    for (const loop of await (await request.get("/api/loops")).json()) await request.delete(`/api/loops/${loop.id}`);
  });

  test("a sound loop is brought in, put under a clip, and exported for rekordbox", async ({ page, request }) => {
    await page.goto(`/remix.html?job=${JOB_ID}`);
    await loaded(page);
    await page.locator("#rxNew").click();
    await loaded(page);
    // Four beats at the song's 120 BPM.
    const pcm = tone(2);
    await page.locator("#rxLoopFile").setInputFiles({ name: "Tone 120bpm.wav", mimeType: "audio/wav", buffer: pcm });
    await expect(page.locator(".rx-loop-chip")).toHaveText("Tone 120bpm");

    await page.locator(".rx-clip").first().click();
    await page.locator("#rxLoopLay").click();
    await expect(page.locator(".rx-loop-badge")).toHaveText("Tone 120bpm");
    await expect(page.locator("#rxSteady")).toBeChecked(); // loops need one
    await expect(page.locator("#rxSave")).toHaveText("Saved");
    await expect.poll(() => page.evaluate(() => window.__remix.player.stems().some((n) => n.startsWith("l:")))).toBe(true);

    await page.locator("#rxExport").click();
    await page.locator("#rxRekordbox").click();
    await expect(page.locator("#rxRb")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("#rxRbLibrary")).toContainText("stemdeck.xml");

    for (const loop of await (await request.get("/api/loops")).json()) await request.delete(`/api/loops/${loop.id}`);
  });
});
