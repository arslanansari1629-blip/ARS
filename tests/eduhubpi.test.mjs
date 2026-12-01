/**
 * The EduHubPi fallback lane: when our own signers refuse every token
 * we hold, `/api/stream` asks the public EduHubPi API to resolve the
 * lecture. These tests pin the lane's contract with a stubbed fetch —
 * a resolved playback URL, a "processing" job answer, and a refusal —
 * plus the id shape guard that keeps non-PW ids away from it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveViaEduHubPi } from "../lib/eduhubpi.mjs";

const VID = "69dce295b4ecb06768828339";
const VID2 = "69dce295b4ecb06768828340";
const VID3 = "69dce295b4ecb06768828341";
const BID = "698ad3519549b300a5e1cc6a";

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    return handler(url, init);
  };
  return calls;
}

test("a resolved lecture returns its CORS-open playback URL", async () => {
  stubFetch(async () =>
    new Response(
      JSON.stringify({
        ok: true,
        playback_url: "https://eduhubpi-video-api.onrender.com/api/videos/stream?u=abc",
        stream_url: "https://qbg.b-s1-qbg.de5.net/x.docx?Policy=p",
        expires_at: 1796052802,
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    )
  );
  const got = await resolveViaEduHubPi(VID, BID, { force: true });
  assert.equal(got.url, "https://eduhubpi-video-api.onrender.com/api/videos/stream?u=abc");
  assert.equal(got.expiresAt, 1796052802000);
  assert.equal(got.drm, false);
});

test("a processing job is reported as retryable, not as a failure", async () => {
  stubFetch(async () =>
    new Response(JSON.stringify({ status: "processing", progress: 40 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );
  const got = await resolveViaEduHubPi(VID2, BID, { force: true });
  assert.equal(got.processing, true);
  assert.equal(got.progress, 40);
});

test("a refusal returns null and is negative-cached briefly", async () => {
  const calls = stubFetch(async () =>
    new Response(JSON.stringify({ ok: false, error: "API Failed" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    })
  );
  assert.equal(await resolveViaEduHubPi(VID3, BID, { force: true }), null);
  const before = calls.length;
  assert.equal(await resolveViaEduHubPi(VID3, BID), null);
  assert.equal(calls.length, before, "second ask inside the negative window must not fetch");
});

test("title and poster ride along on the resolve ask", async () => {
  const calls = stubFetch(async () =>
    new Response(
      JSON.stringify({ ok: true, playback_url: "https://x/stream?u=a", expires_at: 1796052802 }),
      { status: 200, headers: { "content-type": "application/json" } }
    )
  );
  await resolveViaEduHubPi("69dce295b4ecb06768828342", BID, {
    force: true,
    title: "Real Numbers 04",
    poster: "https://static.pw.live/x.png",
  });
  assert.match(calls[0], /title=Real\+Numbers\+04/);
  assert.match(calls[0], /poster=https/);
});

test("non-PW ids never reach the lane", async () => {
  const calls = stubFetch(async () => new Response("{}", { status: 200 }));
  assert.equal(await resolveViaEduHubPi("not-an-id", BID), null);
  assert.equal(await resolveViaEduHubPi("", ""), null);
  assert.equal(calls.length, 0);
});

test("the stream route races the lane instead of queueing behind it", async () => {
  const { readFile } = await import("node:fs/promises");
  const route = await readFile(new URL("../api/stream.mjs", import.meta.url), "utf8");
  assert.match(route, /lanePromise = batch && id\s*\? eduhubpiPlan\(batch, id, title \|\| poster/, "the lane must start the moment batch+id are known, carrying any names the page sent");
  assert.match(route, /timeoutMs: 25000/, "one request must never wait on the sleeping lane beyond the cap");
  assert.match(route, /retryAfter: got\.pollMs/, "preparing answers must poll at the service cadence (seconds, not 20)");
});

test("the ultra proxy races the ladder against the lane, first playable wins", async () => {
  const { readFile } = await import("node:fs/promises");
  const route = await readFile(new URL("../api/stream.mjs", import.meta.url), "utf8");
  assert.match(route, /ULTRA PROXY/, "the combined race must be the documented design");
  assert.match(route, /ownPromise\.then\(\(pl\) => \(pl && pl\.playable/, "our own ladder runs as one racer");
  assert.match(route, /lanePromise\.then\(\(ln\) => \(ln && ln\.playable/, "the backup lane runs as the other racer");
  assert.match(route, /ultraProxy: "lane"/, "a lane win must say so in the answer");
  assert.match(route, /if \(!plan\) plan = await ownPromise;/, "when neither racer is playable, the real ladder verdict still rules (DRM, retry semantics)");
});

test("the lecture is named to the resolver, vidcloud play.php style", async () => {
  const { readFile } = await import("node:fs/promises");
  const route = await readFile(new URL("../api/stream.mjs", import.meta.url), "utf8");
  const lecture = await readFile(new URL("../public/assets/lecture.js", import.meta.url), "utf8");
  const chapter = await readFile(new URL("../public/assets/chapter.js", import.meta.url), "utf8");
  assert.match(route, /title, poster, subjectId, topicId \} = query\(req\)/, "the route must accept the lecture's name and poster");
  assert.match(route, /thumbnail: poster \|\| ""/, "the poster must reach the lane on the first parallel call");
  assert.match(lecture, /&title=\$\{encodeURIComponent\(titleParam\)\}/, "the player must name the lecture");
  assert.match(chapter, /&poster=\$\{encodeURIComponent\(item\.thumbnail\)\}/, "the chapter link must carry the poster");
});

test("a processing job surfaces the service's own poll cadence and progress", async () => {
  stubFetch(async () =>
    new Response(JSON.stringify({ status: "processing", progress: 55, poll_ms: 2000 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );
  const got = await resolveViaEduHubPi("69dce295b4ecb06768828343", BID, { force: true });
  assert.equal(got.processing, true);
  assert.equal(got.progress, 55);
  assert.equal(got.pollMs, 2000);
});

test("subject and topic ids ride along on the resolve ask", async () => {
  const calls = stubFetch(async () =>
    new Response(
      JSON.stringify({ ok: true, playback_url: "https://x/stream?u=a", expires_at: 1796052802 }),
      { status: 200, headers: { "content-type": "application/json" } }
    )
  );
  await resolveViaEduHubPi("69dce295b4ecb06768828344", BID, {
    force: true,
    subjectId: "6ad3156b1625df7cd2d40854",
    topicId: "6ae7edeccf50de78433520fd",
  });
  assert.match(calls[0], /subject_id=6ad3156b1625df7cd2d40854/);
  assert.match(calls[0], /topic_id=6ae7edeccf50de78433520fd/);
});

test("deterministic upstream breakage is reported as broken, not a refusal", async () => {
  stubFetch(async () =>
    new Response(JSON.stringify({ ok: false, upstream_broken: true, retryable: true, recheck_in: 1200 }), {
      status: 502,
      headers: { "content-type": "application/json" },
    })
  );
  const got = await resolveViaEduHubPi("69dce295b4ecb06768828345", BID, { force: true });
  assert.equal(got.broken, true);
  assert.equal(got.recheckIn, 1200);
});

test("the plan URL rides our own advance proxy, not their free-tier host", async () => {
  const { eduhubPlanUrl } = await import("../lib/eduhubpi.mjs");
  const url = eduhubPlanUrl({
    url: "https://eduhubpi-video-api.onrender.com/api/videos/stream?u=abc",
    streamUrl: "https://qbg.b-s1-qbg.de5.net/x.docx?Policy=p",
  });
  assert.match(url, /^\/api\/stream\?action=eduhub-media&u=/);
  assert.match(url, /de5\.net/);
  assert.equal(eduhubPlanUrl({ url: "https://their/stream", streamUrl: "" }), "https://their/stream");
});

test("the batch index warm kick fires once per batch per window", async () => {
  const { warmEduHubPiIndex } = await import("../lib/eduhubpi.mjs");
  const calls = stubFetch(async () => new Response("{}", { status: 202 }));
  assert.equal(await warmEduHubPiIndex(BID), true);
  assert.equal(await warmEduHubPiIndex(BID), false, "second kick inside the window must not fetch");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/api\/index\?batch_id=/);
  assert.equal(await warmEduHubPiIndex("not-a-batch"), false);
});

test("the advance proxy rewrites playlists through itself and allowlists hosts", async () => {
  const { rewriteEduHubPlaylist, isAllowedEduHubMediaUrl } = await import("../lib/eduhub-media.mjs");
  const out = rewriteEduHubPlaylist(
    '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.key"\nseg1.ts\nhttps://cdn.testwave.cc/a/seg2.ts',
    "https://qbg.b-s1-qbg.de5.net/x/master.m3u8?Policy=p"
  );
  assert.match(out, /URI="\/api\/stream\?action=eduhub-media&u=[^"]*key\.key/);
  assert.match(out, /\n\/api\/stream\?action=eduhub-media&u=/);
  assert.equal(isAllowedEduHubMediaUrl("https://qbg.b-s1-qbg.de5.net/x.docx"), true);
  assert.equal(isAllowedEduHubMediaUrl("https://evil.example.com/x"), false);
  assert.equal(isAllowedEduHubMediaUrl("https://pw.live.evil.com/x"), false);
});

test("the stream route mounts the advance proxy and names its plans", async () => {
  const { readFile } = await import("node:fs/promises");
  const route = await readFile(new URL("../api/stream.mjs", import.meta.url), "utf8");
  assert.match(route, /action === "eduhub-media"/, "the media proxy must be mounted on the stream function");
  assert.match(route, /proxy: "ars-eduhub"/, "lane plans must name the advance proxy");
  assert.match(route, /warmEduHubPiIndex\(batch\)/, "a resolve must kick the batch warm pass");
  assert.match(route, /got\.pollMs/, "preparing plans must poll at the service cadence");
});

test("a capped ask leaves a background long resolve holding the line", async () => {
  const calls = stubFetch(async () => {
    throw new Error("The operation timed out");
  });
  const got = await resolveViaEduHubPi("69dce295b4ecb06768828346", BID, { force: true });
  assert.equal(got.processing, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, 2, "exactly one background ask, and it must not loop");
});

test("subject/topic hints travel chapter -> watch -> stream -> lane", async () => {
  const { readFile } = await import("node:fs/promises");
  const route = await readFile(new URL("../api/stream.mjs", import.meta.url), "utf8");
  const lecture = await readFile(new URL("../public/assets/lecture.js", import.meta.url), "utf8");
  const chapter = await readFile(new URL("../public/assets/chapter.js", import.meta.url), "utf8");
  assert.match(route, /subjectId, topicId \} = query\(req\)/, "the route must accept the resolver hints");
  assert.match(route, /topicId: .{2}\[0-9a-f\]\{24\}/, "only real 24-hex topic ids reach the lane");
  assert.match(lecture, /&subjectId=\$\{encodeURIComponent\(subjectIdParam\)\}/, "the watch page must forward a subject id it was given");
  assert.match(lecture, /&topicId=\$\{encodeURIComponent\(topicIdParam\)\}/, "the watch page must forward a topic id it was given");
  assert.match(chapter, /&topicId=\$\{encodeURIComponent\(chapterId\)\}/, "the chapter page must hand its topic id to the watch page");
});
