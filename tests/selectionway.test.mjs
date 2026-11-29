import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import { swNormBatch, swSlimClass, SW_SAMPLE_BATCH } from "../lib/selectionway.mjs";

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");

test("Selection Way batch + class normalisers keep the honest fields", () => {
  const b = swNormBatch({
    id: "abc", title: "Selection Batch  Vod 5.0", banner: "https://x/wide.jpg", bannerSquare: "https://x/sq.jpg",
    price: 4999, discountPrice: 999, mainCategory: "SSC", facultyName: "Gagan Pratap Sir",
    isRecorded: true, _count: { classes: 500, topics: 9 }, highlights: '["Recorded classes"]',
  });
  assert.equal(b.banner, "https://x/sq.jpg");
  assert.equal(b.bannerWide, "https://x/wide.jpg");
  assert.equal(b.classesCount, 500);
  assert.deepEqual(b.highlights, ["Recorded classes"]);
  const c = swSlimClass({
    id: "k1", title: "Class - 01", teacherName: "HARISH SIR", duration: 5660,
    classLink: "https://cdn/master.m3u8", pdfs: [{ url: "https://x/a.pdf" }], recordings: [],
  });
  assert.equal(c.hasVideo, true);
  assert.equal(c.pdfCount, 1);
  assert.equal("classLink" in c, false, "slim classes must not leak stream URLs; play resolves them");
});

test("Selection Way is LIVE: page exists and the landing links it as a live platform", async () => {
  const page = await read("public/selectionway.html");
  assert.doesNotMatch(page, /TEST MODE|noindex/, "the live page must not wear test marks");
  assert.match(page, /id="swView"/, "live page renders the native catalogue");
  assert.match(page, /id="swVideo"/, "live page has its own player");
  assert.match(page, /selectionway\.js/, "live page loads the native client");
  assert.match(page, /vendor\/hls\.min\.js/, "player must use the site-owned HLS engine, not a CDN");
  assert.match(page, /\/assets\/platforms\/selectionway\.png/, "live page wears the Selection Way logo");
  assert.doesNotMatch(page, /Study Hulk/i, "the page must not carry the Study Hulk name");
  assert.match(page, /sw-feats/, "upgraded hero feature chips missing");
  const home2 = await read("public/index.html");
  assert.doesNotMatch(home2, /Study Hulk/i, "the landing must not carry the Study Hulk name either");

  const home = await read("public/index.html");
  assert.match(home, /href="\/selectionway"[^>]*data-platform="selectionway"|data-platform="selectionway"/, "landing must carry the Selection Way card");
  assert.match(home, /data-status="live" data-platform="selectionway"/, "Selection Way card must be LIVE");
  assert.doesNotMatch(home, /id="comingSoon"|data-soon=/, "the Coming Soon section must be gone once live");

  const js = await read("public/assets/selectionway.js");
  assert.match(js, /b\.banner \|\| b\.facultyImage/, "batch cards must fall back to the faculty image, never a blank tile");
  assert.match(js, /sw-badge-live/, "cards must wear their LIVE badge overlay");
  assert.match(js, /\/api\/selectionway\?view=batches/, "client must read the batches view");
  assert.match(js, /\/api\/selectionway\?view=play/, "client must resolve playback through the play view");
  assert.match(js, /view=proxy/, "playback must ride the CORS stream proxy, not the raw CDN");
  assert.match(js, /data-topic/, "topics must lazy-render instead of building every lecture row");

  const lib = await read("lib/selectionway.mjs");
  assert.match(lib, /api\/batches\/\$\{encodeURIComponent\(batchId\)\}\/classes/, "classes must come from the mapped upstream");
  assert.match(lib, /view=proxy|swProxy/, "stream proxy must exist");
  assert.match(lib, /endsWith\("\.hranker\.com"\)/, "proxy must stay confined to the platform CDNs");
  assert.ok(SW_SAMPLE_BATCH.length >= 20, "the operator's sample batch id is pinned");
  await access(new URL("../public/assets/platforms/selectionway.png", import.meta.url));
});

test("the player is immortal: auto source ladder, resume and prev/next", async () => {
  const js = await read("public/assets/selectionway.js");
  // Fatal HLS errors climb down to the MP4 rungs on their own instead
  // of writing a line and dying (the "lectures nahi chal rahe" bug).
  assert.match(js, /switchSource\(sourceIndex \+ 1/, "fatal errors must fall to the next source automatically");
  assert.match(js, /recoverMediaError/, "media errors must be recovered before failing over");
  assert.match(js, /hlsNetRetries < 2/, "network errors get bounded reloads before failover");
  assert.match(js, /MANIFEST_PARSED/, "playback starts when the manifest is ready, not before it exists");
  assert.match(js, /swpos:/, "position must persist so a lecture resumes where it was left");
  assert.match(js, /adjacentClass/, "prev/next lecture navigation must exist");
  assert.match(js, /startStallWatch/, "a silently stuck stream must be detected and moved on");
  const page = await read("public/selectionway.html");
  assert.match(page, /id="swPlayerStatus"/, "player must say what it is doing");
  assert.match(page, /id="swNextBtn"/, "player must offer the next lecture");
  const lib = await read("lib/selectionway.mjs");
  assert.match(lib, /tries < 2/, "segment proxy must retry a transient CDN failure");
});

test("Unacademy waits in Coming Soon on the landing", async () => {
  const home = await read("public/index.html");
  assert.match(home, /data-status="soon" data-platform="unacademy"/, "Unacademy must be a Coming Soon card");
  assert.match(home, /platform-soon-badge/, "the card must wear the Coming Soon badge");
  assert.match(home, /\/assets\/platforms\/unacademy\.svg/, "Unacademy logo must be a local asset");
  await access(new URL("../public/assets/platforms/unacademy.svg", import.meta.url));
  assert.match(home, /data-pfilter="soon"/, "the Coming Soon filter chip must exist");
});
