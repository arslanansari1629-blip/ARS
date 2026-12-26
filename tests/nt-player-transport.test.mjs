import test from "node:test";
import assert from "node:assert/strict";
import {
  ntApiRequest,
  ntPlayerUrl,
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
