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
  throw new Error("Timed out waiting for player state");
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
