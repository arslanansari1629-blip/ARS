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

test("an explicit DRM query refusal stops before network playback requests", async () => {
  let fetches = 0;
  let engineCreated = false;
  class NoHls extends FakeHls {
    constructor(...args) { super(...args); engineCreated = true; }
  }
  const hls = "https://cdn.cloudfront.net/public.m3u8";
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?${fixture}&drm=1&file=${encodeURIComponent(hls)}&locked=0&purchased=0&title=Lecture`, {
    Hls: NoHls,
    fetchImpl: async () => { fetches += 1; throw new Error("DRM refusal must not fetch"); },
  });
  try {
    await waitFor(() => /DRM|Widevine/i.test(session.window.document.querySelector("#ntwNote").textContent));
    assert.equal(fetches, 0);
    assert.equal(engineCreated, false);
    assert.equal(session.window.document.querySelector("#ntwVideo").getAttribute("src"), null);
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

test("a generic resolver outage still reaches an explicit HLS browser fallback", async () => {
  const hls = "https://cdn.cloudfront.net/public.m3u8";
  let created = null;
  class CaptureHls extends FakeHls {
    constructor(config) { super(config); created = this; }
  }
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&content=35222&file=${encodeURIComponent(hls)}&locked=0&purchased=0&title=Lecture`, {
    Hls: CaptureHls,
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/nexttopper") {
        return playerJson({ success: false, error: "resolver unavailable" }, 502);
      }
      return playerJson({ error: "upstream challenge" }, 403);
    },
  });
  try {
    await waitFor(() => created?.source);
    const source = new URL(created.source);
    assert.equal(source.pathname, "/api/nexttopper");
    assert.equal(source.searchParams.get("view"), "playlist");
    assert.equal(source.searchParams.get("u"), hls);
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

test("string zero resolver flags do not block an unlocked MP4", async () => {
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&content=35222&locked=0&purchased=0&title=Real%20Numbers`, {
    fetchImpl: async () => playerJson({ success: true, kind: "mp4", url: "https://cdn.cloudfront.net/lecture.mp4", locked: "0", purchased: "0", drm: "0" }),
  });
  try {
    await waitFor(() => session.window.document.querySelector("#ntwVideo").getAttribute("src"));
    assert.match(session.window.document.querySelector("#ntwVideo").getAttribute("src"), /lecture\.mp4/);
  } finally { await session.close(); }
});

test("a string locked resolver response still refuses playback", async () => {
  let engineCreated = false;
  class NoHls extends FakeHls {
    constructor(...args) { super(...args); engineCreated = true; }
  }
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&content=35222&locked=0&purchased=0&title=Lecture`, {
    Hls: NoHls,
    fetchImpl: async () => playerJson({ success: false, locked: "0", is_locked: "1", purchased: "0", is_purchased: "0", drm: "0", error: "locked" }),
  });
  try {
    await waitFor(() => /locked|purchase/i.test(session.window.document.querySelector("#ntwNote").textContent));
    assert.equal(engineCreated, false);
    assert.equal(session.window.document.querySelector("#ntwVideo").getAttribute("src"), null);
  } finally { await session.close(); }
});

test("Up Next falls back to the Streamfiles folder mirror", async () => {
  const download = "https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4944172/179647652946641664920_240";
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&folder=23537&content=35222&vdc=4944172_0_4146206549262601&download=${encodeURIComponent(download)}&locked=0&purchased=0&title=Real%20Numbers`, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/nexttopper") throw new Error(`unexpected ${url}`);
      if (url.searchParams.get("view") === "play") {
        return playerJson({ success: true, kind: "mp4", url: download, proxyUrl: `/api/media?url=${encodeURIComponent(download)}` });
      }
      if (url.searchParams.get("source") === "streamfiles") {
        return playerJson({ success: true, items: [
          { id: "35222", title: "Real Numbers", kind: "video", duration: "600" },
          { id: "35223", title: "Polynomials", kind: "video", duration: "720" },
        ] });
      }
      return playerJson({ success: false, error: "primary unavailable", needsDirect: true }, 502);
    },
  });
  try {
    session.window.requestIdleCallback = (callback) => { callback(); return 1; };
    session.window.document.querySelector("#ntwVideo").dispatchEvent(new session.window.Event("playing"));
    await waitFor(() => session.window.document.querySelector('#ntwUpNext [data-go="35223"]'));
    assert.match(session.window.document.querySelector("#ntwUpNext").textContent, /Polynomials/);
  } finally { await session.close(); }
});

test("Up Next carries DRM metadata into the next player URL", async () => {
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&folder=23537&content=35222&locked=0&purchased=0&title=Real%20Numbers`, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/nexttopper") throw new Error(`unexpected ${url}`);
      if (url.searchParams.get("view") === "play") {
        return playerJson({ success: true, kind: "mp4", url: "https://cdn.cloudfront.net/lecture.mp4" });
      }
      return playerJson({ success: true, items: [
        { id: "35223", title: "Polynomials", kind: "video", duration: "720", drm: 1, file_url: "https://cdn.cloudfront.net/private.m3u8" },
      ] });
    },
  });
  try {
    session.window.requestIdleCallback = (callback) => { callback(); return 1; };
    session.window.document.querySelector("#ntwVideo").dispatchEvent(new session.window.Event("playing"));
    const button = await waitFor(() => session.window.document.querySelector('#ntwUpNext [data-go="35223"]'));
    const browserLocation = session.window.location;
    let navigated = "";
    const location = {
      get origin() { return browserLocation.origin; },
      get search() { return browserLocation.search; },
      get href() { return navigated || browserLocation.href; },
      set href(value) { navigated = String(value); },
    };
    Object.defineProperty(globalThis, "location", { value: location, configurable: true, writable: true });
    button.click();
    const target = new URL(navigated);
    assert.equal(target.pathname, "/ntwatch");
    assert.equal(target.searchParams.get("drm"), "1");
    assert.equal(target.searchParams.get("content"), "35223");
  } finally { await session.close(); }
});

test("Up Next treats upstream titles and thumbnails as data, not markup", async () => {
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&folder=23537&content=35222&locked=0&purchased=0&title=Real%20Numbers`, {
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== "/api/nexttopper") throw new Error(`unexpected ${url}`);
      if (url.searchParams.get("view") === "play") {
        return playerJson({ success: true, kind: "mp4", url: "https://cdn.cloudfront.net/lecture.mp4" });
      }
      return playerJson({ success: true, items: [
        { id: "35222", title: "Real Numbers", kind: "video" },
        { id: "35223", title: 'Polynomials <img data-injected="yes" src="x">', kind: "video", thumbnail: "javascript:alert(1)", locked: 0, is_locked: 1, purchased: 0 },
      ] });
    },
  });
  try {
    session.window.requestIdleCallback = (callback) => { callback(); return 1; };
    session.window.document.querySelector("#ntwVideo").dispatchEvent(new session.window.Event("playing"));
    await waitFor(() => session.window.document.querySelector('#ntwUpNext [data-go="35223"]'));
    assert.equal(session.window.document.querySelector("#ntwUpNext [data-injected]"), null);
    assert.match(session.window.document.querySelector('#ntwUpNext [data-go="35223"] strong').textContent, /<img/);
    assert.equal(session.window.document.querySelector('#ntwUpNext [data-go="35223"] img'), null);
    assert.ok(session.window.document.querySelector('#ntwUpNext [data-go="35223"]').classList.contains("is-locked"));
  } finally { await session.close(); }
});

function playerJson(value, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(value), json: async () => value };
}

test("audio menus do not accumulate rows when track metadata refreshes", async () => {
  FakeHls.instance = null;
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?${fixture}&title=Lecture`, {
    Hls: FakeHls,
    fetchImpl: async () => playerJson({ success: true, kind: "hls", url: "https://cdn.cloudfront.net/master.m3u8", proxyUrl: "/api/nexttopper?view=playlist&u=x" }),
  });
  try {
    const engine = await waitFor(() => FakeHls.instance);
    await waitFor(() => engine.source);
    engine.audioTracks = [{ name: "Hindi" }, { name: "English" }];
    engine.audioTrack = 0;
    engine.emit("audio");
    engine.emit("audio");
    assert.equal(session.window.document.querySelectorAll("#ntwAudioMenu [data-audio]").length, 3);
    engine.audioTracks = [];
    engine.emit("audio");
    engine.emit("audio");
    assert.equal(session.window.document.querySelectorAll("#ntwAudioMenu [data-audio]").length, 1);
    assert.match(session.window.document.querySelector("#ntwAudioMenu").textContent, /Muxed audio/);
  } finally { await session.close(); }
});

test("the premium seek slider exposes progress and keyboard seeking", async () => {
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&content=35222&locked=0&purchased=0&title=Lecture`, {
    fetchImpl: async () => playerJson({ success: true, kind: "mp4", url: "https://cdn.cloudfront.net/lecture.mp4" }),
  });
  try {
    const video = session.window.document.querySelector("#ntwVideo");
    await waitFor(() => video.getAttribute("src"));
    Object.defineProperty(video, "duration", { value: 120, configurable: true });
    video.currentTime = 30;
    video.dispatchEvent(new session.window.Event("timeupdate"));
    const slider = session.window.document.querySelector("#ntwProgress");
    assert.equal(slider.getAttribute("aria-valuenow"), "25");
    slider.dispatchEvent(new session.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    assert.equal(video.currentTime, 35);
  } finally { await session.close(); }
});

test("a blocked autoplay attempt does not turn the Play button into Pause", async () => {
  const session = await boot("https://arsvibe.vercel.app/ntwatch?course=264&content=35222&locked=0&purchased=0", {
    fetchImpl: async () => playerJson({ success: true, kind: "mp4", url: "https://cdn.cloudfront.net/lecture.mp4" }),
  });
  try {
    const video = session.window.document.querySelector("#ntwVideo");
    await waitFor(() => video.getAttribute("src"));
    let paused = false;
    let plays = 0;
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    video.play = () => {
      plays += 1;
      paused = false;
      return Promise.reject(new session.window.DOMException("blocked", "NotAllowedError"));
    };
    video.pause = () => { paused = true; };
    session.window.document.querySelector("#ntwPlay").click();
    await waitFor(() => plays === 1);
    assert.equal(plays, 1, "the next user gesture must retry play");
    assert.match(session.window.document.querySelector("#ntwNote").textContent, /autoplay|Play dabao/i);
  } finally { await session.close(); }
});

test("media play failures are not mislabeled as autoplay blocks", async () => {
  const session = await boot("https://arsvibe.vercel.app/ntwatch?course=264&content=35222&locked=0&purchased=0", {
    fetchImpl: async () => playerJson({ success: true, kind: "mp4", url: "https://cdn.cloudfront.net/lecture.mp4" }),
  });
  try {
    const video = session.window.document.querySelector("#ntwVideo");
    await waitFor(() => video.getAttribute("src"));
    Object.defineProperty(video, "paused", { configurable: true, get: () => false });
    video.play = () => Promise.reject(new session.window.DOMException("bad source", "NotSupportedError"));
    session.window.document.querySelector("#ntwPlay").click();
    await waitFor(() => /video format\/source/.test(session.window.document.querySelector("#ntwNote").textContent));
    assert.doesNotMatch(session.window.document.querySelector("#ntwNote").textContent, /autoplay roka gaya/i);
  } finally { await session.close(); }
});

test("an unlocked MP4 uses its direct source when the media relay errors", async () => {
  const direct = "https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4944172/1796476827_7870191364638426/179647652946641664920_240";
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&content=35222&download=${encodeURIComponent(direct)}&locked=0&purchased=0`, {
    fetchImpl: async () => playerJson({ success: true, kind: "mp4", url: direct, proxyUrl: `/api/media?url=${encodeURIComponent(direct)}` }),
  });
  try {
    const video = session.window.document.querySelector("#ntwVideo");
    await waitFor(() => video.getAttribute("src")?.includes("/api/media"));
    video.dispatchEvent(new session.window.Event("error"));
    await waitFor(() => video.getAttribute("src") === direct);
    assert.match(session.window.document.querySelector("#ntwNote").textContent, /direct MP4/i);
  } finally { await session.close(); }
});

test("a challenged VDC download plan yields to the canonical browser HLS", async () => {
  const download = "https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4944172/1796476827_7870191364638426/179647652946641664920_240";
  const hls = "https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4944172/179647652946641664920/179647652946641664920_1664920.m3u8";
  FakeHls.instance = null;
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&content=35222&vdc=4944172_0_4146206549262601&download=${encodeURIComponent(download)}&locked=0&purchased=0`, {
    Hls: FakeHls,
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      let payload;
      let ok = true;
      let status = 200;
      if (url.pathname === "/api/nexttopper") {
        payload = { success: true, kind: "mp4", url: download, proxyUrl: `/api/media?url=${encodeURIComponent(download)}`, via: "streamfiles-download", needsDirect: true };
      } else if (url.pathname.endsWith("/nexttopper/api/vc")) {
        payload = { data: { data: { link: { file_url: hls, token: "" } } } };
      } else {
        ok = false;
        status = 403;
        payload = { error: "challenged" };
      }
      return { ok, status, text: async () => JSON.stringify(payload), json: async () => payload };
    },
  });
  try {
    await waitFor(() => FakeHls.instance?.source);
    const source = new URL(FakeHls.instance.source);
    assert.equal(source.origin, "https://arsvibe.arsvibepw.workers.dev");
    assert.equal(source.pathname, "/api/nexttopper");
    assert.equal(source.searchParams.get("u"), hls);
    assert.notEqual(source.searchParams.get("u"), download);
  } finally { await session.close(); }
});

test("the exact lecture prefers an explicit HLS file over resolver and download MP4s", async () => {
  const download = "https://dylnd2lqy6eys.cloudfront.net/file_library/videos/download/4944172/1796476827_7870191364638426/179647652946641664920_240";
  const hls = "https://dbil3go8szhu6.cloudfront.net/file_library/videos/channel_vod_non_drm_hls/4944172/179647652946641664920/179647652946641664920_1664920.m3u8";
  FakeHls.instance = null;
  const session = await boot(`https://arsvibe.vercel.app/ntwatch?course=264&content=35222&vdc=4944172_0_4146206549262601&file=${encodeURIComponent(hls)}&download=${encodeURIComponent(download)}&locked=0&purchased=0`, {
    Hls: FakeHls,
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/nexttopper") {
        const payload = { success: false, needsDirect: true, error: "use browser" };
        return { ok: false, status: 502, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      if (url.pathname.endsWith("/nexttopper/api/vc")) {
        const payload = { data: { data: { link: { file_url: download, token: "" } } } };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
      }
      const payload = { error: "challenged" };
      return { ok: false, status: 403, text: async () => JSON.stringify(payload), json: async () => payload };
    },
  });
  try {
    await waitFor(() => FakeHls.instance?.source);
    const source = new URL(FakeHls.instance.source);
    assert.equal(source.searchParams.get("u"), hls);
    assert.notEqual(source.searchParams.get("u"), download);
  } finally { await session.close(); }
});

test("the dedicated player keeps global chrome out and exposes a local navigation menu", async () => {
  assert.doesNotMatch(HTML, /\/assets\/(?:shell\.mjs|ui\.js|brain-widget\.js)/);
  const session = await boot("https://arsvibe.vercel.app/ntwatch?course=264&content=35222&locked=1&purchased=0", {
    fetchImpl: async () => { throw new Error("locked content must not fetch"); },
  });
  try {
    const toggle = session.window.document.querySelector("#navToggle");
    const links = session.window.document.querySelector("#navLinks");
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    toggle.dispatchEvent(new session.window.MouseEvent("click", { bubbles: true }));
    assert.ok(links.classList.contains("ntw-nav-open"));
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    toggle.dispatchEvent(new session.window.MouseEvent("click", { bubbles: true }));
    assert.equal(links.classList.contains("ntw-nav-open"), false);
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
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
