import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";

test("the Unacademy page exists, is Apple-black, and promises only the launch", async () => {
  const page = await readFile(new URL("../public/unacademy.html", import.meta.url), "utf8");
  assert.match(page, /data-theme="dark"/, "the page must stamp the black theme");
  assert.match(page, /Coming Soon/, "the page must be honest that the platform is not live");
  assert.match(page, /uaInterestBtn/, "the page must offer the launch-interest save");
  assert.match(page, /\/assets\/platforms\/unacademy\.png/, "the logo must be the local asset");
  assert.doesNotMatch(page, /pwnexus|nexuslearnings/i, "no third-party catalogue source may be baked in");
  await access(new URL("../public/unacademy.html", import.meta.url));
});

test("home links to the Unacademy page while keeping its coming-soon pin", async () => {
  const home = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(home, /href="\/unacademy\.html" class="platform-card is-soon"/, "the card must navigate to the page");
  assert.match(home, /data-status="soon" data-platform="unacademy"/, "the coming-soon pin must stay");
});

test("the interest save is local, keyed, and dependency-free", async () => {
  const js = await readFile(new URL("../public/assets/unacademy.js", import.meta.url), "utf8");
  assert.match(js, /arsvibe\.unacademy\.interest/, "interest must persist under its own key");
  assert.doesNotMatch(js, /fetch\(/, "no network call is needed to save interest");
});
