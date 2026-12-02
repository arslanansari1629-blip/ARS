/**
 * Wave thirteen — APPLE PREMIUM BLACK: the dark theme becomes the
 * house look. Pinned here: true-black Cupertino tokens, black as the
 * default theme (a saved reader choice still wins), the glowing
 * premium layer scoped to the dark theme only, browser chrome
 * painted black on every page, and the light theme left intact for
 * readers who toggle back.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const css = await readFile(new URL("../public/assets/arsvibe.css", import.meta.url), "utf8");
const shell = await readFile(new URL("../public/assets/shell.mjs", import.meta.url), "utf8");
const home = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const watch = await readFile(new URL("../public/watch.html", import.meta.url), "utf8");
const sw = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

test("the dark theme is true Apple black, token by token", () => {
  assert.match(css, /html\[data-theme="dark"\] \{\s*\/\* Apple Premium Black/, "the Cupertino palette must lead the dark tokens");
  assert.match(css, /--paper: #000000;/, "the stage is true black");
  assert.match(css, /--ink: #f5f5f7;/, "ink is Apple's #f5f5f7");
  assert.match(css, /--hair: rgba\(255, 255, 255, 0\.08\);/, "hairlines are white at 8%");
});

test("black is the only UI: stamped in HTML, migrated in the shell", () => {
  assert.match(shell, /document\.documentElement\.dataset\.theme = "dark";/, "the shell must force premium black");
  assert.match(shell, /setPref\("theme", "dark"\)/, "a saved light choice must migrate to black");
  assert.match(home, /<html lang="en" data-theme="dark">/, "the page itself must stamp the black theme before paint");
  assert.match(watch, /<html lang="en" data-theme="dark">/, "every page stamps the black theme");
  assert.match(shell, /The old light UI is retired/, "no theme toggle may resurrect the old look");
  assert.doesNotMatch(shell, /Dark \/ light theme/, "the shortcut sheet must not promise the retired light UI");
});

test("the glowing premium layer is dark-scoped and shadow-only", () => {
  assert.match(css, /WAVE THIRTEEN — APPLE PREMIUM BLACK/, "wave thirteen layer missing");
  assert.match(css, /html\[data-theme="dark"\] \.btn-primary \{[^}]*0 0 22px/s, "the primary action pools light on black");
  assert.match(css, /html\[data-theme="dark"\] \.nav, html\[data-theme="dark"\] \.topbar \{[^}]*blur\(22px\)/s, "chrome is frosted black glass");
  const wave13 = css.slice(css.indexOf("WAVE THIRTEEN"));
  assert.doesNotMatch(wave13, /\.platform-card::|\.player-wrap::|\.badge-live::/, "no pseudo-element moves on pinned elements — brand strips keep their paint");
  assert.doesNotMatch(wave13, /html\[data-theme="light"\]/, "the light theme is not collateral damage");
});

test("browser chrome is painted black on every page", () => {
  assert.match(home, /theme-color" content="#000000"/, "home theme-color must be black");
  assert.match(watch, /theme-color" content="#000000"/, "watch theme-color must be black");
});

test("the service worker ships wave thirteen to returning readers", () => {
  assert.match(sw, /arsvibe-v100/, "cached-asset changes must bump the SW version");
});
