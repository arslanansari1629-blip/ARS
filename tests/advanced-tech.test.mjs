/**
 * The site-wide advanced-technology pack:
 *  - service worker Navigation Preload (worker boots in parallel
 *    with the page fetch instead of in front of it),
 *  - the Adaptive Performance Engine (device-tiered spectacle),
 *  - an advanced PWA manifest (window-controls-overlay, launch
 *    handler, Allen app shortcut),
 *  - edge document hardening headers in the Cloudflare worker.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");

test("the service worker preloads navigations and stays versioned", async () => {
  const sw = await read("public/sw.js");
  assert.match(sw, /navigationPreload\.enable\(\)/, "navigation preload is never enabled");
  assert.match(sw, /event\.preloadResponse/, "the preload response is never used");
  assert.match(sw, /const VERSION = "arsvibe-v\d+"/, "the cache version stamp is missing");
});

test("the shell adapts the site's spectacle to the device", async () => {
  const shell = await read("public/assets/shell.mjs");
  assert.match(shell, /perfEngine/, "the Adaptive Performance Engine is missing");
  assert.match(shell, /dataset\.perf/, "the perf tier never lands on <html>");
  assert.match(shell, /deviceMemory/, "device memory is not part of the verdict");
  assert.match(shell, /getBattery/, "a draining battery cannot calm the site down");
  assert.match(shell, /requestIdleCallback/, "idle warm-up is missing");
  assert.match(shell, /speculationrules/, "instant navigation regressed");
  const css = await read("public/assets/arsvibe.css");
  assert.match(css, /data-perf="lite"/, "CSS ignores the lite tier");
  assert.match(css, /page-hidden/, "hidden tabs keep animating");
});

test("the Aurora Ultra skin skins the whole site and respects motion + perf tiers", async () => {
  const css = await read("public/assets/arsvibe.css");
  assert.match(css, /AURORA ULTRA/, "the ultra skin layer is missing");
  assert.match(css, /prefers-reduced-motion: reduce/, "reduced-motion users still get the spectacle");
  assert.match(css, /backdrop-filter: blur\(18px\)/, "glass chrome regressed");
  const landing = await read("public/assets/home-landing.css");
  assert.match(landing, /\.nh-title \{[\s\S]*background-clip: text/, "the hero headline lost its gradient");
  // Platform brand gradients are pinned elsewhere; the skin must not recolor them.
  assert.doesNotMatch(css + landing, /#4c1d95[^;]*--aurora/, "platform pigment leaked into the skin");
});

test("wave-two FX: view transitions, spotlight, ripple — all gated", async () => {
  const css = await read("public/assets/arsvibe.css");
  assert.match(css, /AURORA ULTRA FX/, "the FX layer is missing");
  assert.match(css, /@view-transition \{ navigation: auto; \}/, "cross-page transitions regressed");
  assert.match(css, /ultra-ripple/, "button ripples regressed");
  assert.match(css, /data-perf="lite"/, "FX ignores the lite tier");
  const ui = await read("public/assets/ui.js");
  assert.match(ui, /--mx/, "the spotlight never receives pointer coordinates");
  assert.match(ui, /fxTier\(\) !== "ultra"/, "tilt is not gated to the ultra tier");
  const landing = await read("public/assets/home-landing.css");
  assert.match(landing, /ultra-blob/, "hero blobs regressed");
  assert.match(landing, /--ultra-ang/, "the rotating platform ring regressed");
});

test("wave-three FX: living cursor, sparks, magnetism — all gated", async () => {
  const css = await read("public/assets/arsvibe.css");
  assert.match(css, /WAVE THREE/, "the wave-three layer is missing");
  assert.match(css, /ultra-cursor-ring/, "the trailing cursor ring regressed");
  assert.match(css, /ultra-cursor-glow/, "the pointer glow regressed");
  assert.match(css, /ultra-spark-fly/, "the spark trail regressed");
  assert.match(css, /html\.ultra-cursor-on input/, "text fields must keep their native cursor");
  assert.match(css, /data-perf="lite"\] \.ultra-cursor-dot/, "wave three ignores the lite tier");
  const ui = await read("public/assets/ui.js");
  assert.match(ui, /ultra-cursor-on/, "the cursor engine never arms");
  assert.match(ui, /fxTier\(\) === "ultra"/, "sparks/magnetism are not gated to the ultra tier");
  assert.match(ui, /is-view/, "the OPEN cursor state over cards regressed");
});

test("wave-four FX: choreography — cascades, count-ups, tilt, parallax", async () => {
  const css = await read("public/assets/arsvibe.css");
  assert.match(css, /WAVE FOUR/, "the wave-four layer is missing");
  assert.match(css, /fx4-card-in/, "the cascading card entrance regressed");
  assert.match(css, /fx4-live/, "the LIVE badge sonar regressed");
  assert.match(css, /fx4-sheet-in/, "the dialog entrance regressed");
  assert.match(css, /data-perf="lite"\] \.batch-card/, "wave four ignores the lite tier");
  const ui = await read("public/assets/ui.js");
  assert.match(ui, /toLocaleString\("en-IN"/, "count-ups lost their authored formatting");
  assert.match(ui, /--px/, "the hero parallax never moves its variables");
  const landing = await read("public/assets/home-landing.css");
  assert.match(landing, /WAVE FOUR/, "the landing wave-four layer is missing");
});

test("wave-five FX: particle field, click bursts, decode headlines, marquee", async () => {
  const css = await read("public/assets/arsvibe.css");
  assert.match(css, /WAVE FIVE/, "the wave-five layer is missing");
  assert.match(css, /ultra-particles/, "the ambient particle canvas regressed");
  assert.match(css, /fx5-burst/, "the click starbursts regressed");
  assert.match(css, /fx5-marquee/, "the kinetic marquee regressed");
  assert.match(css, /fx5-hue/, "the aurora hue drift regressed");
  assert.match(css, /data-perf="balanced"\] \.ultra-particles/, "particles must be ultra-tier only");
  const ui = await read("public/assets/ui.js");
  assert.match(ui, /ultra-particles/, "the particle engine never runs");
  assert.match(ui, /fx5-scrambling/, "the headline decode regressed");
  assert.match(ui, /el\.children\.length/, "decode must never touch structured headlines");
  assert.match(ui, /ultra-marquee/, "the marquee is never built");
});

test("wave-six FX: Cursor Ultra Pro — comet stretch, spring trail, morphing ring", async () => {
  const css = await read("public/assets/arsvibe.css");
  assert.match(css, /WAVE SIX/, "the wave-six layer is missing");
  assert.match(css, /ultra-cursor-trail/, "the spring trail regressed");
  assert.match(css, /is-morph/, "the morphing cursor ring regressed");
  assert.match(css, /--sp/, "the scroll-progress ring regressed");
  assert.match(css, /data-perf="balanced"\] \.ultra-cursor-trail/, "the trail must be ultra-tier only");
  const ui = await read("public/assets/ui.js");
  assert.match(ui, /Cursor Ultra Pro/, "the wave-six cursor engine never runs");
  assert.match(ui, /scaleX/, "the comet stretch regressed");
  assert.match(ui, /is-play/, "the PLAY cursor state over the player regressed");
  assert.match(ui, /is-hidden/, "the cursor must hide inside text fields");
});

test("wave-seven FX: scroll-native reveals, sidebar dock, thumb parallax", async () => {
  const css = await read("public/assets/arsvibe.css");
  assert.match(css, /WAVE SEVEN/, "the wave-seven layer is missing");
  assert.match(css, /animation-timeline: view\(\)/, "native scroll-driven reveals regressed");
  assert.match(css, /fx7-topbar/, "the scroll-deepening topbar regressed");
  assert.match(css, /--imgx/, "the thumbnail parallax has no CSS consumer");
  assert.match(css, /data-perf="lite"\] \.cta-banner/, "wave seven ignores the lite tier");
  const ui = await read("public/assets/ui.js");
  assert.match(ui, /side-nav/, "the sidebar dock never runs");
  assert.match(ui, /--imgy/, "the thumbnail parallax never moves");
});

test("wave-eight FX: film grain, meteors, kinetic word-rise type", async () => {
  const css = await read("public/assets/arsvibe.css");
  assert.match(css, /WAVE EIGHT/, "the wave-eight layer is missing");
  assert.match(css, /fx8-grain/, "the film grain regressed");
  assert.match(css, /fx8-meteor/, "the meteors regressed");
  assert.match(css, /fx8-word-in/, "the kinetic word-rise regressed");
  assert.match(css, /--fx8-ang/, "the rotating cursor beam regressed");
  const ui = await read("public/assets/ui.js");
  assert.match(ui, /ultra-meteor/, "the meteor scheduler never runs");
  assert.match(ui, /fx8-in/, "headlines never get their rise trigger");
  assert.match(ui, /ultra-chip/, "the hero chips are never built");
  const landing = await read("public/assets/home-landing.css");
  assert.match(landing, /WAVE EIGHT/, "the landing wave-eight layer is missing");
});

test("the manifest is an advanced PWA manifest", async () => {
  const manifest = JSON.parse(await read("public/manifest.webmanifest"));
  assert.ok(
    manifest.display_override.includes("window-controls-overlay"),
    "window-controls-overlay missing from display_override"
  );
  assert.equal(manifest.launch_handler.client_mode, "focus-existing");
  const urls = (manifest.shortcuts || []).map((s) => s.url);
  assert.ok(urls.includes("/allen.html"), "the Allen app shortcut is missing");
  assert.ok(urls.includes("/batches.html"), "the batches shortcut is missing");
});

test("the edge hardens documents without touching media or API", async () => {
  const worker = await read("cloudflare/worker.js");
  assert.match(worker, /X-Content-Type-Options/, "document hardening missing at the edge");
  assert.match(worker, /sec-fetch-dest/, "hardening is not scoped to documents");
});
