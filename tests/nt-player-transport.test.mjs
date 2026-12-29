import test from "node:test";
import assert from "node:assert/strict";
import {
  ntApiRequest,
  ntPlayerUrl,
  ntDashRequestUrl,
  ntDashRequestModifier,
  NT_MAIN_SITE,
} from "../public/assets/nt-api.js";
import { nextTopperApi, ntStreamfilesPlay } from "../lib/nexttopper.mjs";

const FIXTURE_QUERY = "course=264&folder=23538&vdc=4944397_0_9840629127634229&content=35223";

function jsonResponse(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(value),
  };
}

async function withLocation(origin, run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    value: { origin }, configurable: true, writable: true,
  });
  try { return await run(); } finally {
    if (descriptor) Object.defineProperty(globalThis, "location", descriptor);
    else delete globalThis.location;
  }
}

async function withFetch(fetchImpl, run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", { value: fetchImpl, configurable: true, writable: true });
  try { return await run(); } finally {
    if (descriptor) Object.defineProperty(globalThis, "fetch", descriptor);
    else delete globalThis.fetch;
  }
}

test("the production player URL preserves the complete lecture fixture", async () => {
  await withLocation("https://arsvibe.vercel.app", async () => {
    assert.equal(
      ntPlayerUrl(FIXTURE_QUERY),
      `https://arsvibe.vercel.app/ntwatch?${FIXTURE_QUERY}`,
    );
  });
});

test("preview and local catalogues keep their own player origin", async () => {
  await withLocation("https://preview-abc.vercel.app", async () => {
    assert.equal(ntPlayerUrl(FIXTURE_QUERY), `https://preview-abc.vercel.app/ntwatch?${FIXTURE_QUERY}`);
  });
  await withLocation("http://localhost:8080", async () => {
    assert.equal(ntPlayerUrl(FIXTURE_QUERY), `http://localhost:8080/ntwatch?${FIXTURE_QUERY}`);
  });
});

test("a healthy Worker answer wins over a Vercel needsDirect outage", async () => {
  await withLocation("https://arsvibe.vercel.app", async () => {
    await withFetch(async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "arsvibe.vercel.app") {
        return jsonResponse({ success: false, needsDirect: true, directUrls: ["https://apps.nexthope.sbs/nexttopper/api/vc?vdc"] }, 502);
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
      return jsonResponse({ success: true, kind: "hls", url: "https://cdn.cloudfront.net/lecture.m3u8" });
    }, async () => {
      const answer = await ntApiRequest("/api/nexttopper?view=play", { timeoutMs: 250 });
      assert.equal(answer.data.success, true);
      assert.equal(answer.origin, "https://arsvibe.arsvibepw.workers.dev");
    });
  });
});

test("SSO HTML cannot win the origin race", async () => {
  await withLocation("https://arsvibe.vercel.app", async () => {
    await withFetch(async (input) => {
      if (new URL(String(input)).hostname === "arsvibe.vercel.app") {
        return { ok: false, status: 401, text: async () => "<html>Sign in</html>" };
      }
      return jsonResponse({ success: true, kind: "hls", url: "https://cdn.cloudfront.net/lecture.m3u8" });
    }, async () => {
      const answer = await ntApiRequest("/api/nexttopper?view=play", { timeoutMs: 250 });
      assert.equal(answer.data.success, true);
    });
  });
});

test("an explicit needsDirect payload survives when every origin is down", async () => {
  await withLocation("https://arsvibe.vercel.app", async () => {
    await withFetch(async () => jsonResponse({
      success: false,
      needsDirect: true,
      directUrls: ["https://apps.nexthope.sbs/nexttopper/api/vc?vdc"],
    }, 502), async () => {
      const answer = await ntApiRequest("/api/nexttopper?view=play", { timeoutMs: 250, allowFailure: true });
      assert.equal(answer.data.needsDirect, true);
      assert.equal(answer.data.directUrls.length, 1);
    });
  });
});

test("Dash request rewriting uses final URLs without proxying license POSTs or lookalike hosts", async () => {
  await withLocation("https://arsvibe.vercel.app", async () => {
    const segment = new URL(ntDashRequestUrl("https://a.cloudfront.net/root/seg_1.m4s", NT_MAIN_SITE));
    assert.equal(segment.origin, NT_MAIN_SITE);
    assert.equal(segment.pathname, "/api/media");
    assert.equal(segment.searchParams.get("url"), "https://a.cloudfront.net/root/seg_1.m4s");

    const manifest = new URL(ntDashRequestUrl("https://b.cloudfront.net/other/master.mpd?x=1&y=2", NT_MAIN_SITE));
    assert.equal(manifest.pathname, "/api/nexttopper");
    assert.equal(manifest.searchParams.get("player"), "1");
    assert.equal(manifest.searchParams.get("u"), "https://b.cloudfront.net/other/master.mpd?x=1&y=2");
    const external = new URL(ntDashRequestUrl("https://evilcloudfront.net/root/seg.ts", NT_MAIN_SITE));
    assert.equal(external.origin, NT_MAIN_SITE, "unknown external URLs must not fall through to a direct request");
    assert.equal(external.pathname, "/api/media");
    assert.equal(external.searchParams.get("url"), "https://evilcloudfront.net/root/seg.ts");
    assert.equal(ntDashRequestUrl("https://arsvibe.vercel.app/api/media?url=x", NT_MAIN_SITE), "");

    const post = { url: "https://a.cloudfront.net/license", method: "POST" };
    ntDashRequestModifier(post, NT_MAIN_SITE);
    assert.equal(post.url, "https://a.cloudfront.net/license");
    const get = { url: "https://a.cloudfront.net/root/seg_2.m4s", method: "GET" };
    ntDashRequestModifier(get, NT_MAIN_SITE);
    assert.match(get.url, /^https:\/\/arsvibe\.arsvibepw\.workers\.dev\/api\/media\?url=/);
  });
});

test("an unpurchased locked leaf stops before any upstream request", async () => {
  let called = false;
  await withFetch(async () => { called = true; throw new Error("must not fetch"); }, async () => {
    const out = await ntStreamfilesPlay({
      locked: "1", purchased: "0", vdc: "4944397_0_9840629127634229",
      file: "https://cdn.cloudfront.net/private.mp4",
    });
    assert.equal(out.success, false);
    assert.equal(out.locked, true);
    assert.equal(called, false);
  });
});

test("an extensionless quality download uses the MP4 media relay", async () => {
  const download = "https://cdn.cloudfront.net/file_library/videos/download/123/abc_240";
  await withFetch(async (input) => {
    assert.match(String(input), /get-video-drm/);
    return jsonResponse({ status: false, error: "resolver unavailable" }, 503);
  }, async () => {
    const out = await ntStreamfilesPlay({
      course: "264", content: "35222", vdc: "4944172_0_4146206549262601",
      locked: "0", purchased: "0", download,
    });
    assert.equal(out.success, true);
    assert.equal(out.kind, "mp4");
    assert.equal(out.via, "streamfiles-download");
    const relay = new URL(out.proxyUrl, "https://arsvibe.vercel.app");
    assert.equal(relay.pathname, "/api/media");
    assert.equal(relay.searchParams.get("url"), download);
  });
});

test("the supplied Maths CloudFront download keeps its exact MP4 relay contract", async () => {
  const download = "https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4944172/1796476827_7870191364638426/179647652946641664920_240";
  await withFetch(async () => jsonResponse({ status: false, error: "resolver unavailable" }, 503), async () => {
    const out = await ntStreamfilesPlay({
      course: "264", content: "35222", vdc: "4944172_0_4146206549262601",
      locked: "0", purchased: "0", download,
    });
    assert.equal(out.success, true);
    assert.equal(out.kind, "mp4");
    assert.equal(out.url, download);
    assert.equal(out.via, "streamfiles-download");
    assert.equal(out.source, "streamfiles");
    assert.equal(out.needsDirect, true, "a challenged VDC resolver must not hide the canonical HLS from the browser");
    const relay = new URL(out.proxyUrl, "https://arsvibe.vercel.app");
    assert.equal(relay.pathname, "/api/media");
    assert.equal(relay.searchParams.get("url"), download);
  });
});

test("the alternate resolver uses explicit HLS before its quality download", async () => {
  const download = "https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4944172/1796476827_7870191364638426/179647652946641664920_240";
  const hls = "https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4944172/179647652946641664920/179647652946641664920_1664920.m3u8";
  await withFetch(async () => jsonResponse({ status: false, error: "resolver unavailable" }, 503), async () => {
    const out = await ntStreamfilesPlay({
      course: "264", content: "35222", vdc: "4944172_0_4146206549262601",
      file: hls, download, locked: "0", purchased: "0",
    });
    assert.equal(out.success, true);
    assert.equal(out.kind, "hls");
    assert.equal(out.url, hls);
    assert.equal(out.via, "explicit-file");
    assert.notEqual(out.url, download);
  });
});

test("a resolver DRM token is not overridden by an explicit HLS fallback", async () => {
  const hls = "https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4944172/179647652946641664920/179647652946641664920_1664920.m3u8";
  await withFetch(async () => jsonResponse({
    data: { link: { file_url: "https://cdn.cloudfront.net/private.mpd", token: "license-token" } },
  }), async () => {
    const out = await ntStreamfilesPlay({
      course: "264", content: "35222", vdc: "4944172_0_4146206549262601",
      file: hls, locked: "0", purchased: "0",
    });
    assert.equal(out.success, false);
    assert.equal(out.drm, true);
    assert.notEqual(out.url, hls);
  });
});

test("extensionless download URLs in file and resolver file_url use the MP4 relay", async () => {
  const download = "https://cdn.cloudfront.net/file_library/videos/download/123/abc_240?Signature=abc&Expires=123";
  let directBody = "";
  const directRes = {
    statusCode: 200,
    setHeader() {},
    end(chunk) { directBody = String(chunk || ""); },
  };
  await withFetch(async () => { throw new Error("a direct file plan must not need a resolver"); }, async () => {
    await nextTopperApi(
      { method: "GET", url: "/api/nexttopper", headers: {} },
      directRes,
      { view: "play", file: download, locked: "0", purchased: "0" },
    );
  });
  const direct = JSON.parse(directBody);
  assert.equal(direct.kind, "mp4");
  const directRelay = new URL(direct.proxyUrl, "https://arsvibe.vercel.app");
  assert.equal(directRelay.pathname, "/api/media");
  assert.equal(directRelay.searchParams.get("url"), download);

  await withFetch(async () => jsonResponse({
    data: { link: { file_url: download, token: "" } },
  }), async () => {
    const out = await ntStreamfilesPlay({
      course: "1", content: "2", vdc: "fixture_0_1", locked: "0", purchased: "0",
    });
    assert.equal(out.success, true);
    assert.equal(out.kind, "mp4");
    const relay = new URL(out.proxyUrl, "https://arsvibe.vercel.app");
    assert.equal(relay.pathname, "/api/media");
    assert.equal(relay.searchParams.get("url"), download);
  });
});

test("folder rows use a private cache because they can contain signed URLs and lock state", async () => {
  const headers = {};
  const res = {
    statusCode: 200,
    setHeader(key, value) { headers[String(key).toLowerCase()] = String(value); },
    end() {},
  };
  await nextTopperApi(
    { method: "GET", url: "/api/nexttopper", headers: {} },
    res,
    { view: "content", course: "", folder: "0" },
  );
  assert.match(headers["cache-control"], /^private/);
  assert.doesNotMatch(headers["cache-control"], /public|s-maxage/);
});

test("the play API marks locked answers and play plans no-store", async () => {
  const headers = {};
  let body = "";
  const res = {
    statusCode: 200,
    setHeader(key, value) { headers[String(key).toLowerCase()] = String(value); },
    end(chunk) { body = String(chunk || ""); },
  };
  await nextTopperApi(
    { method: "GET", url: "/api/nexttopper", headers: {} },
    res,
    { view: "play", locked: "1", purchased: "0", file: "https://cdn.cloudfront.net/private.mp4" },
  );
  const payload = JSON.parse(body);
  assert.equal(payload.locked, true);
  assert.equal(headers["cache-control"], "no-store");
});
