// The Arrange screen's second song: pick one, swap its vocals into the remix,
// and get the same thing back after a reload, an undo and an export.
//
// The matching itself is covered by tests/test_steady.py, and where each clip
// plays the second song from by tests/js/remixModel.test.mjs.

import { test, expect } from "@playwright/test";
import { JOB_ID, SIBLING_JOB_ID } from "./helpers.mjs";

const loaded = (page) => expect(page.locator("#rxLoading")).toBeHidden({ timeout: 30_000 });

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
});
