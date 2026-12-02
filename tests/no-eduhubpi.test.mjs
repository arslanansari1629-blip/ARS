/**
 * EduHubPi lane — REMOVED (owner request). The lane's own health data
 * showed zero completed resolves ever; all it did in practice was pin
 * lectures in a forever "preparing" state. These pins keep it out:
 * no module, no route hook, no client warm calls, no preconnects.
 * Playback now stands on our own signer ladder alone.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";

test("the lane modules are deleted and the route never mentions them", async () => {
  await assert.rejects(access(new URL("../lib/eduhubpi.mjs", import.meta.url)));
  await assert.rejects(access(new URL("../lib/eduhub-media.mjs", import.meta.url)));
  const route = await readFile(new URL("../api/stream.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(route, /eduhub/i);
  assert.match(route, /const plan = await resolveStream\(/, "our own ladder is the only resolver left");
});

test("no page warms or preconnects the removed lane", async () => {
  for (const f of ["../public/assets/chapter.js", "../public/assets/batch.js", "../public/chapter.html", "../public/watch.html"]) {
    const src = await readFile(new URL(f, import.meta.url), "utf8");
    assert.doesNotMatch(src, /eduhubpi/i, `${f} must not reference the removed lane`);
  }
});
