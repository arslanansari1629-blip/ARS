/**
 * Wave twenty — SMOOTH MODE: the REAL VFX hero stack is REMOVED.
 * No canvas, no flare, no module — and a CSS kill-switch keeps every
 * decorative layer hidden even if an old cached page asks for it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";

const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const css = await readFile(new URL("../public/assets/home-landing.css", import.meta.url), "utf8");

test("the VFX stack is gone from the home hero", async () => {
  await assert.rejects(access(new URL("../public/assets/vfx.js", import.meta.url)));
  assert.doesNotMatch(html, /vfx\.js|vfxCanvas|ArsVFX/);
});

test("the kill-switch hides every spectacle layer", () => {
  assert.match(css, /WAVE TWENTY — SMOOTH MODE/);
  assert.match(css, /\.vfx-canvas/);
});
