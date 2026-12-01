/**
 * Wave fourteen — CURSOR APEX: the cursor as an instrument.
 * Pinned: the comet ribbon (canvas, additive, smear-fade), context
 * labels with judgement (PLAY/READ/SOLVE/OPEN/GO + data-cursor),
 * click bursts, idle satellites, the speed hue — and the standing
 * cursor law: everything hangs off the wave-three engine's class,
 * so lite/reduced-motion/touch readers keep the native cursor.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const js = await readFile(new URL("../public/assets/ui.js", import.meta.url), "utf8");
const css = await readFile(new URL("../public/assets/arsvibe.css", import.meta.url), "utf8");
const sw = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

test("the apex engine only rides a living wave-three cursor", () => {
  assert.match(js, /wave fourteen: CURSOR APEX/i, "wave fourteen block missing");
  assert.match(js, /classList\.contains\("ultra-cursor-on"\)/, "apex must require the base engine");
  assert.match(js, /fxTier\(\) !== "lite"/, "the lite tier keeps the native cursor");
});

test("context labels: the ring reads the room", () => {
  assert.match(js, /data-cursor/, "explicit data-cursor tags must win");
  for (const word of ["PLAY", "READ", "SOLVE", "OPEN", "GO"]) {
    assert.match(js, new RegExp(`"${word}"`), `label ${word} missing`);
  }
  assert.match(css, /\.ultra-cursor-ring\.is-apex span \{ opacity: 1/, "apex label must stamp visibly");
});

test("comet ribbon, click bursts, satellites and the speed hue", () => {
  assert.match(js, /apex-ribbon/, "ribbon canvas missing");
  assert.match(js, /"destination-out"/, "the ribbon smears out, never hard-clears");
  assert.match(js, /apex-pulse/, "click pulse missing");
  assert.match(js, /apex-sat-a/, "idle satellites missing");
  assert.match(js, /--ah/, "speed hue variable missing");
  assert.match(css, /@keyframes apex-orbit/, "satellite orbit missing");
  assert.match(css, /hsla\(var\(--ah, 24\)/, "ring/dot must burn in the speed hue");
});

test("the apex layer can always stand down", () => {
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.apex-ribbon/, "reduced motion hides the apex kit");
  const apex = css.slice(css.indexOf("WAVE FOURTEEN"));
  assert.doesNotMatch(apex, /\.platform-card::|\.player-wrap::/, "no pseudo-element moves on pinned elements");
});

test("the service worker ships wave fourteen to returning readers", () => {
  assert.match(sw, /arsvibe-v88/, "cached-asset changes must bump the SW version");
});
