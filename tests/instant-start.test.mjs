/**
 * Wave sixteen — INSTANT START: a lecture's first frame is one
 * manifest away. Pinned: the HLS engine warms at page boot (not
 * after the resolve), a just-resolved plan is cached for ten
 * session minutes so replays/refreshes start instantly, only
 * non-rotting plan URLs are cacheable, and the player module is
 * preloaded by the watch page. The zero-buffer engine config
 * itself (player.test.mjs) is untouched by all of this.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const lecture = await readFile(new URL("../public/assets/lecture.js", import.meta.url), "utf8");
const watch = await readFile(new URL("../public/watch.html", import.meta.url), "utf8");
const sw = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");

test("the engine warms at boot, in parallel with the resolve", () => {
  assert.match(lecture, /instant start: warm engine/, "engine warm-up block missing");
  assert.match(lecture, /\/assets\/vendor\/hls\.min\.js/, "the same-origin engine copy must warm");
  assert.match(lecture, /data-engine|dataset\.engine/, "the warm-up must not double-load");
  assert.ok(
    lecture.indexOf("warm engine") < lecture.indexOf("async function startStream"),
    "the engine must warm before the first resolve runs"
  );
});

test("a just-resolved plan makes replays and refreshes instant", () => {
  assert.match(lecture, /ars-plan:\$\{lectureId\}/, "the per-lecture plan cache key missing");
  assert.match(lecture, /10 \* 60 \* 1000/, "the cache lives ten minutes, no longer");
  assert.match(lecture, /startsWith\("\/api\/sign\?"\) \|\| plan\.via === "eduhubpi"/, "only non-rotting addresses may be cached");
  assert.match(lecture, /hit\.plan\.playable/, "only playable plans may be replayed from cache");
});

test("the watch page preloads the player module", () => {
  assert.match(watch, /rel="modulepreload" href="\/assets\/player\.js"/, "player.js must arrive with the page, not after it");
});

test("the service worker ships wave sixteen to returning readers", () => {
  assert.match(sw, /arsvibe-v98/, "cached-asset changes must bump the SW version");
});

test("chapter warm-up hands the finished plan to the watch page", async () => {
  const chapter = await readFile(new URL("../public/assets/chapter.js", import.meta.url), "utf8");
  assert.match(chapter, /document\.addEventListener\("pointerdown", warmFromAnchor/, "touch presses must start the resolver before navigation");
  assert.match(chapter, /sessionStorage\.setItem\(`ars-plan:\$\{id\}`/, "a warmed playable plan must be cached for the watch page");
  assert.match(chapter, /if \(url\.startsWith\("\/api\/sign\?"\)\) fetch\(url/, "our relay's first playlist must be warmed after a playable plan");
  assert.match(chapter, /plan\.via !== "eduhubpi"/, "only non-rotting plan addresses may enter the instant cache");
  assert.match(chapter, /&title=\$\{encodeURIComponent\(title\)\}/, "the warm-up must name the lecture to the resolver");
});

test("a hung stream request times out and becomes a retry, not a forever spinner", async () => {
  const app = await readFile(new URL("../public/assets/app.js", import.meta.url), "utf8");
  const lecture = await readFile(new URL("../public/assets/lecture.js", import.meta.url), "utf8");
  assert.match(app, /timeoutMs = 0/, "the shared API helper must support explicit request deadlines");
  assert.match(app, /new AbortController\(\)/, "deadlines must abort the underlying fetch");
  assert.match(app, /Request timed out after/, "a timeout must be an explainable retryable error");
  assert.match(lecture, /const streamApi = \(path\) => api\(path, \{ timeoutMs: 30000 \}\);/, "stream resolves must carry the 30s deadline");
  assert.match(lecture, /await streamApi\(\s*`\/api\/stream\?batch=/, "the main lecture resolve must use the deadline");
});
