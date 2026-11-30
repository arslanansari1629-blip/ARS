/**
 * Wave nine — IGNITION: the home hero's burnout cockpit.
 * A WebAudio-synthesized BMW burnout (no audio asset), a tachometer +
 * telemetry strip, fluid smoke, gears and an orbit ring. The rules it
 * must never break: sound only after a real first touch or the
 * explicit IGNITION button (browsers ban loud autoplay, and so do
 * we), a persisted mute, lite/reduced-motion gating, and the SW bump
 * that ships the new module to returning readers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const js = await readFile(new URL("../public/assets/ignition.js", import.meta.url), "utf8");
const css = await readFile(new URL("../public/assets/home-landing.css", import.meta.url), "utf8");
const sw = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

test("the home hero carries the IGNITION cockpit markup", () => {
  assert.match(html, /id="fx9Smoke"/, "smoke canvas missing");
  assert.match(html, /id="fx9Needle"/, "tachometer needle missing");
  assert.match(html, /id="fx9Ignite"/, "IGNITION button missing");
  assert.match(html, /fx9-orbit/, "orbit ring missing");
  assert.match(html, /assets\/ignition\.js/, "ignition module not loaded");
});

test("the burnout is synthesized, loud and honest about autoplay", () => {
  assert.match(js, /AudioContext/, "engine must be WebAudio-synthesized");
  assert.match(js, /createDynamicsCompressor/, "loud needs a compressor, not clipping");
  assert.match(js, /bandpass/, "tyre screech is band-passed noise");
  assert.match(js, /"pointerdown", "keydown", "touchstart"/, "first-touch arming missing");
  assert.match(js, /arsvibe\.ignition\.muted/, "the mute choice must persist");
  assert.doesNotMatch(js, /\.mp3|\.wav|\.ogg/, "no audio asset — the synth is the sound");
});

test("one RPM timeline drives needle, telemetry and engine note", () => {
  assert.match(js, /rpmAt/, "shared RPM curve missing");
  assert.match(js, /fx9Vel|fx9Boost|fx9Alt/, "telemetry readouts missing");
});

test("the spectacle is gated for lite tier and reduced motion", () => {
  assert.match(css, /html\[data-perf="lite"\] \.fx9-smoke/, "lite tier must skip the smoke");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.fx9-orbit, \.fx9-gear, \.fx9-ignite-dot \{ animation: none; \} \.fx9-smoke \{ display: none; \}/, "reduced motion must hide the smoke");
  assert.match(js, /prefers-reduced-motion/, "JS must honour reduced motion");
});

test("the service worker ships wave nine to returning readers", () => {
  assert.match(sw, /arsvibe-v82/, "cached-asset changes must bump the SW version");
  assert.match(sw, /"\/assets\/ignition\.js"/, "ignition module must be pre-cached in the shell");
});
