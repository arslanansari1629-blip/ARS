import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { rewriteNtDashForPlayer } from "../lib/nexttopper.mjs";
import { ntInstallDashRequestModifier, NT_MAIN_SITE } from "../public/assets/nt-api.js";

// Exercise the exact bundle served to browsers, not only the npm copy.
const DASH_SOURCE = await readFile(new URL("../public/assets/vendor/dash.all.min.js", import.meta.url), "utf8");

test("real Dash.js resolves nested and multiple BaseURLs before relaying template requests", { timeout: 5000 }, async () => {
  const original = '<MPD type="static" mediaPresentationDuration="PT10S"><BaseURL>https://a.cloudfront.net/root/</BaseURL><BaseURL>https://b.cloudfront.net/other/</BaseURL><Period><BaseURL>360/</BaseURL><AdaptationSet mimeType="video/mp4"><Representation id="r" bandwidth="1000"><SegmentTemplate initialization="init.mp4" media="seg_$Number$.m4s" duration="2" startNumber="1" timescale="1"/></Representation></AdaptationSet></Period></MPD>';
  const body = rewriteNtDashForPlayer(original, "https://cdn.cloudfront.net/v/master.mpd");
  const dom = new JSDOM("<video></video>", {
    url: "https://arsvibe.vercel.app/ntwatch",
    runScripts: "dangerously",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: window.location, configurable: true, writable: true });
  let player;
  try {
    window.MediaSource = function MediaSource() {};
    window.eval(DASH_SOURCE);
    assert.equal(window.dashjs.Version, "4.7.4");
    const requestedUrls = [];
    window.XMLHttpRequest = class FakeXHR {
      open(method, url) { this.method = method; this.url = url; requestedUrls.push(url); }
      setRequestHeader() {}
      send() {
        queueMicrotask(() => {
          this.status = 200;
          this.responseText = body;
          this.response = body;
          this.onload?.();
          this.onloadend?.();
        });
      }
      abort() {}
    };
    const context = {};
    player = window.dashjs.MediaPlayer(context).create();
    assert.equal(ntInstallDashRequestModifier(window.dashjs, context, NT_MAIN_SITE), true);
    const modifier = window.dashjs.FactoryMaker.getSingletonFactoryByName("RequestModifier")(context).getInstance();
    player.initialize();
    const manifest = await new Promise((resolve, reject) => {
      player.retrieveManifest("https://cdn.cloudfront.net/v/master.mpd", (value, error) => {
        if (error) reject(error);
        else resolve(value);
      });
    });
    const manifestRequest = requestedUrls.map((url) => new URL(url)).find((url) => url.pathname === "/api/nexttopper");
    assert.ok(manifestRequest, "the upstream manifest request must be rewritten");
    assert.equal(manifestRequest.searchParams.get("player"), "1");
    assert.equal(manifestRequest.searchParams.get("u"), "https://cdn.cloudfront.net/v/master.mpd");
    const representation = manifest.Period_asArray[0].AdaptationSet_asArray[0].Representation_asArray[0];
    const media = representation.SegmentTemplate_asArray[0].media.replace("$Number$", "1");
    const expected = [
      "https://a.cloudfront.net/root/360/seg_1.m4s",
      "https://b.cloudfront.net/other/360/seg_1.m4s",
    ];
    for (const [choice, expectedUrl] of expected.entries()) {
      const controller = window.dashjs.FactoryMaker.getClassFactoryByName("BaseURLController")({}).create();
      controller.setConfig({
        adapter: player.getDashAdapter(),
        baseURLSelector: {
          chooseSelector() {},
          select(data) { return data.baseUrls[Math.min(choice, data.baseUrls.length - 1)]; },
          reset() {},
        },
        contentSteeringController: { getSynthesizedBaseUrlElements: () => [] },
      });
      controller.initialize(manifest);
      const base = controller.resolve([0, 0, 0]);
      const finalUrl = new URL(media, base.url).toString();
      assert.equal(finalUrl, expectedUrl);
      const request = { url: finalUrl, method: "GET" };
      await modifier.modifyRequest(request);
      const relay = new URL(request.url);
      assert.equal(relay.origin, NT_MAIN_SITE);
      assert.equal(relay.pathname, "/api/media");
      assert.equal(relay.searchParams.get("url"), expectedUrl);
    }
  } finally {
    try { player?.destroy(); } catch { /* the jsdom teardown is sufficient */ }
    window.close();
    if (locationDescriptor) Object.defineProperty(globalThis, "location", locationDescriptor);
    else delete globalThis.location;
  }
});

test("the shipped Dash.js hook relays GETs but leaves license POSTs untouched", async () => {
  const dom = new JSDOM("<video></video>", { url: "https://arsvibe.vercel.app/ntwatch", runScripts: "dangerously" });
  const { window } = dom;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: window.location, configurable: true });
  let player;
  try {
    window.MediaSource = function MediaSource() {};
    window.eval(DASH_SOURCE);
    const context = {};
    player = window.dashjs.MediaPlayer(context).create();
    assert.equal(ntInstallDashRequestModifier(window.dashjs, context, NT_MAIN_SITE), true);
    const modifier = window.dashjs.FactoryMaker.getSingletonFactoryByName("RequestModifier")(context).getInstance();
    const get = { url: "https://a.cloudfront.net/root/seg_1.m4s", method: "GET" };
    await modifier.modifyRequest(get);
    assert.match(get.url, /^https:\/\/arsvibe\.arsvibepw\.workers\.dev\/api\/media\?url=/);
    const post = { url: "https://a.cloudfront.net/license", method: "POST", body: "signed" };
    await modifier.modifyRequest(post);
    assert.equal(post.url, "https://a.cloudfront.net/license");
    assert.equal(post.body, "signed");
  } finally {
    try { player?.destroy(); } catch { /* already detached */ }
    window.close();
    if (descriptor) Object.defineProperty(globalThis, "location", descriptor);
    else delete globalThis.location;
  }
});
