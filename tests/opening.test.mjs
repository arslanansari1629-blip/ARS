/**
 * Wave twelve — OPENING CREDITS: the Hollywood-studio intro.
 * A flip-book panel montage, a camera rush, and the metallic
 * ARSVIBE wordmark. The etiquette is the feature, and it is pinned:
 * once per session, instantly skippable, invisible to reduced-motion
 * and lite readers, scroll always restored, and a CSS failsafe that
 * clears the overlay even if the conductor module never loads.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const js = await readFile(new URL("../public/assets/opening.js", import.meta.url), "utf8");
const css = await readFile(new URL("../public/assets/home-landing.css", import.meta.url), "utf8");
const sw = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

test("the opening stage is in the page: panels, wordmark, skip", () => {
  assert.match(html, /id="arsOpening"/, "opening overlay missing");
  assert.match(html, /ars-panel/, "flip-book panels missing");
  assert.match(html, /platforms\/pw\.png/, "panels must show the universe's own worlds");
  assert.match(html, /ars-wordmark/, "wordmark missing");
  assert.match(html, /id="arsSkip"/, "skip button missing");
  assert.match(html, /assets\/opening\.js/, "opening conductor not loaded");
});

test("studio etiquette: once a session, skippable, always escapable", () => {
  assert.match(js, /arsvibe\.opening\.seen/, "must remember it already played this session");
  assert.match(js, /sessionStorage/, "the memory is per-session, not forever");
  assert.match(js, /Escape/, "Esc must skip the intro");
  assert.match(js, /addEventListener\("click", finish\)|overlay\.addEventListener\("click", finish\)/, "a click anywhere must skip");
  assert.match(js, /overflow = prevOverflow/, "scroll must be restored when the curtain falls");
});

test("reduced-motion and lite readers never meet the curtain", () => {
  assert.match(js, /prefers-reduced-motion/, "JS must skip the intro for reduced motion");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \.ars-opening \{ display: none; \} \}/, "CSS backstop for reduced motion");
  assert.match(css, /html\[data-perf="lite"\] \.ars-opening \{ display: none; \}/, "CSS backstop for the lite tier");
});

test("the show cannot trap the page: CSS failsafe and metallic mark", () => {
  assert.match(css, /@keyframes ars-failsafe \{ to \{ opacity: 0; visibility: hidden; pointer-events: none; \} \}/, "failsafe must clear the overlay without JS");
  assert.match(css, /animation: ars-failsafe/, "the overlay must carry the failsafe");
  assert.match(css, /background-clip: text/, "the wordmark is polished metal, not flat colour");
  assert.match(css, /@keyframes ars-rush/, "the camera rush through the panels is missing");
  assert.match(css, /@keyframes ars-shine/, "the shine sweep across the metal is missing");
});

test("the service worker ships wave twelve to returning readers", () => {
  assert.match(sw, /arsvibe-v88/, "cached-asset changes must bump the SW version");
  assert.match(sw, /"\/assets\/opening\.js"/, "opening module must be pre-cached in the shell");
});
