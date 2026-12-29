import test from "node:test";
import assert from "node:assert/strict";
import handler, { allowed, mediaCacheControl, mediaContentType } from "../api/media.mjs";

test("the media relay uses hostname suffixes, not substring matching", () => {
  assert.equal(allowed("https://bucket.s3.amazonaws.com/lecture/segment.ts"), true);
  assert.equal(allowed("https://bucket.s3.us-east-1.amazonaws.com/lecture/segment.ts"), true);
  assert.equal(allowed("https://evilcloudfront.net/lecture/segment.ts"), false);
  assert.equal(allowed("https://s3.amazonaws.com.evil.test/lecture/segment.ts"), false);
  assert.equal(allowed("https://amazonaws.com/lecture/segment.ts"), false);
  assert.equal(allowed("https://api.penpencil.co/file.pdf"), true);
});

test("video and signed media are never publicly cached", () => {
  assert.equal(mediaCacheControl("https://cdn.cloudfront.net/lecture/segment.ts"), "private, max-age=0, no-store");
  assert.equal(mediaCacheControl("https://cdn.cloudfront.net/lecture/master.mpd"), "private, max-age=0, no-store");
  assert.equal(mediaCacheControl("https://cdn.cloudfront.net/lecture/file", "video/mp4"), "private, max-age=0, no-store");
  assert.equal(mediaCacheControl("https://cdn.cloudfront.net/notes/file.pdf?Signature=abc&Expires=123"), "private, max-age=0, no-store");
  assert.equal(mediaCacheControl("https://cdn.cloudfront.net/lecture/file", "application/octet-stream"), "private, max-age=0, no-store");
});

test("extensionless Next Toppers video downloads get an MP4 MIME type", () => {
  const target = "https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4944172/179647652946641664920_240";
  assert.equal(mediaContentType(target, "application/octet-stream"), "video/mp4");
  assert.equal(mediaContentType(target, "video/webm"), "video/webm");
  assert.equal(mediaContentType("https://cdn.cloudfront.net/file_library/documents/file", "application/octet-stream"), "application/octet-stream");
});

test("ordinary documents retain the existing short-lived document cache", () => {
  assert.equal(mediaCacheControl("https://static.pw.live/notes/chapter.pdf"), "public, max-age=3600, s-maxage=86400");
  assert.equal(mediaCacheControl("https://static.pw.live/images/cover.jpg", "image/jpeg"), "public, max-age=3600, s-maxage=86400");
});

function fakeResponse() {
  const headers = {};
  let body = "";
  return {
    statusCode: 200,
    headersSent: false,
    setHeader(key, value) { headers[String(key).toLowerCase()] = String(value); },
    getHeader(key) { return headers[String(key).toLowerCase()]; },
    write(chunk) { body += String(chunk || ""); return true; },
    end(chunk) { if (chunk) body += String(chunk); this.headersSent = true; },
    body: () => body,
    headers,
  };
}

test("the handler rejects a hostname suffix bypass before fetching", async () => {
  const realFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error("must not fetch"); };
  const res = fakeResponse();
  const target = "https://s3.amazonaws.com.evil.test/private.ts";
  try {
    await handler({
      method: "GET",
      url: `/api/media?url=${encodeURIComponent(target)}`,
      headers: { host: "arsvibe.vercel.app" },
    }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(called, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a failed Next Toppers TS request retries with a binary response hint", async () => {
  const realFetch = globalThis.fetch;
  const target = "https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4944172/179647652946641664920/index_1_62566.ts";
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (calls.length === 1) {
      return { ok: false, status: 500, headers: new Headers({ "content-type": "text/plain" }), body: null };
    }
    return {
      ok: true,
      status: 200,
      url: String(url),
      headers: new Headers({ "content-type": "application/octet-stream" }),
      body: null,
    };
  };
  const res = fakeResponse();
  try {
    await handler({
      method: "GET",
      url: `/api/media?url=${encodeURIComponent(target)}`,
      headers: { host: "arsvibe.vercel.app" },
    }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[0], target);
    const retry = new URL(calls[1]);
    assert.equal(retry.searchParams.get("response-content-type"), "application/octet-stream");
    assert.equal(res.headers["content-type"], "video/mp2t");
    assert.match(res.headers["cache-control"], /no-store/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the media relay does not retry an upstream authorization refusal", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: false, status: 403, headers: new Headers({ "content-type": "text/plain" }), body: null };
  };
  const res = fakeResponse();
  try {
    await handler({
      method: "GET",
      url: `/api/media?url=${encodeURIComponent("https://cdn.cloudfront.net/private/segment.ts")}`,
      headers: { host: "arsvibe.vercel.app" },
    }, res);
    assert.equal(calls, 1);
    assert.equal(res.statusCode, 502);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the handler keeps signed regional-S3 video responses no-store and forwards Range", async () => {
  const realFetch = globalThis.fetch;
  const target = "https://bucket.s3.us-east-1.amazonaws.com/private/segment.mp4?Signature=abc";
  let seen;
  globalThis.fetch = async (url, options) => {
    seen = { url: String(url), options };
    return {
      ok: true,
      status: 206,
      url: String(url),
      headers: new Headers({ "content-type": "video/mp4", "content-range": "bytes 0-3/100" }),
      body: null,
    };
  };
  const res = fakeResponse();
  try {
    await handler({
      method: "GET",
      url: `/api/media?url=${encodeURIComponent(target)}`,
      headers: { host: "arsvibe.vercel.app", range: "bytes=0-3" },
    }, res);
    assert.equal(res.statusCode, 206);
    assert.match(res.headers["cache-control"], /no-store/);
    assert.equal(seen.options.headers.Range, "bytes=0-3");
    assert.equal(seen.url, target);
  } finally {
    globalThis.fetch = realFetch;
  }
});
