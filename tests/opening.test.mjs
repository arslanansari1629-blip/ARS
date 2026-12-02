/**
 * Wave twenty — SMOOTH MODE: the Hollywood opening-credits overlay is
 * REMOVED. The home page now opens straight onto its content — no
 * intro, no skip button, no module — for every visitor, every time.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";

const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");

test("the opening overlay and its conductor are gone", async () => {
  await assert.rejects(access(new URL("../public/assets/opening.js", import.meta.url)));
  assert.doesNotMatch(html, /arsOpening|opening\.js|Skip intro/);
});
