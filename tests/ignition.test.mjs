/**
 * Wave twenty — SMOOTH MODE: the IGNITION burnout (BMW sound, smoke,
 * tachometer HUD) is REMOVED. These pins keep it removed: no module,
 * no markup, no script tag, and the perf engine pinned to lite so no
 * animation engine ever arms again.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";

const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const shell = await readFile(new URL("../public/assets/shell.mjs", import.meta.url), "utf8");
const sw = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

test("the burnout is gone: no module, no cockpit, no sound", async () => {
  await assert.rejects(access(new URL("../public/assets/ignition.js", import.meta.url)));
  assert.doesNotMatch(html, /ignition\.js|fx9Ignite|fx9Smoke|Burnout/);
});

test("the whole site runs in the lite tier, permanently", () => {
  assert.match(shell, /SMOOTH MODE/);
  assert.match(shell, /let tier = "lite";/);
});

test("the service worker no longer precaches the removed spectacle", () => {
  assert.doesNotMatch(sw, /ignition\.js|vfx\.js|opening\.js/);
  assert.match(sw, /arsvibe-v100/);
});
