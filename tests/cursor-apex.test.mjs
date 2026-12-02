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
  assert.match(sw, /arsvibe-v100/, "cached-asset changes must bump the SW version");
});

test("wave fifteen: text beam, charge-on-hold, embers, scroll cinch", () => {
  assert.match(js, /wave fifteen: CURSOR APEX II/i, "wave fifteen block missing");
  assert.match(js, /is-text/, "prose must fold the ring into an I-beam");
  assert.match(css, /\.ultra-cursor-ring\.is-text \{[^}]*width: 3px/s, "the I-beam is a slim bar, not a ring");
  assert.match(js, /apex-charge/, "the hold capacitor disc missing");
  assert.match(js, /--charge/, "charge level must be a CSS variable the ring can paint");
  assert.match(css, /\.apex-pulse\.mega/, "a full charge must release a mega pulse");
  assert.match(js, /apex-ember/, "fast hands must shed embers");
  assert.match(js, /is-scrolling/, "the ring must cinch while the page scrolls");
});

test("wave fifteen UI life: sheen, compacting nav, growing underlines", () => {
  assert.match(css, /\.card:hover::after \{ transform: translateX\(130%\); \}/, "card sheen must sweep on hover");
  assert.match(css, /\.nav\.scrolled \.nav-inner \{ height: 48px; \}/, "the nav must compact on scroll");
  assert.match(css, /\.nav-links a:hover, \.nav-links a\.active \{ background-size: 100% 1\.5px; \}/, "nav underlines must grow, not pop");
  const wave15 = css.slice(css.indexOf("WAVE FIFTEEN"));
  assert.doesNotMatch(wave15, /\.card::before\s*\{/, "the card corner tick is pinned — the sheen rides ::after only");
});
