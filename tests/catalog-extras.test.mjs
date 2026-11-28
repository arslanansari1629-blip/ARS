import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { writeDoc } from "../lib/store.mjs";
import { reloadCatalogIndex, searchLocalCatalog } from "../lib/catalog.mjs";

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");

test("swept extras merge into the catalogue index and become searchable", async () => {
  await writeDoc("catalog:extras", {
    rows: [{
      id: "zzextra000000000000001", name: "ZZ Sweep Extra Batch", byName: "For Class 10th",
      slug: "zz-sweep-extra-batch", language: "English", startDate: "", endDate: "",
      feeTotal: null, price: null, type: "", image: "", subBatches: [],
    }],
    totalUpstream: 14592,
  });
  const index = await reloadCatalogIndex();
  assert.ok(index.byId.has("zzextra000000000000001"), "extra row must join the index byId map");
  const hit = await searchLocalCatalog("ZZ Sweep Extra", 10, {});
  assert.ok(hit.ok && hit.batches.some((b) => b.id === "zzextra000000000000001"), "extra row must be findable by search");
});

test("the batches handler exposes the sweep and merges upstream search hits", async () => {
  const handler = await read("api/batches.mjs");
  assert.match(handler, /syncCatalogExtras/, "sweep endpoint wiring missing");
  assert.match(handler, /earlyParams.sync/, "sweep must be reachable as ?sync=1");
  assert.match(handler, /upstreamMerged/, "search must merge upstream-only hits");
  const sync = await read("lib/catalog-sync.mjs");
  assert.match(sync, /catalog:extras/, "extras must persist in the doc store");
  assert.match(sync, /AllBatches\?page=/, "sweep must walk the live upstream pages");
});
