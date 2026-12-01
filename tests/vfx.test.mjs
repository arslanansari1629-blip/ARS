/**
 * Wave ten — REAL VFX: the home hero's film-grade effects stack.
 * What "real" means here, pinned: pre-rendered glow sprites, additive
 * blending, motion trails (fade, never hard-clear), real particle
 * physics (gravity/drag/bounce), a shockwave, and the post stack —
 * grain, vignette, lens flare, letterbox bars. Plus the two rules
 * every wave obeys: gated for lite/reduced-motion, and the ignition
 * hook must be optional (the burnout works without this module).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const vfx = await readFile(new URL("../public/assets/vfx.js", import.meta.url), "utf8");
const ign = await readFile(new URL("../public/assets/ignition.js", import.meta.url), "utf8");
const css = await readFile(new URL("../public/assets/home-landing.css", import.meta.url), "utf8");
const sw = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

test("the hero carries the full VFX stack markup", () => {
  assert.match(html, /id="vfxCanvas"/, "VFX canvas missing");
  assert.match(html, /id="vfxFlare"/, "lens flare missing");
  assert.match(html, /vfx-grain/, "film grain missing");
  assert.match(html, /vfx-vignette/, "vignette missing");
  assert.match(html, /vfx-bar-top/, "letterbox bars missing");
  assert.match(html, /assets\/vfx\.js/, "vfx module not loaded");
});

test("the engine renders like a real VFX pipeline", () => {
  assert.match(vfx, /createRadialGradient/, "glow sprites must be pre-rendered");
  assert.match(vfx, /"lighter"/, "sparks/flames must blend additively");
  assert.match(vfx, /"destination-out"/, "motion trails fade the frame, never hard-clear");
  assert.match(vfx, /GRAV|gravity/i, "particles need real gravity");
  assert.match(vfx, /restitution|bounce/i, "sparks must bounce off the floor");
  assert.match(vfx, /devicePixelRatio/, "canvas must be DPR-aware");
  assert.match(vfx, /window\.ArsVFX = \{ burst \}/, "the burst hook is the public contract");
});

test("ignition fires the VFX burst, and survives without it", () => {
  assert.match(ign, /window\.ArsVFX[\s\S]{0,60}burst\(1\)/, "burnout must trigger the burst");
  assert.match(ign, /VFX is optional/, "the hook must be guarded — sound never depends on VFX");
});

test("the post stack is CSS, gated for lite and reduced motion", () => {
  assert.match(css, /\.vfx-grain \{[^}]*feTurbulence/s, "grain is an SVG-noise overlay");
  assert.match(css, /\.nh-hero\.fx-burning \.vfx-bar \{ transform: scaleY\(1\)/, "letterbox closes in during the burnout");
  assert.match(css, /html\[data-perf="lite"\] \.vfx-canvas/, "lite tier must skip the VFX canvas");
  assert.match(css, /prefers-reduced-motion: reduce\) \{\s*\.vfx-grain \{ animation: none; \} \.vfx-canvas, \.vfx-flare \{ display: none; \}/, "reduced motion must stand the stack down");
});

test("the service worker ships wave ten to returning readers", () => {
  assert.match(sw, /arsvibe-v97/, "cached-asset changes must bump the SW version");
  assert.match(sw, /"\/assets\/vfx\.js"/, "vfx module must be pre-cached in the shell");
});

test("wave eleven: real textured smoke, debris and the apex post stack", () => {
  assert.match(ign, /makePuff/, "smoke puffs must be baked fractal textures, not soap gradients");
  assert.match(ign, /wheel = Math\.random\(\) < 0\.5 \? 0\.3 : 0\.7/, "burnout smoke must erupt from both tyres");
  assert.match(ign, /p\.rot \+= p\.vr/, "smoke puffs must rotate as they billow");
  assert.match(ign, /sort\(\(a, b\) => a\.r - b\.r\)/, "smoke renders back-to-front so it occludes like the real thing");
  assert.match(vfx, /debris/, "rubber debris must fly on the burnout");
  assert.match(vfx, /Rubber debris/, "debris is the occluding pass, not additive light");
  assert.match(html, /vfx-groundglow/, "the fire's ground reflection is missing");
  assert.match(html, /vfx-flash/, "launch flash is missing");
  assert.match(css, /\.nh-hero\.fx-burning \.nh-title \{ animation: vfx-rgb/, "title needs chromatic aberration while the tyres burn");
  assert.match(css, /@keyframes vfx-flash/, "flash keyframes missing");
});
