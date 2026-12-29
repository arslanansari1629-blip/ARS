/**
 * The Next Toppers platform: a folder-tree app on the Nexthope
 * backend (discovered live via view=raw): POST all-courses /
 * course-details / all-content under /nexttopper/api, leaves typed
 * by file_type (3 folder, 5 test, 1 PDF, video otherwise).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  nextTopperApi,
  normalizeNtCourse,
  normalizeNtItem,
  ntProxyAllowed,
  ntGetUrl,
  NT_RELAYS,
  resetNtCache,
  ntExportCourse,
  rewriteNtPlaylist,
  rewriteNtDash,
  rewriteNtDashForPlayer,
  splitNtCourseId,
} from "../lib/nexttopper.mjs";
import { resetStore } from "../lib/store.mjs";

function fakeRes() {
  const headers = {};
  const chunks = [];
  let finished;
  const done = new Promise((resolve) => (finished = resolve));
  return {
    statusCode: 200,
    headers,
    text: () => Buffer.concat(chunks).toString("utf8"),
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = String(v);
    },
    getHeader(k) {
      return headers[String(k).toLowerCase()];
    },
    write(c) {
      if (c) chunks.push(Buffer.from(c));
      return true;
    },
    end(c) {
      if (c) chunks.push(Buffer.from(c));
      finished();
    },
    done,
  };
}

async function call(params) {
  const res = fakeRes();
  await nextTopperApi({ method: "GET", url: "/api/nexttopper", headers: {} }, res, params);
  await res.done;
  return { status: res.statusCode, body: JSON.parse(res.text()) };
}

test("course ids split the -p<parent> form like their content page", () => {
  assert.deepEqual(splitNtCourseId("176"), { id: "176", parent: "1" });
  assert.deepEqual(splitNtCourseId("176-p42"), { id: "176", parent: "42" });
});

test("a course row normalises with a class read off its title", () => {
  const c = normalizeNtCourse({ id: 176, title: "10TH ABHAY BATCH 2027", thumbnail: "https://d.cloudfront.net/x.png" });
  assert.equal(c.id, "176");
  assert.equal(c.class, "Class 10");
  assert.equal(normalizeNtCourse({ id: 9, title: "CUET (Science)" }).class, "CUET");
  // Session years are not classes: "2026-27" must not become Class 6.
  assert.equal(normalizeNtCourse({ id: 122, title: "CUET (SCIENCE) 2026-27" }).class, "CUET");
  assert.equal(normalizeNtCourse({ id: 183, title: "NIRMAAN Summer Camp 2026" }).class, "All classes");
  assert.equal(normalizeNtCourse({ id: 176, title: "AARAMBH 2.0 10th BATCH 26-27" }).class, "Class 10");
  assert.equal(normalizeNtCourse({ title: "no id" }), null);
});

test("content leaves are typed the way their own parser types them", () => {
  const folder = normalizeNtItem({ id: 1, title: "Physics", file_type: 3, data: { content_counts: { video: { paid: 4, free: 1 } } } });
  assert.equal(folder.kind, "folder");
  assert.equal(folder.counts.videos, 5);
  assert.equal(normalizeNtItem({ id: 2, title: "Notes", file_type: 1 }).kind, "pdf");
  assert.equal(normalizeNtItem({ entity_id: 3, test_name: "Mock 1" }).kind, "test");
  const vid = normalizeNtItem({ id: 4, title: "Lec 1", data: { file_url: "https://d.cloudfront.net/a.m3u8", duration: "42:10" } });
  assert.equal(vid.kind, "video");
  assert.equal(vid.fileUrl, "https://d.cloudfront.net/a.m3u8");
  assert.equal(normalizeNtItem({ name: "no id anywhere" }), null);
});

test("content rows preserve upstream lock and purchase flags", () => {
  const locked = normalizeNtItem({ id: "35222", title: "Real Numbers", locked: 1, purchased: 0 });
  assert.equal(locked.locked, 1);
  assert.equal(locked.purchased, 0);
  const purchased = normalizeNtItem({ id: "35223", title: "Polynomials", is_locked: "true", is_purchased: "true" });
  assert.equal(purchased.locked, 1);
  assert.equal(purchased.purchased, 1);
  const unlocked = normalizeNtItem({ id: "35224", title: "Free lecture", locked: "0", purchased: "0" });
  assert.equal(unlocked.locked, 0);
  assert.equal(unlocked.purchased, 0);
  const explicitWins = normalizeNtItem({ id: "35225", title: "Explicit lock", locked: 0, is_locked: 1, purchased: 0, is_purchased: 0 });
  assert.equal(explicitWins.locked, 1);
  assert.equal(explicitWins.purchased, 0);
  const drm = normalizeNtItem({ id: "35226", title: "DRM lecture", data: { file_url: "https://cdn.cloudfront.net/private.m3u8", drm: 0, is_drm: 1 } });
  assert.equal(drm.drm, 1, "a false alias must not erase an explicit DRM marker");
});

test("batches view asks direct POST first — the same fields, now also carried as GET params for the relays", async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      url,
      text: async () =>
        JSON.stringify({
          data: [
            { layout_type: "banner_layout", list: [] },
            { layout_type: "course_list_layout", list: [{ id: 176, title: "10TH ABHAY BATCH 2027", thumbnail: "https://d.cloudfront.net/t.png" }] },
          ],
        }),
    };
  };
  try {
    resetNtCache();
    const out = await call({ view: "batches" });
    assert.equal(out.status, 200);
    assert.equal(out.body.success, true);
    assert.ok(out.body.items.some((c) => c.id === "176" || c.title.includes("ABHAY")), "the API course is missing");
    assert.equal(out.body.items.find((c) => c.title.includes("ABHAY"))?.class, "Class 10");
    const apiCall = calls.find((c) => c.url.includes("/nexttopper/api/all-courses"));
    assert.ok(apiCall, "the all-courses hop never happened");
    assert.equal(apiCall.method, "POST", "the direct POST stays the first hop");
    assert.match(apiCall.url, /\/nexttopper\/api\/all-courses$/);
    assert.equal(apiCall.body.limit, "100");
    // The GET form (what the relays ride) must carry the same fields as query params.
    const got = ntGetUrl("https://apps.nexthope.sbs", "all-courses", { view_type: "1", limit: "100" });
    assert.match(got, /\/nexttopper\/api\/all-courses\?view_type=1&limit=100$/);
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("batches view merges batches_latest.json — where course 176 lives — ahead of the API subset", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const jsonRes = (obj) => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      url: u,
      text: async () => JSON.stringify(obj),
    });
    if (u.includes("batches_latest.json"))
      return jsonRes({ new: [{ id: 176, title: "AARAMBH 2.0 10th BATCH 26-27", thumbnail: "https://d.cloudfront.net/a.png" }], old: [] });
    if (u.includes("batches.json")) return jsonRes({ new: [{ id: 62, title: "AARAMBH 2.0 10TH BATCH 2025-26" }] });
    // the all-courses POST: a subset that does NOT know 176
    return jsonRes({ data: [{ layout_type: "course_list_layout", list: [{ id: 264, title: "10TH ABHAY BATCH 2027" }] }] });
  };
  try {
    resetNtCache();
    const out = await call({ view: "batches" });
    assert.equal(out.body.success, true);
    const ids = out.body.items.map((c) => c.id);
    assert.deepEqual(ids.slice(0, 3), ["176", "264", "62"]);
    assert.equal(out.body.items[0].class, "Class 10");
    assert.equal(out.body.items[2].archive, true);
    // The id sweep's unlisted courses ride along (Drona JEE, id 161).
    assert.ok(ids.includes("161"), "sweep-discovered courses are missing");
    assert.equal(normalizeNtCourse({ id: 89, title: "Commerce11th - NIRBHAY" }).class, "Class 11");
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("batches survive a dead upstream: the built-in rail keeps the catalogue whole", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("DNS points to prohibited IP"); };
  try {
    resetNtCache();
    const out = await call({ view: "batches" });
    assert.equal(out.body.success, true);
    assert.ok(out.body.total >= 90, `catalogue collapsed to ${out.body.total}`);
    const aarambh = out.body.items.find((c) => c.id === "176");
    assert.ok(aarambh, "course 176 missing while upstream is down");
    assert.match(aarambh.thumbnail, /cloudfront\.net/, "rail thumbnails must ride along");
    assert.ok(out.body.items.some((c) => c.id === "161"), "sweep courses must still merge");
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("content view reports a truly empty folder as empty, not an error to retry", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify({ data: [] }),
  });
  try {
    resetNtCache();
    const out = await call({ view: "content", course: "176", folder: "0" });
    assert.equal(out.body.success, false);
    assert.equal(out.body.empty, true);
    assert.equal(out.status, 200, "an empty folder is a valid answer, not a 502 gateway failure");
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("content view maps an upstream 404 (announced, unfilled batch) to empty", async () => {
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return {
      ok: false,
      status: 404,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ error: { code: "404", message: "The deployment could not be found" } }),
    };
  };
  try {
    resetNtCache();
    const out = await call({ view: "content", course: "264", folder: "0" });
    assert.equal(out.body.success, false);
    assert.equal(out.body.empty, true, "a 404 from all-content is an unfilled batch, not an outage");
    assert.equal(urls.length, 1, "a definitive direct 404 is one hop — no legacy bases, no relay tour");
    assert.match(urls[0], /apps\.nexthope\.sbs\/nexttopper\/api\/all-content$/);
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("play view sorts hls / mp4 / youtube / vdc honestly", async () => {
  const hls = await call({ view: "play", file: "https://d123.cloudfront.net/x/index.m3u8" });
  assert.equal(hls.body.kind, "hls");
  assert.match(hls.body.proxyUrl, /view=playlist/);
  const yt = await call({ view: "play", file: "https://www.youtube.com/watch?v=abcdefghijk" });
  assert.equal(yt.body.kind, "youtube");
  // A vdc leaf resolves through GET /api/vc?<id> to a plain HLS file.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /apps\.nexthope\.sbs\/nexttopper\/api\/vc\?4812015_0_1$/, "the vdc resolver asks the direct host first");
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ success: true, data: { data: { link: { file_url: "https://dbil.cloudfront.net/v/4812015/x.m3u8", token: "" } } } }),
    };
  };
  try {
    const vdc = await call({ view: "play", file: "", vdc: "4812015_0_1" });
    assert.equal(vdc.body.success, true);
    assert.equal(vdc.body.kind, "hls");
    assert.equal(vdc.body.via, "vc");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the exact lecture keeps explicit HLS ahead of a resolver MP4 and download", async () => {
  const download = "https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4944172/1796476827_7870191364638426/179647652946641664920_240";
  const hls = "https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4944172/179647652946641664920/179647652946641664920_1664920.m3u8";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /apps\.nexthope\.sbs\/nexttopper\/api\/vc\?4944172_0_4146206549262601$/);
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ data: { data: { link: { file_url: download, token: "" } } } }),
    };
  };
  try {
    const out = await call({
      view: "play", course: "264", content: "35222", vdc: "4944172_0_4146206549262601",
      file: hls, download, locked: "0", purchased: "0",
    });
    assert.equal(out.body.success, true);
    assert.equal(out.body.kind, "hls");
    assert.equal(out.body.url, hls);
    assert.match(out.body.proxyUrl, /view=playlist/);
    assert.notEqual(out.body.url, download);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an explicit DRM flag cannot be raced past by fallback URLs", async () => {
  const hls = "https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4944172/179647652946641664920/179647652946641664920_1664920.m3u8";
  const download = "https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4944172/1796476827_7870191364638426/179647652946641664920_240";
  const realFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw new Error("an explicit DRM refusal must not fetch a fallback");
  };
  try {
    for (const params of [
      { view: "play", file: hls, download, locked: "0", purchased: "0", drm: "1" },
      { view: "play", source: "streamfiles", course: "264", content: "35222", vdc: "4944172_0_4146206549262601", file: hls, download, locked: "0", purchased: "0", drm: "1" },
    ]) {
      const out = await call(params);
      assert.equal(out.body.success, false);
      assert.equal(out.body.drm, true);
      assert.notEqual(out.body.url, hls);
    }
    assert.equal(called, false, "the DRM refusal must be decided before upstream fallback requests");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a DRM refusal survives the exact lecture fallback race", async () => {
  const hls = "https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4944172/179647652946641664920/179647652946641664920_1664920.m3u8";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    const drm = target.includes("nt.streamfiles.eu.org") && target.includes("get-video-drm");
    return {
      ok: drm,
      status: drm ? 200 : 403,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify(drm
        ? { data: { link: { file_url: "https://cdn.cloudfront.net/private.mpd", token: "license-token" } } }
        : { error: "challenged" }),
    };
  };
  try {
    const out = await call({
      view: "play", course: "264", content: "35222", vdc: "4944172_0_4146206549262601",
      file: hls, locked: "0", purchased: "0",
    });
    assert.equal(out.body.success, false);
    assert.equal(out.body.drm, true);
    assert.notEqual(out.body.url, hls);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an explicit HLS fallback cannot race past a delayed DRM refusal", async () => {
  const hls = "https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4944172/179647652946641664920/179647652946641664920_1664920.m3u8";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("api.allorigins.win/raw")) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        ok: true, status: 200, headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ data: { data: { link: { file_url: "https://cdn.cloudfront.net/private.mpd", token: "license-token" } } } }),
      };
    }
    return {
      ok: false, status: 503, headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ error: "resolver unavailable" }),
    };
  };
  try {
    const out = await call({
      view: "play", course: "264", content: "35222", vdc: "4944172_0_4146206549262601",
      file: hls, locked: "0", purchased: "0",
    });
    assert.equal(out.body.success, false);
    assert.equal(out.body.drm, true);
    assert.notEqual(out.body.url, hls);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("playlist rewrite recurses playlists and relays binaries", () => {
  const out = rewriteNtPlaylist(
    '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\nseg1.ts\nvariant.m3u8\n',
    "https://d123.cloudfront.net/x/index.m3u8"
  );
  assert.match(out, /URI="\/api\/media\?url=[^"]*key\.bin/);
  assert.match(out, /\/api\/nexttopper\?view=playlist&u=[^\n]*variant\.m3u8/);
  assert.equal(ntProxyAllowed("https://d123.cloudfront.net/x.m3u8"), true);
  assert.equal(ntProxyAllowed("https://evil.example/x.m3u8"), false);
  assert.equal(ntProxyAllowed("http://d123.cloudfront.net/x.m3u8"), false);
  assert.equal(ntProxyAllowed("https://bucket.s3.us-east-1.amazonaws.com/x.mpd"), true);
  assert.equal(ntProxyAllowed("https://amazonaws.com/x.mpd"), false);
  assert.equal(ntProxyAllowed("https://s3.amazonaws.com.evil.test/x.mpd"), false);
});

test("playlist rewrite routes split audio renditions through the playlist proxy", () => {
  const out = rewriteNtPlaylist(
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Hindi",URI="audio/hi.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="aud"\nvideo.m3u8\n',
    "https://d123.cloudfront.net/x/index.m3u8"
  );
  assert.match(out, /#EXT-X-MEDIA:TYPE=AUDIO.*URI="\/api\/nexttopper\?view=playlist&u=[^"]*audio%2Fhi\.m3u8/, "audio rendition must ride the playlist proxy, not the binary relay");
});

test("the dedicated /ntwatch player page carries the upgraded contract", async () => {
  const page = await readFile(new URL("../public/ntwatch.html", import.meta.url), "utf8");
  for (const id of ["ntwVideo", "ntwAudioBadge", "ntwQualityMenu", "ntwAudioMenu", "ntwSpeedMenu", "ntwStats", "ntwUpNext"]) {
    assert.match(page, new RegExp(`id="${id}"`), `#${id} is missing from the player page`);
  }
  assert.match(page, /\/assets\/ntwatch\.js\?v=\d+/, "player script must bust the previous service-worker cache");
  assert.match(page, /\/assets\/ntwatch\.css/, "player styles missing");
  const js = await readFile(new URL("../public/assets/ntwatch.js", import.meta.url), "utf8");
  assert.match(js, /view: "play"/, "player must resolve streams via view=play");
  assert.match(js, /audioTracks/, "player must surface split audio tracks when upstream ships them");
  assert.match(js, /POS_KEY/, "player must persist resume position");
  assert.match(js, /download:\s*item\.downloadUrl/, "next/previous lectures must retain extensionless download URLs");
  const catalogue = await readFile(new URL("../public/assets/nexttopper.js", import.meta.url), "utf8");
  assert.match(catalogue, /ntPlayerUrl/, "catalogue video clicks must use the dedicated player URL helper");
  assert.match(catalogue, /"\/ntwatch"/, "the dedicated player path must remain /ntwatch");
});

test("DASH manifests rewrite media and init URLs without eating template tokens", () => {
  const mpd = '<MPD><Period><Representation><BaseURL>https://cdn.cloudfront.net/v/360/</BaseURL><SegmentTemplate initialization="init.mp4" media="seg_$Number$.m4s"/><SegmentList><Initialization sourceURL="list-init.mp4"/><SegmentURL media="list-1.m4s"/></SegmentList></Representation></Period></MPD>';
  const out = rewriteNtDash(mpd, "https://cdn.cloudfront.net/v/master.mpd");
  assert.doesNotMatch(out, /<BaseURL/i, "a CDN BaseURL must not capture relay paths");
  assert.match(out, /initialization="\/api\/media\?url=[^"]*init\.mp4"/);
  assert.match(out, /media="\/api\/media\?url=[^"]*seg_\$Number\$\.m4s"/);
  assert.match(out, /sourceURL="\/api\/media\?url=[^"]*list-init\.mp4"/);
  assert.match(out, /media="\/api\/media\?url=[^"]*list-1\.m4s"/);
});

test("DASH rewriting respects nested BaseURLs and escapes playlist query strings", () => {
  const mpd = '<MPD><BaseURL>https://cdn.cloudfront.net/root/</BaseURL><Period><BaseURL>360/</BaseURL><Representation><SegmentTemplate media="seg_$Number$.m4s" initialization="init.mp4"/><xlink:href xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="other.mpd"/></Representation></Period></MPD>';
  const out = rewriteNtDash(mpd, "https://cdn.cloudfront.net/v/master.mpd");
  assert.match(out, /seg_\$Number\$\.m4s/);
  assert.ok(out.includes(encodeURIComponent("https://cdn.cloudfront.net/root/360/seg_$Number$.m4s").replace(/%24/gi, "$")));
  assert.match(out, /xlink:href="\/api\/nexttopper\?view=playlist&amp;u=/);
  assert.doesNotMatch(out, /<BaseURL/i);
});

test("player DASH mode preserves BaseURL alternatives and resolves special references", () => {
  const mpd = '<MPD><BaseURL>https://a.cloudfront.net/root/</BaseURL><BaseURL>https://b.cloudfront.net/other/</BaseURL><Location>refresh.mpd?x=1&amp;y=2</Location><Period><BaseURL>360/</BaseURL><Representation><SegmentTemplate media="seg_$Number$.m4s" initialization="init.mp4"/><xlink:href xmlns:xlink="http://www.w3.org/1999/xlink" xlink:actuate="onLoad" xlink:href="other.mpd"/></Representation></Period></MPD>';
  const out = rewriteNtDashForPlayer(mpd, "https://cdn.cloudfront.net/v/master.mpd");
  assert.match(out, /<BaseURL>https:\/\/a\.cloudfront\.net\/root\/<\/BaseURL>/);
  assert.match(out, /<BaseURL>https:\/\/b\.cloudfront\.net\/other\/<\/BaseURL>/);
  assert.match(out, /<Period><BaseURL>360\/<\/BaseURL>/, "nested relative bases must remain selectable by Dash.js");
  assert.ok(out.includes('<Location>https://cdn.cloudfront.net/v/refresh.mpd?x=1&amp;y=2</Location>'));
  assert.ok(out.includes('xlink:href="https://a.cloudfront.net/root/360/other.mpd"'));
  assert.ok(out.includes('media="seg_$Number$.m4s"'), "Dash.js must substitute templates after BaseURL selection");
  assert.doesNotMatch(out, /\/api\/media\?url=/, "player mode must not flatten the media templates");
});

test("DASH rewriting leaves empty locations and fragment/URN XLink references alone", () => {
  const mpd = '<MPD><Location></Location><Period><Representation xlink:href="#part" xmlns:xlink="http://www.w3.org/1999/xlink"/><Representation xlink:href="urn:mpeg:dash:resolve-to-zero:" xmlns:xlink="http://www.w3.org/1999/xlink"/></Period></MPD>';
  for (const rewrite of [rewriteNtDash, rewriteNtDashForPlayer]) {
    const out = rewrite(mpd, "https://cdn.cloudfront.net/v/master.mpd");
    assert.ok(out.includes("<Location></Location>"));
    assert.ok(out.includes('xlink:href="#part"'));
    assert.ok(out.includes('xlink:href="urn:mpeg:dash:resolve-to-zero:"'));
    assert.doesNotMatch(out, /resolve-to-zero%3A/);
  }
});

test("player DASH mode supplies the original manifest directory when BaseURL is absent", () => {
  const out = rewriteNtDashForPlayer('<MPD><Period><Representation><SegmentTemplate media="seg_$Number$.m4s"/></Representation></Period></MPD>', "https://cdn.cloudfront.net/v/master.mpd");
  assert.ok(out.startsWith('<MPD><BaseURL>https://cdn.cloudfront.net/v/</BaseURL><Period>'));
  assert.ok(out.includes('media="seg_$Number$.m4s"'));
});

test("the playlist handler serves player mode with preserved bases and no-store", async () => {
  const realFetch = globalThis.fetch;
  const mpd = '<MPD><BaseURL>https://a.cloudfront.net/root/</BaseURL><BaseURL>https://b.cloudfront.net/other/</BaseURL><Period><Representation><SegmentTemplate media="seg_$Number$.m4s"/></Representation></Period></MPD>';
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/dash+xml" },
    text: async () => mpd,
  });
  const res = fakeRes();
  try {
    await nextTopperApi(
      { method: "GET", url: "/api/nexttopper", headers: {} },
      res,
      { view: "playlist", player: "1", u: "https://cdn.cloudfront.net/v/master.mpd" },
    );
    await res.done;
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.headers["x-nt-proxy"], "dash-player");
    assert.match(res.text(), /https:\/\/a\.cloudfront\.net\/root\//);
    assert.match(res.text(), /https:\/\/b\.cloudfront\.net\/other\//);
    assert.match(res.text(), /media="seg_\$Number\$\.m4s"/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a DASH play plan uses the Next Toppers playlist proxy", async () => {
  const out = await call({ view: "play", file: "https://d123.cloudfront.net/x/master.mpd" });
  assert.equal(out.body.success, true);
  assert.equal(out.body.kind, "dash");
  assert.match(out.body.proxyUrl, /view=playlist&u=/);
  assert.match(out.body.playerProxyUrl, /view=playlist&player=1&u=/);
});

test("the raw probe refuses to wander off the NT tree", async () => {
  const out = await call({ view: "raw", path: "/Allen/batches.json" });
  assert.equal(out.body.success, false);
});

test("the /nexttopper page carries the catalogue + player contract", async () => {
  const page = await readFile(new URL("../public/nexttopper.html", import.meta.url), "utf8");
  for (const id of ["ntGrid", "ntSearch", "ntClassChips", "ntContent", "ntCrumbs", "ntVideo"]) {
    assert.match(page, new RegExp(`id="${id}"`), `#${id} is missing`);
  }
  assert.match(page, /\/assets\/platforms\/next-toppers\.jpg/, "NT logo must be the local asset");
  const js = await readFile(new URL("../public/assets/nexttopper.js", import.meta.url), "utf8");
  assert.match(js, /view=batches/, "catalogue wiring missing");
  assert.match(js, /view=content/, "folder wiring missing");
  assert.match(js, /view=play/, "play wiring missing");
});

test("the Nexthope stack moved to apps.nexthope.sbs — the old host redirects every path to the new homepage", async () => {
  const src = await readFile(new URL("../lib/nexttopper.mjs", import.meta.url), "utf8");
  assert.match(src, /apps\.nexthope\.sbs/, "the primary base must be the live Nexthope host");
  assert.match(src, /NEXTTOPPER_API_BASE \|\| process\.env\.ALLEN_API_BASE \|\| "https:\/\/apps\.nexthope\.sbs"/, "ntBase() must default to the live host");
  assert.match(src, /\[264, "10TH ABHAY BATCH 2027"/, "the December 2026 rail snapshot must carry course 264");
});

test("the Allen stack moved with it — allenBase() defaults to the same live host", async () => {
  const src = await readFile(new URL("../lib/allen.mjs", import.meta.url), "utf8");
  assert.match(src, /ALLEN_API_BASE \|\| "https:\/\/apps\.nexthope\.sbs"/, "allenBase() must default to the live host");
});

test("when the zone 530s every direct hop, the catalogue rides the GET relays — the live December 2026 path", async () => {
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (/apps\.nexthope\.sbs\/nexttopper\/api\//.test(u))
      return { ok: false, status: 530, headers: { get: () => "text/plain" }, text: async () => "error code: 1033" };
    if (u.includes("api.allorigins.win/raw?url="))
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        text: async () =>
          JSON.stringify({
            data: [{ layout_type: "course_list_layout", list: [{ id: 271, title: "NEET DRONA PLUS", thumbnail: "https://d.cloudfront.net/d.png" }] }],
          }),
      };
    // the rail files also 530 direct; the first relay answers for them too
    if (/batches_(latest)?\.json/.test(decodeURIComponent(u)) || /batches\.json/.test(u))
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ new: [{ id: 271, title: "NEET DRONA PLUS" }], old: [] }),
      };
    return { ok: false, status: 0, headers: { get: () => "" }, text: async () => "" };
  };
  try {
    resetNtCache();
    const out = await call({ view: "batches" });
    assert.equal(out.body.success, true);
    const drona = out.body.items.find((c) => c.id === "271");
    assert.ok(drona, "the relay-carried course 271 is missing");
    assert.equal(drona.title, "NEET DRONA PLUS");
    // direct was tried first, the relay was asked with the GET-param form
    assert.ok(urls.some((u) => /apps\.nexthope\.sbs\/nexttopper\/api\/all-courses$/.test(u)), "the direct POST was never tried");
    assert.ok(urls.some((u) => u.startsWith("https://api.allorigins.win/raw?url=")), "the allorigins relay was never tried");
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("the relay templates carry the API url encoded once, GET params intact", () => {
  const target = ntGetUrl("https://apps.nexthope.sbs", "all-content", { course_id: "264", folder_id: "0", page: "1" });
  assert.match(target, /\?course_id=264&folder_id=0&page=1$/);
  for (const relay of NT_RELAYS) {
    const out = relay(target);
    const inner = decodeURIComponent(out.split("=").slice(1).join("="));
    assert.equal(inner, target, `relay must carry the exact API url: ${out}`);
  }
});

test("a redirect-stub page from the dead mirror host is not mistaken for the real file", async () => {
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.startsWith("https://streamhope.cc.cd"))
      return {
        ok: true,
        status: 200,
        headers: { get: () => "text/html" },
        url: u,
        text: async () => '<html><head><title>NextHope</title></head><body><script>window.location.replace("https://apps.nexthope.sbs/");</script></body></html>',
      };
    if (u.includes("api.allorigins.win"))
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        url: u,
        text: async () => JSON.stringify({ new: [{ id: 264, title: "10TH ABHAY BATCH 2027" }], old: [] }),
      };
    return { ok: false, status: 0, headers: { get: () => "" }, url: u, text: async () => "" };
  };
  try {
    resetNtCache();
    const out = await call({ view: "batches" });
    assert.equal(out.body.success, true);
    const found = out.body.items.find((c) => c.id === "264" && !c.rail);
    assert.ok(found, "the relay-fetched rail (not the built-in snapshot) must supply course 264");
    assert.ok(urls.some((u) => u.startsWith("https://api.allorigins.win/raw?url=")), "the stub must fall through to the relays");
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("when the first relay also fails, the second one (codetabs) carries the catalogue", async () => {
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    urls.push(u);
    if (u.startsWith("https://api.codetabs.com/v1/proxy?quest="))
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        text: async () =>
          JSON.stringify({
            data: [{ layout_type: "course_list_layout", list: [{ id: 270, title: "JEE DRONA PLUS", thumbnail: "https://d.cloudfront.net/j.png" }] }],
          }),
      };
    return { ok: false, status: 530, headers: { get: () => "text/plain" }, text: async () => "error code: 1033" };
  };
  try {
    resetNtCache();
    const out = await call({ view: "batches" });
    assert.equal(out.body.success, true);
    const jee = out.body.items.find((c) => c.id === "270");
    assert.ok(jee, "the codetabs-carried course 270 is missing");
    assert.ok(urls.some((u) => u.startsWith("https://api.allorigins.win/raw?url=")), "the first relay must be tried before the second");
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("a catalogue that is pure snapshot says needsDirect and hands the browser the exact URLs", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 403, headers: { get: () => "text/html" }, text: async () => "Just a moment..." });
  try {
    resetNtCache();
    const out = await call({ view: "batches" });
    assert.equal(out.body.success, true, "the built-in snapshot still serves");
    assert.equal(out.body.needsDirect, true, "an all-snapshot catalogue must ask the browser for a direct fetch");
    assert.ok(Array.isArray(out.body.directUrls) && out.body.directUrls.length === 2);
    assert.match(out.body.directUrls[0], /apps\.nexthope\.sbs\/nexttopper\/batches_latest\.json$/);
    assert.match(out.body.directUrls[1], /apps\.nexthope\.sbs\/nexttopper\/api\/all-courses\?view_type=1/);
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("a live catalogue is served plainly — needsDirect stays off when real rows came in", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    const jsonRes = (obj) => ({ ok: true, status: 200, headers: { get: () => "application/json" }, url: u, text: async () => JSON.stringify(obj) });
    if (u.includes("batches_latest.json")) return jsonRes({ new: [{ id: 264, title: "10TH ABHAY BATCH 2027", thumbnail: "https://d.cloudfront.net/x.png" }], old: [] });
    if (u.includes("batches.json")) return jsonRes({ new: [] });
    return jsonRes({ data: [{ layout_type: "course_list_layout", list: [{ id: 271, title: "NEET DRONA PLUS" }] }] });
  };
  try {
    resetNtCache();
    const out = await call({ view: "batches" });
    assert.equal(out.body.success, true);
    assert.ok(out.body.items.some((c) => c.id === "271" && !c.rail), "live rows must land");
    assert.equal(out.body.needsDirect, false, "a live catalogue must not ask the browser to redo it");
    assert.deepEqual(out.body.directUrls, []);
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("the /nexttopper page browser-direct fallback carries the contract", async () => {
  const js = await readFile(new URL("../public/assets/nexttopper.js", import.meta.url), "utf8");
  assert.match(js, /needsDirect/, "the page must honour the server's needsDirect flag");
  assert.match(js, /ntDirectFetch/, "the page must try the direct URLs itself");
  assert.match(js, /api\.allorigins\.win\/raw\?url=/, "the browser must also try the public relay");
  assert.match(js, /batches_latest|ntBrowserCourseList/, "the page must normalise the rail JSON shape client-side");
});

test("the heal view accepts a sane browser report and re-arms the shared catalogue", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 403, headers: { get: () => "text/html" }, text: async () => "Just a moment..." });
  try {
    resetNtCache();
    await call({ view: "batches" }); // arm the snapshot into the memory
    const report = JSON.stringify([{ id: 271, title: "NEET DRONA PLUS", thumbnail: "https://d.cloudfront.net/d.png" }, { id: "bad id", title: "x" }, { id: 272, title: "" }]);
    const out = await call({ view: "heal", courses: report });
    assert.equal(out.body.success, true);
    assert.equal(out.body.accepted, 1, "only the sane row survives");
    const again = await call({ view: "batches" });
    const drona = again.body.items.find((c) => c.id === "271");
    assert.ok(drona && drona.healed, "the healed row must now serve from the shared memory");
    assert.equal(again.body.needsDirect, false, "a healed catalogue no longer asks every browser to redo the fetch");
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("the heal view refuses junk without poisoning anything", async () => {
  resetNtCache();
  const a = await call({ view: "heal", courses: "not json" });
  assert.equal(a.body.success, false);
  const b = await call({ view: "heal", courses: JSON.stringify([{ id: "1; drop", title: "<script>" }]) });
  assert.equal(b.body.success, false);
});

test("the page reports its live fetch back (self-heal) and survives AbortSignal-less browsers", async () => {
  const js = await readFile(new URL("../public/assets/nexttopper.js", import.meta.url), "utf8");
  assert.match(js, /view=heal/, "the page must report its live catalogue to the server");
  const transport = await readFile(new URL("../public/assets/nt-api.js", import.meta.url), "utf8");
  assert.match(transport, /typeof AbortSignal !== "undefined" && AbortSignal\.timeout/, "AbortSignal.timeout must be feature-detected");
  assert.match(transport, /AbortController/, "older browsers need the controller fallback");
  assert.match(js, /corsproxy\.io/, "the browser relay list must carry more than one relay");
});

test("the SW serves the Next Toppers module network-first — a stale cached copy IS the bug", async () => {
  const sw = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
  assert.match(sw, /isFreshAsset/, "the sw must name the fresh-asset pair");
  assert.ok(sw.includes("nexttopper.js") && sw.includes("nexttopper.css"), "nexttopper.js/.css must be the network-first assets");
  assert.ok(sw.includes("ntwatch.js") && sw.includes("ntwatch.css"), "the premium player JS and CSS must both bypass stale caches");
  assert.match(sw, /const VERSION = "arsvibe-v(?:10[2-9]|1\d+)"/, "the SW version must be bumped");
});

test("the page paints its remembered catalogue instantly and keeps it when the network fails", async () => {
  const js = await readFile(new URL("../public/assets/nexttopper.js", import.meta.url), "utf8");
  assert.ok(js.includes("arsvibe.nt.catalogue.v1"), "the page must remember the catalogue");
  assert.ok(js.includes("rememberCatalogue(courses)"), "a fresh answer must be remembered");
  assert.ok(js.includes("saved list"), "a failed refresh must keep the remembered grid on screen");
  assert.match(js, /Dobara try karo/, "a hard failure must offer a retry button");
});

test("playlist rewrite sends segments straight to the media relay — only playlists recurse", () => {
  const out = rewriteNtPlaylist(
    "#EXTM3U\n#EXTINF:8.0,\nseg_1_72003.ts\n#EXTINF:8.0,\nseg_1_72004.m4s\nindex_2.m3u8\n",
    "https://dbil3go8szhu6.cloudfront.net/x/index_1.m3u8"
  );
  assert.match(out, /\/api\/media\?url=[^\n]*seg_1_72003\.ts/, "a .ts segment must ride the media relay, not the playlist proxy");
  assert.match(out, /\/api\/media\?url=[^\n]*seg_1_72004\.m4s/, "a .m4s segment must ride the media relay");
  assert.match(out, /\/api\/nexttopper\?view=playlist&u=[^\n]*index_2\.m3u8/, "a child playlist must recurse through the playlist proxy");
});

test("the content view hands the browser BOTH the GET form and the POST spec", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 403, headers: { get: () => "text/html" }, text: async () => "Just a moment..." });
  try {
    resetNtCache();
    const out = await call({ view: "content", course: "264", folder: "23538" });
    assert.equal(out.body.success, false);
    assert.equal(out.body.needsDirect, true);
    assert.ok(Array.isArray(out.body.directUrls) && out.body.directUrls.length === 1, "the GET form must ride along");
    assert.ok(Array.isArray(out.body.directPosts) && out.body.directPosts.length === 1, "the POST spec must ride along");
    assert.match(out.body.directPosts[0].url, /apps\.nexthope\.sbs\/nexttopper\/api\/all-content$/);
    assert.equal(out.body.directPosts[0].body.course_id, "264");
    assert.equal(out.body.directPosts[0].body.folder_id, "23538");
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("the play view hands the browser the vc url when the Worker is challenged", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 403, headers: { get: () => "text/html" }, text: async () => "Just a moment..." });
  try {
    const out = await call({ view: "play", vdc: "4960144_0_9128977881785673" });
    assert.equal(out.body.success, false);
    assert.equal(out.body.needsDirect, true, "a challenged resolve must ask the browser to try itself");
    assert.ok(out.body.directUrls.some((u) => /\/api\/vc\?4960144_0_9128977881785673$/.test(u)), "the exact vc url must ride along");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the watch page resolves streams browser-direct when the server is challenged", async () => {
  const js = await readFile(new URL("../public/assets/ntwatch.js", import.meta.url), "utf8");
  assert.ok(js.includes("ntBrowserResolvePlay"), "the player must try the upstream itself");
  assert.ok(js.includes("api/vc?"), "the player must ask the vc endpoint");
  assert.ok(js.includes("via: \"browser-direct\""), "the browser-resolved answer must be marked");
});

test("the watch page loads only the engine needed by the resolved stream", async () => {
  const page = await readFile(new URL("../public/ntwatch.html", import.meta.url), "utf8");
  assert.doesNotMatch(page, /<script src="\/assets\/vendor\/(?:hls|dash)/, "vendor engines must not block the initial HTML parse");
  const js = await readFile(new URL("../public/assets/ntwatch.js", import.meta.url), "utf8");
  assert.match(js, /d\.kind === "hls" \? ensureHls\(\)/, "HLS must be loaded for an HLS answer");
  assert.match(js, /d\.kind === "dash"\)[\s\S]*?ensureDash\(\)/, "DASH must be loaded for a DASH answer");
  assert.match(js, /startLevel: 0/, "the first frame should use the smallest rendition");
  assert.match(js, /capLevelToPlayerSize: true/, "auto quality must not fetch oversized renditions");
});

test("the watch page defers the Up Next folder request until playback or idle", async () => {
  const js = await readFile(new URL("../public/assets/ntwatch.js", import.meta.url), "utf8");
  assert.match(js, /v\.addEventListener\("playing", scheduleUpNext/, "the sidebar must not compete with the first frame");
  assert.match(js, /requestIdleCallback/, "the sidebar fallback should run when the browser is idle");
  assert.match(js, /Promise\.all\(attempts\.map/, "browser fallback hops must start in parallel instead of waiting serially");
  assert.match(js, /ntAbort\(6000\)/, "each browser fallback hop needs a bounded wait");
});

test("a challenged VDC resolve races the fallback sources instead of walking them serially", async () => {
  const realFetch = globalThis.fetch;
  let relayFinished = false;
  let alternateStartedBeforeRelayFinished = false;
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (/apps\.nexthope\.sbs\/nexttopper\/api\/vc\?/.test(u)) {
      return { ok: false, status: 403, headers: { get: () => "text/html" }, text: async () => "challenge" };
    }
    if (/nt\.streamfiles\.eu\.org\/proxy\.php\?action=get-video-drm/.test(u)) {
      alternateStartedBeforeRelayFinished = !relayFinished;
      await delay(10);
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        url: u,
        text: async () => JSON.stringify({ status: true, data: { link: { file_url: "https://dbil3go8szhu6.cloudfront.net/lecture.m3u8", token: "" } } }),
      };
    }
    // Every public relay is slower than the alternate resolver. The old
    // serial loop could not start the alternate until all of these finished.
    await delay(80);
    relayFinished = true;
    return { ok: false, status: 403, headers: { get: () => "text/html" }, text: async () => "challenge" };
  };
  try {
    const out = await call({ view: "play", course: "264", content: "35223", vdc: "4944397_0_9840629127634229" });
    assert.equal(out.body.success, true, JSON.stringify(out.body));
    assert.equal(out.body.via, "streamfiles-drm");
    assert.equal(alternateStartedBeforeRelayFinished, true, "the alternate resolver must start while relays are still pending");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the /ntdiag page carries the one-click upstream diagnosis contract", async () => {
  const page = await readFile(new URL("../public/ntdiag.html", import.meta.url), "utf8");
  assert.match(page, /rel="canonical"/, "the new indexable page needs a canonical");
  assert.match(page, /name="description"/, "the new indexable page needs a description");
  assert.match(page, /id="main"/, "the new indexable page needs the main landmark");
  assert.match(page, /\/assets\/ntdiag\.js/, "the diagnostic script must load");
  const js = await readFile(new URL("../public/assets/ntdiag.js", import.meta.url), "utf8");
  assert.ok(js.includes("Just a moment"), "the diagnosis must name the Cloudflare challenge when it sees one");
  assert.ok(js.includes("all-content"), "the folder-tree call must be tested, GET and POST");
  assert.ok(js.includes("4960144_0_9128977881785673"), "the known-good lecture must be the playback probe");
});

test("the content parser reads camelCase ids (contentId/folderId) and finds nested arrays", async () => {
  // camelCase row — the shape the user's own play URL proves the API uses
  const camel = normalizeNtItem({ contentId: "37217", title: "Human Eye and Colourful World | L2", vdcId: "4960144_0_9128977881785673", thumbnail: "https://d.cloudfront.net/x.png", fileType: 2 });
  assert.ok(camel, "a camelCase content row must normalise");
  assert.equal(camel.id, "37217");
  assert.equal(camel.vdcId, "4960144_0_9128977881785673");
  assert.equal(camel.kind, "video");
  // a folder row typed in camelCase
  const folder = normalizeNtItem({ folderId: "23538", folderName: "Physics", type: "folder" });
  assert.ok(folder && folder.kind === "folder" && folder.id === "23538");
  // a test row
  const tst = normalizeNtItem({ id: "9", testName: "Weekly Test 1", type: "test" });
  assert.ok(tst && tst.kind === "test");
  // nested data wrapper with camelCase inside
  const nested = normalizeNtItem({ data: { contentId: "55", title: "Nested leaf", fileType: 3 } });
  assert.ok(nested && nested.id === "55" && nested.kind === "folder");
});

test("the browser page's content parser carries the same camelCase + nested-array contract", async () => {
  const js = await readFile(new URL("../public/assets/nexttopper.js", import.meta.url), "utf8");
  assert.ok(js.includes("contentId") || js.includes("content_id"), "the parser must read camelCase ids");
  assert.ok(js.includes("ntCollectRows"), "the list extractor must walk nested containers for row arrays");
  assert.ok(js.includes("folder_id"), "folder ids must be readable too");
});

test("the alternate source rows keep folder counts, VDC ids and download URLs", () => {
  const folder = normalizeNtItem({
    type: "folder",
    entity_id: "23686",
    title: "English",
    data: { content_counts: { pdf: { free: 0, paid: 6 }, video: { free: 0, paid: 8 }, folders: { total: 2, direct: 2 } } },
  });
  assert.equal(folder.kind, "folder");
  assert.deepEqual(folder.counts, { folders: 2, videos: 8, pdfs: 6, tests: 0 });
  const video = normalizeNtItem({
    type: "file",
    entity_id: "36897",
    title: "Arithmetic Progression L1",
    data: {
      file_type: 2,
      vdc_id: "4957266_0_3557775997428172",
      download_urls: JSON.stringify([{ title: "360", url: "https://dylnd2lqy6eys.cloudfront.net/video_360.mp4" }]),
    },
  });
  assert.equal(video.kind, "video");
  assert.equal(video.vdcId, "4957266_0_3557775997428172");
  assert.equal(video.downloadUrl, "https://dylnd2lqy6eys.cloudfront.net/video_360.mp4");
  assert.equal(normalizeNtItem({ entity_id: "36948", data: { file_type: 1 } }).kind, "pdf");
});

test("the alternate source route POSTs the public proxy contract and normalises its tree", async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      url: String(url),
      text: async () => JSON.stringify({
        success: true,
        data: [{ type: "folder", entity_id: "23686", title: "English", data: { content_counts: { video: { paid: 8 }, folders: { total: 2 } } } }],
      }),
    };
  };
  try {
    const out = await call({ view: "content", source: "streamfiles", course: "264", folder: "0" });
    assert.equal(out.body.success, true);
    assert.equal(out.body.source, "streamfiles");
    assert.equal(out.body.items[0].title, "English");
    assert.equal(calls[0].method, "POST");
    assert.match(calls[0].url, /nt\.streamfiles\.eu\.org\/proxy\.php\?action=all-content$/);
    assert.equal(calls[0].body.course_id, "264");
    assert.equal(calls[0].body.folder_id, "0");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the requested lecture fixture keeps its ids and resolves an authorised HLS plan", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      url: String(url),
      text: async () => JSON.stringify({ data: { data: { link: { file_url: "https://dbil3go8szhu6.cloudfront.net/lecture.m3u8", token: "" } } } }),
    };
  };
  try {
    resetNtCache();
    const out = await call({
      view: "play", course: "264", folder: "23538", content: "35223",
      vdc: "4944397_0_9840629127634229", locked: "0", purchased: "0",
    });
    assert.equal(out.body.success, true);
    assert.equal(out.body.kind, "hls");
    assert.match(out.body.proxyUrl, /view=playlist&u=/);
    assert.ok(seen.some((url) => url.includes("4944397_0_9840629127634229")), "the exact VDC id must reach the authorised resolver");
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
  }
});

test("the alternate playback resolver returns the public HLS link", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    url: String(url),
    text: async () => JSON.stringify({ status: true, data: { link: { file_url: "https://dbil3go8szhu6.cloudfront.net/lecture.m3u8", token: "" } } }),
  });
  try {
    const out = await call({ view: "play", source: "streamfiles", course: "264", content: "36897", vdc: "4957266_0_3557775997428172" });
    assert.equal(out.body.success, true);
    assert.equal(out.body.kind, "hls");
    assert.equal(out.body.via, "streamfiles-drm");
    assert.match(out.body.proxyUrl, /view=playlist&u=/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("locked alternate leaves stay explicit and the export button is removed", async () => {
  const locked = normalizeNtItem({ entity_id: "36948", data: { file_type: 1, is_locked: 1, is_purchased: 0, dynamic_link: "https://course.nexttoppers.com/dl/r/example" } });
  assert.equal(locked.kind, "pdf");
  assert.equal(locked.locked, 1);
  assert.equal(locked.purchased, 0);
  assert.match(locked.dynamicLink, /course\.nexttoppers\.com/);
  const js = await readFile(new URL("../public/assets/nexttopper.js", import.meta.url), "utf8");
  assert.ok(!js.includes("exportNtUrls"), "removed export code must not remain in the browser bundle");
  assert.ok(!js.includes("view=export"), "the course page must not request the removed export UI");
  const page = await readFile(new URL("../public/nexttopper.html", import.meta.url), "utf8");
  assert.ok(!page.includes('id="ntExportUrls"'), "the export button must be removed");
});

test("whole-course export walks folders and keeps every public URL", async () => {
  resetNtCache();
  resetStore();
  const realFetch = globalThis.fetch;
  const folderRow = (id, title) => ({ entity_id: String(id), data: { title, file_type: 3 } });
  const pdfRow = { entity_id: "36948", data: { title: "Arithmetic Progression L1", file_type: 1, is_locked: 1, dynamic_link: "https://course.nexttoppers.com/dl/r/DHUrogdx" } };
  const videoRow = { entity_id: "36897", data: { title: "Arithmetic Progression L1", file_type: 2, download_urls: JSON.stringify([{ title: "240", url: "https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4957266/x_240" }]) } };
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    assert.match(u, /nt\.streamfiles\.eu\.org\/proxy\.php\?action=all-content/);
    const body = JSON.parse(opts.body || "{}");
    const rows = body.folder_id === "0"
      ? [folderRow(100, "Lecture"), pdfRow]
      : body.folder_id === "100" ? [videoRow] : [];
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: rows }) };
  };
  try {
    const out = await ntExportCourse("264");
    assert.equal(out.success, true);
    assert.equal(out.course.id, "264");
    assert.equal(out.truncated, false);
    assert.equal(out.folderCount, 2, "root plus the Lecture folder");
    assert.equal(out.itemCount, 3, "the folder + PDF at root and the video inside Lecture");
    const pdf = out.items.find((i) => i.id === "36948");
    assert.equal(pdf.locked, 1);
    assert.deepEqual(pdf.urls, ["https://course.nexttoppers.com/dl/r/DHUrogdx"]);
    const video = out.items.find((i) => i.id === "36897");
    assert.equal(video.folder, "Lecture");
    assert.match(video.urls[0], /cloudfront\.net\/file_library/);
    assert.deepEqual(out.errors, []);
    resetNtCache();
    resetStore();
    const partial = await ntExportCourse("264", { maxFolders: 1 });
    assert.equal(partial.truncated, true, "a folder cap must report a partial walk");
    assert.equal(partial.folderCount, 1);
    const resumed = await ntExportCourse("264");
    assert.equal(resumed.truncated, false, "the next run resumes the saved pending folders");
    assert.equal(resumed.folderCount, 2);
    assert.equal(resumed.itemCount, 3);
    resetStore();
    const capped = await ntExportCourse("264", { maxFetches: 1 });
    assert.equal(capped.folderCount, 1, "the subrequest budget stops the walk after one upstream call");
    assert.equal(capped.truncated, true);
  } finally {
    globalThis.fetch = realFetch;
    resetNtCache();
    resetStore();
  }
});
