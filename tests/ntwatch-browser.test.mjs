import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";

const HTML = await readFile(new URL("../public/ntwatch.html", import.meta.url), "utf8");
const MODULE = new URL("../public/assets/ntwatch.js", import.meta.url).href;
let sequence = 0;

async function boot(url, { fetchImpl, Hls } = {}) {
  const dom = new JSDOM(HTML, { url, pretendToBeVisual: true });
  const { window } = dom;
  window.HTMLMediaElement.prototype.play = () => Promise.resolve();
  window.HTMLMediaElement.prototype.pause = () => {};
  window.HTMLMediaElement.prototype.load = () => {};
  if (Hls) window.Hls = Hls;
  const globals = {
    window,
    document: window.document,
    localStorage: window.localStorage,
    location: window.location,
  };
  const previous = new Map();
  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", { value: fetchImpl || (async () => { throw new Error("unexpected fetch"); }), writable: true, configurable: true });
  await import(`${MODULE}?browser-smoke=${++sequence}`);
  return {
    window,
    async close() {
      window.dispatchEvent(new window.Event("pagehide"));
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
      if (fetchDescriptor) Object.defineProperty(globalThis, "fetch", fetchDescriptor);
      else delete globalThis.fetch;
      window.close();
    },
  };
}

async function waitFor(check, timeout = 1500) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for player state: ${globalThis.document?.querySelector("#ntwNote")?.textContent || "no note"}`);
}

class FakeHls {
  static Events = {
    MANIFEST_PARSED: "manifest", LEVEL_SWITCHED: "level", AUDIO_TRACKS_UPDATED: "audio",
    FRAG_BUFFERED: "buffered", ERROR: "error",
  };
  static ErrorTypes = { NETWORK_ERROR: "network", MEDIA_ERROR: "media" };
  static instance = null;
  static isSupported() { return true; }
  constructor(config) {
    this.config = config;
    this.levels = [{ height: 240, bitrate: 400000, audioCodec: "mp4a" }];
    this.audioTracks = [];
    this.autoLevelEnabled = true;
    this.currentLevel = 0;
    this.handlers = new Map();
    FakeHls.instance = this;
  }
  on(event, callback) { this.handlers.set(event, callback); }
  emit(event, data = {}) { this.handlers.get(event)?.(event, data); }
  loadSource(src) {
    this.source = src;
    queueMicrotask(() => this.emit("manifest", { levels: this.levels }));
  }
  attachMedia(video) { this.video = video; video.dataset.hlsAttached = "true"; }
  destroy() { this.destroyed = true; }
  startLoad() { this.started = true; }
  recoverMediaError() { this.recovered = true; }
}

const fixture = "course=264&folder=23538&vdc=4944397_0_9840629127634229&content=35223";

test("the exact locked fixture stops before any network playback request", async () => {
  let fetches = 0;
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?${fixture}&locked=1&purchased=0&title=Lecture`, {
    fetchImpl: async () => { fetches += 1; throw new Error("locked content must not fetch"); },
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fetches, 0);
    assert.match(session.window.document.querySelector("#ntwNote").textContent, /locked/i);
    const shown = new URL(session.window.document.querySelector("#ntwPlayerUrl").textContent);
    assert.equal(shown.origin, "https://arsvibe.vercel.app");
    for (const [key, value] of new URLSearchParams(fixture)) assert.equal(shown.searchParams.get(key), value);
  } finally { await session.close(); }
});

test("a browser-direct DRM token never becomes a playable DASH source", async () => {
  let engineCreated = false;
  class NoHls extends FakeHls {
    constructor(...args) { super(...args); engineCreated = true; }
  }
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?${fixture}&title=Lecture`, {
    Hls: NoHls,
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      const api = url.pathname === "/api/nexttopper";
      const payload = api
        ? { success: false, needsDirect: true, error: "use browser" }
        : { data: { data: { link: { file_url: "https://cdn.cloudfront.net/private.mpd", token: "license-token" } } } };
      return {
        ok: !api, status: api ? 502 : 200,
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      };
    },
  });
  try {
    await waitFor(() => /Widevine|DRM/i.test(session.window.document.querySelector("#ntwNote").textContent));
    assert.equal(engineCreated, false);
    assert.equal(session.window.document.querySelector("#ntwVideo").getAttribute("src"), null);
  } finally { await session.close(); }
});

test("a locked browser response wins over a different playable resolver answer", async () => {
  let engineCreated = false;
  class NoHls extends FakeHls {
    constructor(...args) { super(...args); engineCreated = true; }
  }
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?${fixture}&title=Lecture`, {
    Hls: NoHls,
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      const api = url.pathname === "/api/nexttopper";
      let payload;
      if (api) payload = { success: false, needsDirect: true, error: "use browser" };
      else if (url.pathname.endsWith("/vc")) payload = { data: { is_locked: 1, is_purchased: 0, link: { file_url: "https://cdn.cloudfront.net/private.m3u8" } } };
      else payload = { data: { link: { file_url: "https://cdn.cloudfront.net/public.m3u8", token: "" } } };
      return {
        ok: !api, status: api ? 502 : 200,
        text: async () => JSON.stringify(payload),
        json: async () => payload,
      };
    },
  });
  try {
    await waitFor(() => /locked|purchase/i.test(session.window.document.querySelector("#ntwNote").textContent));
    assert.equal(engineCreated, false);
  } finally { await session.close(); }
});

test("an extensionless download fallback attaches the media relay", async () => {
  const download = "https://cdn.cloudfront.net/file_library/videos/download/123/abc_240";
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&content=35222&vdc=4944172_0_4146206549262601&download=${encodeURIComponent(download)}&locked=0&purchased=0`, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/nexttopper") {
        const payload = { success: false, needsDirect: true, error: "use browser" };
        return { ok: false, status: 502, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      return { ok: false, status: 403, text: async () => "challenge", json: async () => ({}) };
    },
  });
  try {
    await waitFor(() => session.window.document.querySelector("#ntwVideo").getAttribute("src"));
    const src = session.window.document.querySelector("#ntwVideo").getAttribute("src");
    const relay = new URL(src);
    assert.equal(relay.pathname, "/api/media");
    assert.equal(relay.searchParams.get("url"), download);
    assert.match(session.window.document.querySelector("#ntwNote").textContent, /MP4/);
  } finally { await session.close(); }
});

test("an extensionless file download fallback also uses the media relay", async () => {
  const download = "https://cdn.cloudfront.net/file_library/videos/download/123/abc_240";
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=1&content=2&file=${encodeURIComponent(download)}&locked=0&purchased=0`, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/nexttopper") {
        const payload = { success: false, needsDirect: true, error: "use browser" };
        return { ok: false, status: 502, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      return { ok: false, status: 403, text: async () => "challenge", json: async () => ({}) };
    },
  });
  try {
    await waitFor(() => session.window.document.querySelector("#ntwVideo").getAttribute("src"));
    const relay = new URL(session.window.document.querySelector("#ntwVideo").getAttribute("src"));
    assert.equal(relay.pathname, "/api/media");
    assert.equal(relay.searchParams.get("url"), download);
  } finally { await session.close(); }
});

test("an extensionless resolver file_url is recognized as an MP4 download", async () => {
  const download = "https://cdn.cloudfront.net/file_library/videos/download/123/abc_240?Signature=abc";
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=1&content=2&vdc=fixture_0_1&locked=0&purchased=0`, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/nexttopper") {
        const payload = { success: false, needsDirect: true, error: "use browser" };
        return { ok: false, status: 502, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      if (url.pathname.endsWith("/vc")) {
        const payload = { data: { data: { link: { file_url: download, token: "" } } } };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      return { ok: false, status: 403, text: async () => "challenge", json: async () => ({}) };
    },
  });
  try {
    await waitFor(() => session.window.document.querySelector("#ntwVideo").getAttribute("src"));
    const relay = new URL(session.window.document.querySelector("#ntwVideo").getAttribute("src"));
    assert.equal(relay.pathname, "/api/media");
    assert.equal(relay.searchParams.get("url"), download);
  } finally { await session.close(); }
});

test("a Worker HLS plan gets an absolute Worker playlist URL and fast HLS settings", async () => {
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?${fixture}&title=Lecture`, {
    Hls: FakeHls,
    fetchImpl: async (input) => {
      const host = new URL(String(input)).hostname;
      if (host === "arsvibe.vercel.app") return { ok: false, status: 401, text: async () => "SSO" };
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          success: true, kind: "hls", url: "https://cdn.cloudfront.net/master.m3u8",
          proxyUrl: "/api/nexttopper?view=playlist&u=https%3A%2F%2Fcdn.cloudfront.net%2Fmaster.m3u8",
        }),
      };
    },
  });
  try {
    const engine = await waitFor(() => FakeHls.instance);
    await waitFor(() => engine.source);
    assert.match(engine.source, /^https:\/\/arsvibe\.arsvibepw\.workers\.dev\/api\/nexttopper\?view=playlist/);
    assert.equal(engine.config.startLevel, 0);
    assert.equal(engine.config.startFragPrefetch, true);
    assert.equal(engine.config.maxBufferLength, 300);
    assert.equal(session.window.document.querySelector("#ntwVideo").dataset.hlsAttached, "true");
  } finally { await session.close(); }
});
