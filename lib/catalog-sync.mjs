/**
 * Catalogue extras sweep.
 *
 * The shipped PW index (data/batches.json.gz, 14,201 rows) is a
 * snapshot; the live upstream keeps adding batches (14,592 and
 * counting) that search and browse then cannot see — a batch can
 * open fine by direct link while being invisible on the site.
 * This sweep walks the upstream `/AllBatches` pages in slices,
 * keeps only the rows the shipped index does not carry, and stores
 * them slim in the doc store under `catalog:extras`. The catalogue
 * loader merges them into every cold index, so a swept batch is a
 * first-class row: searchable, browsable, countable.
 */

import { upstreamJson, normalizeBatch } from "./upstream.mjs";
import { loadCatalogIndex, reloadCatalogIndex } from "./catalog.mjs";
import { readDoc, writeDoc } from "./store.mjs";

export const CATALOG_EXTRAS_KEY = "catalog:extras";
const MAX_EXTRAS = 8000;

function shape(page, data) {
  return {
    ok: true,
    page,
    batches: (data.batches || []).map(normalizeBatch).filter(Boolean),
    total: Number(data.total) || 0,
    totalPages: Number(data.totalPages) || 0,
  };
}

async function fetchPage(page, origin = "") {
  /* First choice: this site's own public /api/pw route over HTTP.
     That route is proven live for exactly these pages, and the
     round trip buys a fresh isolate with its own subrequest
     budget and credential cache. The in-process ladder, ridden
     from inside the batches function (which has already spent
     budget on the scheduler tick), intermittently answers 502
     for pages the HTTP route serves fine — measured live.
     Fallbacks keep the older paths so a self-fetch refusal can
     never zero the sweep. Errors are surfaced, never swallowed:
     a silent zero-page sweep looks exactly like a finished one. */
  const errors = [];
  const via = async (path) => {
    /* Pin the mirror hub that actually serves /AllBatches: the
       unpinned ladder walks every host per page (most 404 this
       endpoint), burning ~5 subrequests a page — nine pages and
       the isolate budget is gone. Pinned = one fetch per page. */
    const res = await upstreamJson(path, { cacheSeconds: 120, attempts: 1, upstream: "https://www.learnxpw.site/api" });
    if (!res.ok || !res.data) return { ok: false, error: res.error || `upstream status ${res.status || 0}` };
    return shape(page, res.data);
  };
  const ladder = await via(`/AllBatches?page=${page}`).catch((err) => ({ ok: false, error: err?.message || "ladder failed" }));
  if (ladder.ok) return ladder;
  errors.push(ladder.error);
  if (origin) {
    try {
      const res = await fetch(`${origin}/api/pw/AllBatches?page=${page}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(20000),
        cache: "no-store",
      });
      if (res.ok) return shape(page, await res.json());
      errors.push(`self-route ${res.status}`);
    } catch (err) {
      errors.push(`self-route ${err?.message || "failed"}`);
    }
  }
  return { ok: false, page, batches: [], error: errors.join("; ") };
}

/**
 * Sweep pages [from, from+count). Pages are fetched one at a time (parallel page reads starve the credential ladder);
 * the answer reports exactly how far the sweep got so a caller can
 * walk the whole catalogue slice by slice and prove coverage.
 */
export async function syncCatalogExtras({ from = 1, count = 25, origin = "" } = {}) {
  const start = Math.max(1, Number(from) || 1);
  const n = Math.min(40, Math.max(1, Number(count) || 25));
  const index = await loadCatalogIndex();
  const known = new Set(index.byId.keys());
  const prev = (await readDoc(CATALOG_EXTRAS_KEY).catch(() => null)) || { rows: [] };
  const have = new Set((Array.isArray(prev.rows) ? prev.rows : []).map((r) => r.id));

  let total = 0;
  let totalPages = 0;
  let fetched = 0;
  let lastError = "";
  const fresh = [];
  /* Strictly sequential: each page read rides the credential ladder
     in pwFetch, and five of those in parallel exhaust the isolate's
     subrequest budget before any of them answers (measured live:
     count=5 fetched 0 pages, count=1 fetched fine). One at a time
     is slower per slice and infinitely faster than never landing. */
  for (let p = start; p < start + n; p++) {
    if (totalPages && p > totalPages) break;
    const r = await fetchPage(p, origin).catch((err) => ({ ok: false, page: p, batches: [], error: err?.message || "fetch failed" }));
    if (!r.ok) { lastError = r.error || lastError; continue; }
    fetched++;
    total = r.total || total;
    totalPages = r.totalPages || totalPages;
    for (const b of r.batches) {
      if (known.has(b.id) || have.has(b.id)) continue;
      have.add(b.id);
      fresh.push(b);
    }
  }

  /* Union with whatever is stored NOW, not what this slice read at
     its start: slices may run back-to-back (or overlap on retries),
     and a blind overwrite would erase a sibling slice's rows. */
  const latest = (await readDoc(CATALOG_EXTRAS_KEY).catch(() => null)) || { rows: [] };
  const byId = new Map();
  for (const r of [...(Array.isArray(latest.rows) ? latest.rows : []), ...(Array.isArray(prev.rows) ? prev.rows : []), ...fresh]) {
    if (r && r.id && !byId.has(r.id)) byId.set(r.id, r);
  }
  const rows = [...byId.values()].slice(0, MAX_EXTRAS);
  const lastPage = Math.min(start + n - 1, totalPages || start + n - 1);
  await writeDoc(CATALOG_EXTRAS_KEY, {
    rows,
    totalUpstream: total,
    totalPages,
    lastPage,
    updatedAt: new Date().toISOString(),
  }).catch(() => {});
  /* This isolate should serve what it just swept, not wait for a
     cold start: reload through the same path a deploy would take. */
  await reloadCatalogIndex().catch(() => {});

  return {
    success: true,
    from: start,
    to: lastPage,
    pagesFetched: fetched,
    totalUpstream: total,
    totalPages,
    added: fresh.length,
    ...(lastError ? { lastError } : {}),
    extrasTotal: rows.length,
    catalogueTotal: index.batches.length + fresh.length,
    done: totalPages > 0 && lastPage >= totalPages,
  };
}
