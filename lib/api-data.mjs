/**
 * Normalised data access for the PW catalogue.
 *
 * Every function here performs a live request against the upstream API used by
 * the ArsVibe PW site — no data is baked into this repository.
 */

import {
  upstreamJson,
  resolveAsset,
  stripHtml,
  normalizeBatch,
  UPSTREAM_BASE,
} from "./upstream.mjs";
import { localBatch, localCatalogPage, searchLocalCatalog } from "./catalog.mjs";
import { archivePointers, archiveVerdict, khazanaLibrary } from "./khazana.mjs";
import { pwHeaders } from "./pw-auth.mjs";
import { rankSigners, recordSignerResult, registerCaches, warmSignerHealth } from "./selfheal.mjs";
import { writeDoc } from "./store.mjs";
import { OWN_SIGNER_HOST, isOwnSigner, askOwnSigner, forgetOwnSignerRefusals } from "./own-signer.mjs";

/**
 * The last real playback verdict, shared across isolates via the store:
 * { ok, at, detail }. Written (throttled) by every genuine signer probe,
 * read by the Brain so its public mood reflects whether lectures play —
 * per-isolate canary memory cannot cross to the isolate serving a page.
 */
export const PLAYBACK_DOC_KEY = "arsvibe:playback";
let playbackMemo = { ok: null, wroteAt: 0 };
export async function notePlayback(ok, detail = "") {
  const now = Date.now();
  if (playbackMemo.ok === ok && now - playbackMemo.wroteAt < 10 * 60 * 1000) return;
  playbackMemo = { ok, wroteAt: now };
  // Awaited, not fire-and-forget: a Worker may end the invocation the
  // moment the response is sent, and an orphaned write never lands —
  // the Brain then keeps smiling through an outage it never heard of.
  // The throttle keeps this to one small write per state change.
  await writeDoc(PLAYBACK_DOC_KEY, {
    ok: Boolean(ok),
    at: new Date(now).toISOString(),
    detail: String(detail || "").slice(0, 200),
  }).catch(() => {});
}

/**
 * Headers for the `get-hls-key` signer relays.
 *
 * They accept the guest token either as a bearer or as a bare `token` header,
 * and answer 401 to a request that does not carry the client identity, so the
 * full PW header set is sent. Shared with `/api/pw` and `/api/sign` so all
 * three cannot drift apart.
 */
export function signerHeaders(token) {
  // No client-version override: the probe used to present as client 1.0.0
  // while every other path (sign relay, pw proxy, token probes) presents
  // the current 5.2.1 — and PW's signer refuses playlist asks from the
  // ancient client while accepting the identical ask from the current
  // one. One header set for every signer call, which is the point of
  // routing them all through pwHeaders.
  return pwHeaders(token);
}

const PAGE_LIMIT = 12;

/* ------------------------------------------------------------------ */
/* Catalogue                                                           */
/* ------------------------------------------------------------------ */

export async function fetchCatalogPage(page = 1) {
  const p = Math.max(1, Number(page) || 1);
  // The catalogue is paginated upstream; the mirror hubs simply walk the same
  // pages, which is why this is exposed as an explicit `page` parameter.
  const res = await upstreamJson(`/AllBatches?page=${p}`, { cacheSeconds: 300 });
  if (!res.ok || !res.data) {
    return { ok: false, error: res.error || "Catalogue unavailable", batches: [], page: p };
  }
  const batches = (res.data.batches || []).map(normalizeBatch).filter(Boolean);
  return {
    ok: true,
    page: res.data.currentPage || p,
    totalPages: res.data.totalPages || 1,
    total: res.data.total || batches.length,
    pageSize: res.data.pageSize || batches.length,
    batches,
    source: "pw-arsvibe",
  };
}

export async function searchCatalog(name, limit = PAGE_LIMIT) {
  const q = String(name || "").trim();
  if (!q) return { ok: true, batches: [], total: 0 };
  const res = await upstreamJson(`/searchBatch?name=${encodeURIComponent(q)}`, {
    cacheSeconds: 120,
  });
  if (!res.ok || !res.data) {
    return { ok: false, error: res.error || "Search unavailable", batches: [] };
  }
  const batches = (res.data.batches || []).map(normalizeBatch).filter(Boolean);
  return { ok: true, batches: batches.slice(0, limit), total: batches.length };
}

/* ------------------------------------------------------------------ */
/* Batch details + subjects                                            */
/* ------------------------------------------------------------------ */

export async function fetchBatch(batchId) {
  // `25000` was passed as the timeout argument; use the options object so the
  // TTL can be set too (the signature is (path, opts)).
  // 9 s, not 25: `fetchBatch` already degrades gracefully to the shipped
  // catalogue row when the detail call fails, and a batch page that shows its
  // hero (with a Retry for the subject list) after nine seconds is immeasurably
  // better than a blank page for twenty-five.
  //
  // Two spellings of the same resource. `/BatchInfo?...&Type=details` is the
  // legacy route, and it is gone: the current upstream answers it with a 404
  // (`MONGOOSE_UPGRADE_ERROR`), which used to leave every batch page showing
  // "no subjects" while the data sat one URL away. `/v3/batches/<id>/details`
  // is the route the current web client itself calls. Legacy is still tried
  // second, for the mirror hosts that never migrated.
  const legacy = await upstreamJson(
    `/BatchInfo?BatchId=${encodeURIComponent(batchId)}&Type=details`,
    { timeout: 9000, cacheSeconds: 300 }
  );
  let res = legacy;
  let d = legacy.ok && legacy.data && legacy.data.data;

  if (!d) {
    const modern = await upstreamJson(`/v3/batches/${encodeURIComponent(batchId)}/details`, {
      timeout: 9000,
      cacheSeconds: 300,
    });
    const md = modern.ok && modern.data && (modern.data.data || modern.data);
    // The v3 body carries the subject list as `subjects`; anything else is not
    // a shape this code understands, so it does not count as an answer.
    if (md && (Array.isArray(md.subjects) || md.name || md.batchName)) {
      res = modern;
      d = md;
    }
  }
  // A batch whose details carry no subject list is not necessarily empty.
  //
  // `/v3/batches/<id>/details` answers a guest for *newer* batches, but plenty of
  // real ones — every named Khazana batch among them — come back with `subjects:
  // null` or a 401. The subjects route is served one version earlier and does
  // accept a guest token: `/v1/batches/<id>/subjects` returns the same rows with
  // `subjectId` embedded. Without this fallback those batches rendered "no
  // subjects yet" while their whole subject list sat one call away.
  if (d && !(Array.isArray(d.subjects) && d.subjects.length)) {
    const subj = await upstreamJson(
      `/v1/batches/${encodeURIComponent(batchId)}/subjects?page=1&limit=50`,
      { timeout: 9000, cacheSeconds: 300 }
    );
    if (subj.ok) {
      const rows = (subj.data && (subj.data.data || subj.data)) || [];
      if (Array.isArray(rows) && rows.length) {
        // Normalise into the shape the `subjects` mapping below already reads, so
        // there is one normaliser rather than two that can drift apart.
        d.subjects = rows.map((row, i) => {
          const sid = row.subjectId || {};
          return {
            _id: row._id || sid._id || "",
            subjectId: sid._id || "",
            subject: sid.name || "Subject",
            slug: row.slug || sid.slug || "",
            lectureCount: Number(sid.totalLectures || 0),
            tagCount: Number(sid.totalChapters || 0),
            displayOrder: Number.isFinite(row.displayOrder) ? row.displayOrder : i + 1,
            imageId: sid.imageId || null,
            imageUrl: sid.imageUrl || "",
            isResources: Boolean(sid.isSpecial),
            teacherIds: Array.isArray(row.teacherIds) ? row.teacherIds : [],
            fileId: row.fileId || null,
          };
        });
      }
    }
  }

  if (!d) {
    // The detail endpoint can rate-limit a datacenter IP. A batch that is in the
    // shipped catalogue still deserves a page, so answer with the header data we
    // already have and say plainly that the subject list is unavailable.
    const local = await localBatch(batchId).catch(() => null);
    if (local) {
      return {
        ok: true,
        degraded: true,
        batch: {
          ...local,
          description: "",
          shortDescription: "",
          exam: [],
          className: "",
          sellingPrice: null,
          discount: null,
          banners: [],
          examTarget: "",
          target: "",
          isFree: !local.feeTotal,
        },
        subjects: [],
        reason: res.error || "Batch details are temporarily unavailable",
      };
    }
    return { ok: false, error: res.error || "Batch not found", status: res.status };
  }

  const subjects = (Array.isArray(d.subjects) ? d.subjects : [])
    .map((s) => ({
      id: s._id || "",
      subjectId: s.subjectId || "",
      name: (s.subject || "Subject").trim(),
      slug: s.slug || s.subjectId || "",
      lectureCount: Number(s.lectureCount || 0),
      tagCount: Number(s.tagCount || 0),
      displayOrder: Number.isFinite(s.displayOrder) ? s.displayOrder : 999,
      image: resolveAsset(s.imageId),
      isResources: Boolean(s.isResources),
      teachers: (s.teacherIds || []).map((t) => ({
        // The id travels so a contents listing — which names teachers by id
        // only — can be resolved to a person without a second request.
        id: t._id || "",
        name: [t.firstName, t.lastName].filter(Boolean).join(" "),
        image: resolveAsset(t.imageId),
        subject: t.subject || "",
        qualification: t.qualification || "",
      })),
      notesPdf: resolveAsset(s.fileId),
    }))
    .filter((s) => s.slug && s.name)
    .sort((a, b) => a.displayOrder - b.displayOrder);

  const card = d.config && d.config.card ? d.config.card : {};
  const preview = resolveAsset(d.previewImage) || d.previewImageUrl || "";

  // `/BatchInfo` does not return `feeTotal`, which made `isFree: !d.feeTotal`
  // true for every batch on the site — a ₹1,999 batch wore a "Free" pill. The
  // shipped catalogue does carry the fee, so it wins whenever upstream is
  // silent. (The header route reads the same field, so both renders agree.)
  const catalogueRow = await localBatch(batchId).catch(() => null);
  const fee = typeof d.feeTotal === "number" ? d.feeTotal : catalogueRow ? catalogueRow.feeTotal : null;
  const price = typeof fee === "number" ? fee : null;

  /* The openable Khazana list travels with the payload: it is a read of the
     catalogue this request already touched, so it costs nothing extra, and it is
     the half of the feature that works without a token. */
  const library = await khazanaBatchList();

  return {
    ok: true,
    library,
    batch: {
      id: d._id || batchId,
      name: d.name || d.batchName || "Untitled batch",
      byName: d.byName || "",
      slug: d.slug || "",
      description: stripHtml(d.description),
      shortDescription: stripHtml(d.shortDescription),
      language: d.language || "",
      startDate: d.startDate || "",
      endDate: d.endDate || "",
      exam: Array.isArray(d.exam) ? d.exam : [],
      className: typeof d.class === "string" ? d.class : "",
      price,
      sellingPrice:
        d.config && typeof d.config.sellingPrice === "number" ? d.config.sellingPrice : null,
      discount: d.config && typeof d.config.discount === "number" ? d.config.discount : null,
      image: preview,
      banners: (card.files || []).map((f) => f && f.url).filter(Boolean),
      examTarget: card.examTarget || "",
      target: card.target || "",
      isFree: !price,
      /* Khazana: PW's archive of older lecture sets, bundled inside newer batches.
         The pointer is always here when the batch has one; the *content* is paid
         and refused to a guest token, so this reports the pointer and lets the
         khazana reader decide what can be said about it. Reading it eagerly on
         every batch page would spend a request per visit on an answer that is
         almost always "no". */
      khazana: (({ khazana, pitara }) => ({
        programId: khazana,
        pitaraProgramId: pitara,
        ...archiveVerdict({ state: khazana ? "known" : "none", programId: khazana }),
      }))(archivePointers(d)),
    },
    subjects,
  };
}

/**
 * Every Khazana batch that can be opened, from the shipped catalogue.
 *
 * Derived at request time so it cannot go stale, and never allowed to fail the
 * request it rides on: a batch page without the list is a batch page, but a batch
 * page that 500s because the catalogue hiccuped is not.
 */
export async function khazanaBatchList(limit = 12) {
  try {
    const page = await localCatalogPage(1, 100);
    if (page && Array.isArray(page.batches) && page.batches.length) {
      const fromPage = khazanaLibrary(page.batches, limit);
      if (fromPage.length) return fromPage;
    }
  } catch {
    /* fall through to the search index */
  }
  try {
    const found = await searchLocalCatalog("khazana", 40);
    return khazanaLibrary(found && found.batches, limit);
  } catch {
    return [];
  }
}

/**
 * The batch hero, from the shipped catalogue only.
 *
 * `/BatchInfo` is the slow call: a cold datacenter IP can wait seconds for it,
 * and the batch page used to paint nothing at all until it answered. The
 * catalogue row already carries the name, faculty line, language, dates, price
 * and cover image — everything the hero shows — so the page asks for that
 * first (one indexed lookup, tens of milliseconds) and lets the subject list
 * arrive separately. `subjects` is `null` rather than `[]` so the client can
 * tell "not asked yet" apart from "there are none".
 */
export async function fetchBatchHeader(batchId) {
  const local = await localBatch(batchId).catch(() => null);
  if (!local) return null;
  // The Khazana list rides on the header call as well as the full one. The tab is
  // drawn from whichever payload arrived first, and the header call is the one
  // that usually wins — so leaving it out here would have made the tab's best
  // content depend on the slowest request on the page.
  const library = await khazanaBatchList();
  return {
    ok: true,
    header: true,
    library,
    batch: {
      ...local,
      description: "",
      shortDescription: "",
      exam: [],
      className: "",
      sellingPrice: null,
      discount: null,
      banners: [],
      examTarget: "",
      target: "",
      isFree: !local.feeTotal,
    },
    subjects: null,
  };
}

/* ------------------------------------------------------------------ */
/* Chapters                                                            */
/* ------------------------------------------------------------------ */

/**
 * Turn an upstream error string into something a student can act on.
 *
 * "upstream 401; upstream 404" is accurate and useless: it describes two failed
 * requests rather than the one fact that matters — the PW API now answers the
 * content listings only for a signed-in account, so the catalogue is browsable
 * but the lectures under it are not. Saying that plainly is better than a
 * generic failure, and it stops the emptiness reading as a bug in this site.
 */
function explainUpstream(error) {
  if (/\b401\b|\b403\b|unauthoris|unauthoriz/i.test(error)) {
    return "Physics Wallah is not serving this content to guest sessions right now. The catalogue and batch pages still work; the lectures under a chapter need a signed-in PW account, which this site does not have.";
  }
  if (/\b404\b/.test(error)) {
    return "Physics Wallah no longer serves this section at the address the catalogue points to.";
  }
  // A 5xx or a timeout used to be passed through verbatim, so the chapter page
  // rendered "fetch failed" and "upstream 502; upstream 502" to a student. That
  // is a machine's words for a transient outage: say what happened and that it
  // is worth retrying, in the same breath as the fact that the chapter exists.
  if (/\b50[0-9]\b|\b429\b|timeout|timed out|fetch failed|ECONNRESET|ETIMEDOUT|non-JSON/i.test(error)) {
    return "Physics Wallah did not answer for this chapter just now. The chapter and its lectures still exist — this is their server, not this site — so reload in a minute.";
  }
  return error;
}

const SUBJECT_ID_RE = /^[0-9a-f]{24}$/i;
const subjectRefCache = new Map();

function subjectIdString(value) {
  if (!value) return "";
  if (typeof value === "object") return String(value._id || value.id || "");
  return String(value);
}

/**
 * PW has two different subject identifiers:
 *
 * - the batch-subject document id (`subjects[].id`), used by the v2
 *   `/batches/<batch>/subject/<id>/...` routes;
 * - the generic PW subject id (`subjects[].subjectId`), used by the legacy
 *   `SubjectId=` routes.
 *
 * Public links carry a slug, not either id. Resolve that slug through the
 * batch payload instead of sending it to an endpoint that expects an id. The
 * small cache also keeps a chapter page's videos/notes/DPP reads from each
 * walking the batch payload again.
 */
async function resolveSubjectRefs(batchId, subjectRef) {
  const asked = String(subjectRef || "").trim();
  if (SUBJECT_ID_RE.test(asked)) return { batchSubjectId: asked, subjectId: asked };

  const key = `${batchId}:${asked}`;
  const cached = subjectRefCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  let refs = { batchSubjectId: asked, subjectId: asked };
  try {
    const info = await fetchBatch(batchId);
    const match = (info?.subjects || []).find((s) => {
      const genericId = subjectIdString(s.subjectId);
      return [s.slug, s.id, genericId, s.subjectId && s.subjectId.slug].filter(Boolean).includes(asked);
    });
    if (match) {
      const batchSubjectId = subjectIdString(match.id) || subjectIdString(match.subjectId) || asked;
      const subjectId = subjectIdString(match.subjectId) || batchSubjectId;
      refs = { batchSubjectId, subjectId };
      subjectRefCache.set(key, { value: refs, expires: Date.now() + 5 * 60 * 1000 });
    }
  } catch {
    // Let the upstream attempt below handle an unavailable batch payload. A
    // mirror may still accept the original reference; failing here would hide
    // that fallback merely because the metadata call was slow.
  }
  return refs;
}

export async function fetchChapters(batchId, subjectSlug, maxPages = 40) {
  const refs = await resolveSubjectRefs(batchId, subjectSlug);
  const all = [];
  const seen = new Set();
  // PW's guest-readable chapter listing is the v1 `/topics` route. The v2
  // spelling and the legacy `SubjectInfo` route currently answer 404 for the
  // same batch/subject, which left the subject page on its loading skeleton.
  // Keep the other generations as fallbacks for mirrors, but never mix route
  // generations during a paginated walk: page 1 owns the walk.
  let route = "v1";
  const v1 = (page) =>
    `/v1/batches/${encodeURIComponent(batchId)}/subject/${encodeURIComponent(
      refs.batchSubjectId
    )}/topics?page=${page}`;
  const v2 = (page) =>
    `/v2/batches/${encodeURIComponent(batchId)}/subject/${encodeURIComponent(
      refs.batchSubjectId
    )}/topics?page=${page}`;
  const legacy = (page) =>
    `/SubjectInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(
      refs.subjectId
    )}&page=${page}`;
  const routes = { v1, v2, legacy };
  for (let page = 1; page <= maxPages; page++) {
    let res;
    if (page === 1) {
      // Try every generation on page 1, in order. A single fallback was not
      // enough when v1 and v2 were both retired but SubjectInfo still worked
      // on a mirror.
      for (const candidate of ["v1", "v2", "legacy"]) {
        route = candidate;
        res = await upstreamJson(routes[route](page), {
          cacheSeconds: 300,
          timeout: 20000,
          attempts: 1,
        });
        if (res.ok) break;
      }
    } else {
      res = await upstreamJson(routes[route](page), {
        cacheSeconds: 300,
        timeout: 20000,
        attempts: 1,
      });
    }
    if (!res.ok) {
      if (page === 1) {
        return {
          ok: false,
          error: explainUpstream(res.error || "Chapters unavailable"),
          auth: /\b401\b|\b403\b|unauthoris|unauthoriz/i.test(res.error || ""),
          chapters: [],
        };
      }
      break;
    }
    const arr = res.data && Array.isArray(res.data.data) ? res.data.data : [];
    if (!arr.length) break;
    // A page that brings no *new* chapters ends the walk too: some gateways
    // answer every page with page one, and without this the same chapters
    // would be collected forty times over.
    let fresh = 0;
    for (const c of arr) {
      if (c?._id && seen.has(c._id)) continue;
      if (c?._id) seen.add(c._id);
      fresh += 1;
      all.push({
        id: c._id,
        name: (c.name || "Chapter").trim(),
        videos: Math.max(Number(c.videos || 0), Number(c.lectureVideos || 0)),
        notes: Number(c.notes || 0),
        exercises: Number(c.exercises || 0),
        displayOrder: Number.isFinite(c.displayOrder) ? c.displayOrder : 999,
        type: c.type || "",
      });
    }
    // Only an *empty* (or fully repeated) page ends the walk. The old
    // "short page means last page" rule assumed PW's page size was 20;
    // where it is 10, every subject with more than ten chapters silently
    // lost the rest — whole chapters of lectures and DPPs missing on
    // exactly the big batches.
    if (!fresh) break;
  }
  all.sort((a, b) => a.displayOrder - b.displayOrder);
  return { ok: true, chapters: all };
}

/* ------------------------------------------------------------------ */
/* Chapter contents (lectures / notes / DPPs)                          */
/* ------------------------------------------------------------------ */

const CONTENT_TYPES = new Set(["videos", "notes", "DppNotes", "DppVideos"]);

function attachmentUrl(att) {
  if (!att) return "";
  const base = (att.baseUrl || "https://static.pw.live/").replace(/\/+$/, "");
  if (att.key) return `${base}/${String(att.key).replace(/^\/+/, "")}`;
  if (att.baseUrl && /\.pdf($|\?)/i.test(att.baseUrl)) return att.baseUrl;
  return "";
}

function mapVideo(item) {
  const vd = item.videoDetails || {};
  return {
    id: item._id,
    kind: "video",
    title: (vd.name || item.topic || "Lecture").trim(),
    topic: (item.topic || "").trim(),
    thumbnail: vd.image || "",
    duration: vd.duration || "",
    date: item.startTime || item.date || "",
    status: vd.status || item.status || "",
    lectureType: item.lectureType || "",
    urlType: (item.urlType || "").toLowerCase(),
    videoId: vd.videoUrl || item.url || "",
    drm: Boolean(vd.drmProtected),
    types: vd.types || [],
  };
}

/**
 * Collect the PDF attachment descriptors of a schedule item.
 *
 * PW publishes the class notes / DPP file as an attachment whose `key` is
 * usually empty in list responses. The real storage key is only returned by
 * `GetPdf`, so attachments without a resolvable URL are kept with their
 * pdfId + attachmentId and resolved later (see `resolvePendingDocs`).
 */
function mapDoc(item, type) {
  const docs = [];
  const push = (hw) => {
    for (const att of hw.attachmentIds || []) {
      const url = attachmentUrl(att);
      docs.push({
        id: att._id || hw._id,
        name: (att.name || hw.topic || "Document").trim(),
        topic: (hw.topic || "").trim(),
        note: hw.note || "",
        url,
        size: att.size || 0,
        pdfId: item._id,
        attachmentId: att._id || "",
      });
    }
    if (hw.note && !(hw.attachmentIds || []).length && hw.noteUrl) {
      docs.push({ id: hw._id, name: hw.topic || "Document", url: hw.noteUrl, topic: hw.topic || "" });
    }
  };

  for (const hw of item.homeworkIds || []) push(hw);
  if (item.dpp && Array.isArray(item.dpp.homeworkIds)) item.dpp.homeworkIds.forEach(push);

  // A pure-PDF "schedule" (notes tab) often carries attachments at the top level
  if (!docs.length && Array.isArray(item.attachmentIds)) {
    push({ _id: item._id, topic: item.topic, note: "", attachmentIds: item.attachmentIds });
  }

  const label = (docs[0] && docs[0].topic) || (docs[0] && docs[0].name) || (item.topic || "Document");
  return {
    id: item._id,
    kind: type === "DppNotes" ? "dpp" : "notes",
    title: label.trim(),
    date: item.startTime || item.date || "",
    docs,
  };
}

/**
 * Cache of `attachmentId -> signed-ish PDF url`, kept warm across requests.
 *
 * Only *successes* belong here. A successful GetPdf answer points at a CDN
 * object that does not move, so it is worth keeping for the life of the lambda.
 * A failure does not: GetPdf is rate-limited, so "throttled once" is the normal
 * case under load, and storing that as `undefined` made the doc look permanently
 * unresolvable — a whole Notes tab stayed empty until the process recycled.
 * Failures are deliberately not cached, so the next request tries again.
 */
const pdfUrlCache = new Map();

/** Give up on a docs lookup storm rather than hanging the whole tab. */
const DOC_LOOKUP_BUDGET_MS = 12000;

/**
 * Fill in `doc.url` for attachments that arrived without a storage key by
 * asking `GetPdf` for each one. Runs in parallel with a small concurrency cap
 * so a 20-item page resolves in a single round trip's worth of latency.
 */
async function resolvePendingDocs(docs, batchId, subjectSlug) {
  const pending = docs.filter((d) => !d.url && d.pdfId && d.attachmentId);
  const report = { needed: pending.length, failed: 0, firstError: "" };
  if (!pending.length) return report;

  // The API rate-limits a burst. Asking for eight attachments at once across a
  // twenty-item page turned every lookup into a failure — a whole notes tab came
  // back empty — while a single lookup answered instantly. Three at a time is
  // still fast enough for a page and stays under the limit.
  const CONCURRENCY = 3;
  // A long chapter (up to 120 entries across six pages) is 40 sequential
  // GET rounds at three-at-a-time. Against a throttled or slow upstream that is
  // minutes inside one request, and the function is killed before it answers —
  // the tab does not render *empty*, it does not render at all. Bound the work:
  // whatever resolved is returned, the rest is reported honestly as `skipped`.
  const deadline = Date.now() + DOC_LOOKUP_BUDGET_MS;
  let cursor = 0;
  let skipped = 0;
  async function worker() {
    while (cursor < pending.length) {
      if (Date.now() > deadline) {
        skipped += pending.length - cursor;
        return;
      }
      const doc = pending[cursor++];
      const key = `${doc.pdfId}:${doc.attachmentId}`;
      const known = pdfUrlCache.get(key);
      if (known) {
        doc.url = known;
        continue;
      }
      const res = await resolvePdfUrl(batchId, subjectSlug, doc.pdfId, doc.attachmentId);
      if (res.url) {
        doc.url = res.url;
        pdfUrlCache.set(key, res.url);
      } else {
        report.failed++;
        if (!report.firstError) report.firstError = res.error || "no url returned";
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, worker));
  if (skipped) report.skipped = skipped;
  return report;
}

/** Content types that the subject listing can filter by chapter (`tag`). */
const CHAPTER_CONTENT_TYPES = new Set(["videos", "notes", "DppNotes", "DppVideos", "exercises"]);

export async function fetchChapterContents(
  batchId,
  subjectSlug,
  topicId,
  contentType = "videos",
  maxPages = 6
) {
  const refs = await resolveSubjectRefs(batchId, subjectSlug);
  if (!CONTENT_TYPES.has(contentType)) {
    return { ok: false, error: "Invalid contentType", items: [] };
  }

  // The API moved on from the legacy `/TopicInfo?...&TopicId=` listing, which now
  // answers 404. What the current deployment serves — and what the site itself
  // renders — is the subject contents listing filtered by `tag` (the chapter id).
  // Ask for that first and fall back to the legacy spelling for mirrors that
  // still have it, so a chapter either lists fully or explains why it did not.
  const tag = CHAPTER_CONTENT_TYPES.has(contentType) ? `&tag=${encodeURIComponent(topicId)}` : "";
  const modern = (page) =>
    `/v2/batches/${encodeURIComponent(batchId)}/subject/${encodeURIComponent(
      refs.batchSubjectId
    )}/contents?page=${page}&contentType=${encodeURIComponent(contentType)}${tag}`;
  const legacy = (page) =>
    `/TopicInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(
      refs.subjectId
    )}&TopicId=${encodeURIComponent(topicId)}&ContentType=${contentType}&page=${page}`;

  const items = [];
  const seenItems = new Set();
  let route = modern;
  let firstError = "";
  for (let page = 1; page <= maxPages; page++) {
    let res = await upstreamJson(route(page), { cacheSeconds: 180, timeout: 20000 });
    if (!res.ok && route === modern) {
      // One retry on the other generation of the route, then give up on the
      // chapter rather than silently returning an empty list.
      firstError = res.error || `status ${res.status}`;
      route = legacy;
      res = await upstreamJson(route(page), { cacheSeconds: 180, timeout: 20000 });
    }
    if (!res.ok) {
      if (page === 1) {
        const combined = firstError
          ? `${firstError}; ${res.error || `status ${res.status}`}`
          : res.error || "Contents unavailable";
        return {
          ok: false,
          error: explainUpstream(combined),
          // `auth` lets a caller distinguish "the upstream will not serve this
          // to a guest" from "this chapter is genuinely empty". The two used to
          // look identical on screen.
          auth: /\b401\b|\b403\b|unauthoris|unauthoriz/i.test(combined),
          items: [],
          contentType,
        };
      }
      break;
    }
    // Two upstream generations answered here during the audit: one wraps the
    // rows once (`res.data.data`) and one twice (`res.data.data.data`, which is
    // what the fixture and PW's own `/v2/...contents` route send). Reading only
    // the first spelling silently produced an empty chapter for the other.
    const arr =
      res.data && Array.isArray(res.data.data)
        ? res.data.data
        : res.data && Array.isArray(res.data.data?.data)
          ? res.data.data.data
          : [];
    if (!arr.length) break;
    // Same lesson as the chapter walk: a "short page" is not necessarily
    // the last page (the page size is the upstream's choice, not ours),
    // but a page with no *new* items always is — some gateways answer
    // every page with page one. Dedupe by id and stop when nothing fresh
    // arrives, so neither truncation nor duplication can happen.
    let fresh = 0;
    for (const item of arr) {
      if (item?._id && seenItems.has(item._id)) continue;
      if (item?._id) seenItems.add(item._id);
      fresh += 1;
      // The subject listing returns every item type; a topic page must only show
      // the kind that was asked for.
      if (contentType === "videos" || contentType === "DppVideos") {
        if (item.isVideoLecture === false || (item.videoDetails && item.docs && !item.videoDetails._id)) continue;
        items.push(mapVideo(item));
      } else {
        items.push(mapDoc(item, contentType));
      }
    }
    if (!fresh) break;
  }

  // newest first — matches how the source lists lectures
  if (contentType === "videos" || contentType === "DppVideos") {
    items.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  } else {
    // notes/DPP attachments arrive without a storage key — resolve them
    const docs = items.flatMap((it) => it.docs || []);
    const lookup = await resolvePendingDocs(docs, batchId, refs.subjectId);
    // drop entries whose every attachment failed to resolve
    items.forEach((it) => {
      it.docs = (it.docs || []).filter((d) => d.url);
    });
    // Keep the counts in the answer: "the notes tab is empty" is otherwise
    // indistinguishable from "the listing had no attachments" and
    // "the attachment lookup failed", and those need different fixes.
    return {
      ok: true,
      items,
      contentType,
      diagnostics: { listed: items.length, attachments: docs.length, ...lookup },
    };
  }
  return { ok: true, items, contentType };
}

/* ------------------------------------------------------------------ */
/* Announcements                                                       */
/* ------------------------------------------------------------------ */

export async function fetchAnnouncements(batchId, page = 1) {
  const res = await upstreamJson(
    `/BatchInfo?BatchId=${encodeURIComponent(batchId)}&Type=announcement&page=${Math.max(
      1,
      Number(page) || 1
    )}`,
    20000
  );
  if (!res.ok) return { ok: false, error: res.error || "Announcements unavailable", items: [] };
  const arr = res.data && Array.isArray(res.data.data) ? res.data.data : [];
  const items = arr.map((a) => {
    const by = a.createdBy || {};
    return {
      id: a._id,
      heading: (a.heading || a.announcement || "Update").trim(),
      message: (a.announcement || "").trim(),
      type: a.type || "",
      useCase: a.announcementUseCase || "",
      createdAt: a.scheduleTime || a.createdAt || "",
      author: [by.firstName, by.lastName].filter(Boolean).join(" ") || "PW Team",
      attachment: a.attachment
        ? {
            name: a.attachment.name || "Attachment",
            url: resolveAsset(a.attachment),
          }
        : null,
    };
  });
  return { ok: true, items };
}

/* ------------------------------------------------------------------ */
/* Schedule detail (notes / DPP links for one lecture)                 */
/* ------------------------------------------------------------------ */

export async function fetchSchedule(batchId, subjectSlug, contentId) {
  const refs = await resolveSubjectRefs(batchId, subjectSlug);
  // Two generations of the same route, and they do not carry the same fields.
  //
  //   /v1/batches/<b>/subject/<s>/schedule/<id>/schedule-details
  //       → current shape, homework, tags … but videoDetails.videoUrl is empty
  //   /Schedule?BatchId=…&SubjectId=…&ContentId=…
  //       → 404 on api.penpencil.co, and on the vidcloud mirror it returns the
  //         real videoDetails.videoUrl (a signed CloudFront master.mpd)
  //
  // Taking the "modern" one first silently dropped the stream URL and made every
  // lecture look unpublished, so ask both and prefer whichever actually carries a
  // stream. The other one still supplies metadata when a video is missing.
  const pick0 = (res) => (res && res.ok && res.data && res.data.data) || null;
  const modern = `/v1/batches/${encodeURIComponent(batchId)}/subject/${encodeURIComponent(
    refs.batchSubjectId
  )}/schedule/${encodeURIComponent(contentId)}/schedule-details`;
  const legacy = `/Schedule?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(
    refs.subjectId
  )}&ContentId=${encodeURIComponent(contentId)}`;

  // Mirror first: the learnxpw backend serves this exact legacy
  // spelling — stream address included — in about a second, while
  // the unpinned walk visits five hosts per spelling and, on a day
  // when those hosts time out instead of refusing, spent *minutes*
  // here (25 s timeouts x host walks x both spellings) before the
  // signer probe even started. That was the whole "lectures never
  // play" wait. One pinned ask, then the patient walk only if the
  // mirror had nothing.
  const mirrorLegacy = await upstreamJson(legacy, {
    timeout: 9000,
    attempts: 1,
    upstream: "https://www.learnxpw.site/api",
  }).catch(() => null);

  // One attempt each: this function has its own patient retry below,
  // and upstreamJson's default second attempt re-walks every host —
  // the schedule read was spending ~25 subrequests before the signer
  // probe even started, which is what starved it.
  let modernRes;
  let legacyRes;
  if (pick0(mirrorLegacy)) {
    legacyRes = mirrorLegacy;
    modernRes = { ok: false, status: 0, data: null, error: "skipped: mirror carries the schedule" };
  } else {
    [modernRes, legacyRes] = await Promise.all([
      upstreamJson(modern, { timeout: 9000, attempts: 1 }),
      upstreamJson(legacy, { timeout: 9000, attempts: 1 }),
    ]);
  }
  // One patient retry when neither generation answered: the mirrors refuse
  // in bursts (a schedule that 401s this second answers the next — Nov 12
  // of the Brahmastra Hindi subject did exactly this while its neighbours
  // answered), and a lecture page has no cheaper recovery than asking
  // again once. Failures are never cached upstream, so the retry is real.
  if (!pick0(modernRes) && !pick0(legacyRes)) {
    await new Promise((r) => setTimeout(r, 700));
    // Retry the legacy spelling only: it is the one that carries the
    // stream address, and re-asking both spellings doubles the cost
    // of the commonest failure (every host refusing in a burst) —
    // subrequests the signer probe then does not have.
    legacyRes = await upstreamJson(legacy, { timeout: 9000, attempts: 1 });
  }

  const pick = (res) => (res && res.ok && res.data && res.data.data) || null;
  // A third spelling: the bare schedule route. It populates fields its
  // siblings strip (attachment keys arrive filled there while
  // schedule-details leaves them blank), so it is a merge donor too.
  // But it is a full credential sweep of its own, and when a sibling
  // already carries the stream the donor's only gift would be
  // attachment keys the notes routes can fetch for themselves — while
  // its cost is taken from the signer probe that has not run yet.
  // Ask it only when the stream is still missing.
  const streamOfEarly = (d) =>
    (d && d.videoDetails && (d.videoDetails.videoUrl || d.videoDetails.hls_url)) ||
    (d && (d.url || d.newCdnLink || d.ytStreamUrl)) ||
    "";
  const early = [pick(legacyRes), pick(modernRes)].filter(Boolean);
  const bareRes = early.some((d) => streamOfEarly(d))
    ? { ok: false, status: 0, data: null, error: "skipped: a sibling carries the stream" }
    : await upstreamJson(
        `/v1/batches/${encodeURIComponent(batchId)}/subject/${encodeURIComponent(
          refs.batchSubjectId
        )}/schedule/${encodeURIComponent(contentId)}`,
        { timeout: 9000, attempts: 1 }
      );
  const candidates = [pick(legacyRes), pick(modernRes), pick(bareRes)].filter(Boolean);
  const streamOf = (d) =>
    (d.videoDetails && (d.videoDetails.videoUrl || d.videoDetails.hls_url)) ||
    d.url ||
    d.newCdnLink ||
    d.ytStreamUrl ||
    "";
  const hasStream = (d) => Boolean(streamOf(d));

  let res = legacyRes;
  let d = candidates[0] || null;
  if (d && !hasStream(d)) {
    // Merge, don't pick: the generations strip different fields, so the
    // stream address may exist on a sibling record even when the primary
    // one is blank. First non-empty value wins per field.
    const donor = candidates.find((c) => hasStream(c));
    if (donor) {
      d = {
        ...d,
        url: d.url || donor.url || "",
        newCdnLink: d.newCdnLink || donor.newCdnLink || "",
        ytStreamUrl: d.ytStreamUrl || donor.ytStreamUrl || "",
        videoDetails: {
          ...(donor.videoDetails || {}),
          ...(d.videoDetails || {}),
          videoUrl: streamOf(d) || streamOf(donor),
        },
      };
    }
  }
  if (!d) {
    const why = [modernRes, legacyRes]
      .map((r) => (r.ok ? "" : r.error || `status ${r.status}`))
      .filter(Boolean)
      .join("; ");
    return { ok: false, error: why || "Lecture not found", status: res.status || 0 };
  }

  // Still no stream: the default sweep returns the first host that
  // answers at all, and a stripped 200 from one mirror shadows a fuller
  // record on another. Ask the remaining PW hosts pinned, one by one,
  // and merge anything that carries an address.
  if (d && !hasStream(d)) {
    const { UPSTREAMS } = await import("./pw-proxy.mjs").catch(() => ({ UPSTREAMS: [] }));
    // Two extra hosts at most: each pinned ask is a full credential sweep
    // underneath, and the signer probe still needs most of the
    // invocation's subrequest budget after this.
    for (const host of (UPSTREAMS || []).slice(0, 2)) {
      if (hasStream(d)) break;
      const pinned = await upstreamJson(modern, { timeout: 15000, upstream: host }).catch(() => null);
      const rec = pinned && pinned.ok && pinned.data && pinned.data.data;
      if (rec && hasStream(rec)) {
        d = {
          ...d,
          url: d.url || rec.url || "",
          newCdnLink: d.newCdnLink || rec.newCdnLink || "",
          ytStreamUrl: d.ytStreamUrl || rec.ytStreamUrl || "",
          videoDetails: {
            ...(rec.videoDetails || {}),
            ...(d.videoDetails || {}),
            videoUrl: streamOf(d) || streamOf(rec),
          },
        };
      }
    }
  }

  // No stream on either schedule generation: ask the subject contents
  // listing before giving up. The two surfaces are populated by different
  // pipelines — a recorded lecture's contents row carries its CDN URL
  // while its schedule record is still blank (and the reverse happens
  // too) — so a lecture is only "unpublished" when both agree it is.
  if (!hasStream(d)) {
    try {
      const tag = d.chapterId || (Array.isArray(d.tagIds) ? d.tagIds[0] : "") || "";
      const list = await upstreamJson(
        `/v2/batches/${encodeURIComponent(batchId)}/subject/${encodeURIComponent(
          refs.batchSubjectId
        )}/contents?page=1&contentType=videos${tag ? `&tag=${encodeURIComponent(tag)}` : ""}`,
        { timeout: 20000, cacheSeconds: 120 }
      );
      const rows =
        list.ok && list.data && Array.isArray(list.data.data)
          ? list.data.data
          : list.ok && list.data && Array.isArray(list.data.data?.data)
            ? list.data.data.data
            : [];
      const row = rows.find((r) => r && r._id === contentId);
      const rowUrl =
        (row &&
          (row.url ||
            row.ytStreamUrl ||
            (row.videoDetails && (row.videoDetails.videoUrl || row.videoDetails.hls_url)))) ||
        "";
      if (rowUrl) {
        d = {
          ...d,
          url: rowUrl,
          videoDetails: { ...(d.videoDetails || {}), ...((row && row.videoDetails) || {}), videoUrl: rowUrl },
        };
      }
    } catch {
      /* the schedule's own answer stands */
    }
  }

  const docs = [];
  const seen = new Set();
  const pending = [];
  const push = (hw) => {
    for (const att of hw.attachmentIds || []) {
      const url = attachmentUrl(att);
      if (url) {
        if (seen.has(url)) continue;
        seen.add(url);
      }
      const doc = {
        id: att._id || hw._id,
        name: (att.name || hw.topic || "Document").trim(),
        topic: (hw.topic || "").trim(),
        note: hw.note || "",
        url: url || "",
        pdfId: d._id,
        attachmentId: att._id || "",
        attachment: att,
      };
      docs.push(doc);
      if (!url) pending.push(doc);
    }
  };
  for (const hw of d.homeworkIds || []) push(hw);
  if (d.dpp && Array.isArray(d.dpp.homeworkIds)) d.dpp.homeworkIds.forEach(push);

  // attachments without a storage key need a GetPdf round trip
  for (const doc of pending) {
    const url =
      (await resolvePdfUrl(batchId, subjectSlug, doc.pdfId, doc.attachmentId)).url ||
      attachmentUrl(doc.attachment);
    if (url && !seen.has(url)) seen.add(url);
    doc.url = url;
  }
  // drop the raw upstream attachment and any doc that never resolved
  for (let i = docs.length - 1; i >= 0; i--) {
    delete docs[i].attachment;
    if (!docs[i].url) docs.splice(i, 1);
  }

  const vd = d.videoDetails || {};
  return {
    ok: true,
    lecture: {
      id: d._id || contentId,
      title: (vd.name || d.topic || "Lecture").trim(),
      description: stripHtml(vd.description),
      duration: vd.duration || "",
      thumbnail: vd.image || "",
      urlType: (d.urlType || "").toLowerCase(),
      // Every field PW has ever put a stream address in. Recorded lectures
      // use videoUrl; a class that is live *right now* carries its address
      // in hls_url / newCdnLink / ytStreamUrl instead, and reading only
      // videoUrl made live classes look unpublished while they were on.
      videoUrl: vd.videoUrl || d.url || vd.hls_url || d.newCdnLink || d.ytStreamUrl || vd.ytStreamUrl || "",
      classStatus: d.status || "",
      end: d.endTime || "",
      // Where a live-to-VOD recording would live if the signer knows it:
      // PW leaves videoUrl blank for those until its pipeline attaches a
      // CDN URL, but the signer folder is keyed by one of these ids in
      // the batches where the upload lands early. The stream route hunts
      // them (bounded, anchor-first) before calling a lecture unpublished.
      findKey: vd.findKey || "",
      videoId: vd._id || vd.id || "",
      dRoomId: d.dRoomId || "",
      videoStatus: vd.status || d.status || "",
      isVideoLecture: d.isVideoLecture !== false,
      drm: Boolean(vd.drmProtected || d.isDrmEnabled),
      date: d.startTime || d.date || "",
      topicInfo: (d.topicData || "").trim(),
      tags: Array.isArray(d.tags) ? d.tags : [],
    },
    docs,
  };
}

/* ------------------------------------------------------------------ */
/* PDF resolution                                                      */
/* ------------------------------------------------------------------ */

export async function resolvePdfUrl(batchId, subjectSlug, pdfId, attachmentId) {
  const refs = await resolveSubjectRefs(batchId, subjectSlug);
  const res = await upstreamJson(
    `/GetPdf?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(
      refs.subjectId
    )}&PdfId=${encodeURIComponent(pdfId)}&AttachmentId=${encodeURIComponent(attachmentId)}`,
    { timeout: 20000 }
  );
  const d = res.ok && res.data && res.data.data;
  if (!d) return { url: "", error: res.error || "GetPdf returned nothing" };
  const url = attachmentUrl(d);
  return { url, error: url ? "" : "GetPdf returned no storage key" };
}

/* ------------------------------------------------------------------ */
/* Stream resolution                                                   */
/* ------------------------------------------------------------------ */

/**
 * Public relays that return a freshly signed file for a PW video folder:
 *   key=720/main.m3u8 → signed HLS media playlist
 *   key=enc.key       → the 16-byte AES-128 key
 *   key=720/000.ts    → a signed (still encrypted) media segment
 *
 * They are tried in order because availability changes over time.
 */
const SIGNER_HOSTS = [
  // Our own signer first when configured (see lib/sign.mjs): third-party
  // relays are a fallback now, not the only path to a playable lecture.
  ...(process.env.ARS_SIGNER_URL
    ? [`${String(process.env.ARS_SIGNER_URL).replace(/\/+$/, "")}/api/v1/videos/get-hls-key`]
    : []),
  // Our own signer, on Cloudflare (lib/own-signer.mjs — runs inside
  // this very Worker and presents our credential to PW's official API
  // directly). It replaced the Vercel lane, whose 402 fair-use wall
  // took every lecture down: no third-party quota stands between this
  // lane and PW any more. The sentinel host is never fetched — `ask`
  // recognises it and calls the signer in process. (Same lane, same
  // position, in lib/sign.mjs.)
  OWN_SIGNER_HOST,
  "https://vidcloud.eu.org/api/v1/videos/get-hls-key",
  // learnxpw's backend signs with its own credential (its site plays
  // with no login) — a lane that can still mint when the partner
  // relays bot-block this egress. Second only to vidcloud, whose fast
  // refusal costs little; the opening wave must never open on a host
  // that might be wedged. (Same lane in lib/sign.mjs.)
  "https://www.learnxpw.site/api/v1/videos/get-hls-key",
  "https://api.studyspark.study/api/penpencil/v1/videos/get-hls-key",
  "https://proxy.streamvideo.co.in/api/v1/videos/get-hls-key",
  // PW's own API is the fallback of last resort: the partner relays are
  // third-party workers with their own quotas (vidcloud has answered
  // Cloudflare 1027 — plan limit — for hours at a time), while the official
  // hosts answer for the anonymous credential directly.
  "https://api.penpencil.xyz/v1/videos/get-hls-key",
  "https://api.penpencil.co/v1/videos/get-hls-key",
  // Public-egress proxy lanes, last (same templates as lib/sign.mjs):
  // when every direct relay bot-blocks this egress, the same asks can
  // still leave through public proxies whose IPs are not blocked. A
  // proxy 404 is re-labelled 502 in `askSigner` — it means the proxy
  // could not fetch, never that the lecture is unpublished.
  "https://api.allorigins.win/raw?url=https%3A%2F%2Fvidcloud.eu.org%2Fapi%2Fv1%2Fvideos%2Fget-hls-key%3FvideoKey%3D{videoKey}%26key%3D{key}%26authorization%3D{auth}",
  "https://api.codetabs.com/v1/proxy?quest=https://vidcloud.eu.org/api/v1/videos/get-hls-key%3FvideoKey%3D{videoKey}%26key%3D{key}%26authorization%3D{auth}",
  "https://api.allorigins.win/raw?url=https%3A%2F%2Fapi.penpencil.co%2Fv1%2Fvideos%2Fget-hls-key%3FvideoKey%3D{videoKey}%26key%3D{key}%26authorization%3D{auth}",
  // Only an explicit absolute base can serve as a signer; the default in-process
  // dispatcher is not a URL, and interpolating it produced "pw/v1/videos/…".
  ...(UPSTREAM_BASE.startsWith("http") ? [`${UPSTREAM_BASE}/v1/videos/get-hls-key`] : []),
];

/** Renditions to try, best first. Not every video has a 720p stream. */
const HLS_QUALITIES = ["1080", "720", "480", "360", "240"];

/**
 * Announce the renditions that exist as a real HLS master playlist.
 *
 * The signing relay stores one rendition per video, not a master playlist —
 * asking it for `master.m3u8` is a 404. Resolution therefore used to stop at the
 * first rendition that answered and hand the player a single media playlist.
 * hls.js saw exactly one level, so the player's quality picker had nothing to
 * switch between and silently did nothing: the *server* had chosen the quality.
 *
 * This builds the master playlist the player needs from the renditions that were
 * verified to exist. Bandwidth is only used by hls.js to order and label levels —
 * every `URI` points back at `/api/sign`, which relays the real bytes — so a
 * nominal value per rendition is honest here and avoids downloading every
 * variant just to measure it.
 */
export function masterPlaylist(renditions) {
  const RESOLUTION = {
    "1080": [1920, 1080],
    "720": [1280, 720],
    "480": [854, 480],
    "360": [640, 360],
    "240": [426, 240],
  };
  // Lowest first: players treat the last entry as the best available level.
  const ordered = [...renditions]
    .filter((q) => q && q.main)
    .sort((a, b) => Number(a.quality) - Number(b.quality));
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
  for (const r of ordered) {
    const [w, h] = RESOLUTION[r.quality] || [0, Number(r.quality) || 0];
    const kbps = Math.round((Number(r.quality) || 240) * 1.1);
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${kbps * 1000},AVERAGE-BANDWIDTH=${kbps * 1000},RESOLUTION=${w}x${h}`);
    lines.push(r.main);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The rendition paths that answered for a folder, best first.
 *
 * `probeRenditions` walks the signer ladder once and returns *all* hits rather
 * than just the best one, which is what lets the player offer a quality choice.
 * A failure to reach any rendition is reported as `[]`, never thrown: a lecture
 * with no stream is a normal state the caller explains.
 *
 * @param {object} opts
 * @param {string} opts.folder      PW video folder (the signer's `videoKey`)
 * @param {Function} [opts.probe]   override used by tests
 * @returns {Promise<{renditions: Array<{quality: string, main: string}>, token: string}>}
 */
export async function probeRenditions({ folder, probe, fresh = false }) {
  if (!folder) return { renditions: [], token: "" };
  const cached = renditionCache.get(folder);
  // `fresh` means "a retry: do not believe anything cached". This function used
  // to ignore it while `resolveStream` honoured it for `signCache` only, so a
  // retry rebuilt its plan from rendition data up to ten minutes old — the plan
  // it had just decided was broken. Half a bypass is worse than none: it looks
  // like a fresh probe and is not.
  if (fresh) {
    renditionCache.delete(folder);
    // A fresh retry must re-ask the own signer's upstreams too:
    // its remembered refusals are exactly the kind of cached belief
    // `fresh` exists to distrust.
    forgetOwnSignerRefusals();
  }
  if (!probe && !fresh && cached && cached.expires > Date.now()) {
    // A remembered refusal is returned as itself, not as a success:
    // the caller must still see "the signers refused", it just must
    // not have to pay fifty subrequests to hear it again.
    if (cached.failure) return { ...cached.failure, token: lastSignerToken };
    return {
      renditions: cached.renditions,
      token: lastSignerToken,
      refused: false,
      answered: true,
      unreachable: false,
      counts: { refused: 0, answered: 0, unreachable: 0 },
      probeError: "",
    };
  }
  const doProbe = probe || defaultRenditionProbe;
  // The Brain's long-term signer memory: rank the ladder by what the
  // whole fleet learned, not by what this cold isolate happens to
  // believe. One store read per isolate, then it is memory again.
  if (!probe) await warmSignerHealth().catch(() => {});
  let probeError = "";
  const renditions = await doProbe(folder).catch((err) => {
    probeError = String((err && err.message) || err || "probe failed");
    return [];
  });
  // The player asks for the manifest on every load, and a lecture page reload is
  // common; re-walking 15 upstream requests each time would add seconds to start.
  // A *complete* ladder earns the full ten minutes. A partial one is what the
  // grace window happened to hear first — caching it for ten minutes is how a
  // lecture got pinned to 240p while its 720p playlist sat one second behind
  // the race. Partial ladders expire in 45 s and self-heal; when the sweep
  // settles wider, the cache entry is promoted to the full window.
  if (renditions.length) {
    const complete = renditions.length >= HLS_QUALITIES.length;
    renditionCache.set(folder, {
      renditions,
      expires: Date.now() + (complete ? 10 * 60 * 1000 : 45 * 1000),
    });
    if (!complete && renditions.settled && typeof renditions.settled.then === "function") {
      const heardAtCache = renditions.length;
      renditions.settled.then((widened) => {
        if (widened && widened.length > heardAtCache) {
          renditionCache.set(folder, { renditions: widened, expires: Date.now() + 10 * 60 * 1000 });
        }
      }).catch(() => {});
    }
  }
  const result = {
    renditions,
    token: lastSignerToken,
    refused: Boolean(renditions.refused),
    answered: Boolean(renditions.answered),
    unreachable: Boolean(renditions.unreachable),
    notFound: Boolean(renditions.notFound),
    counts: {
      refused: Number(renditions.refusedCount) || 0,
      answered: Number(renditions.answeredCount) || 0,
      unreachable: Number(renditions.unreachableCount) || 0,
      notFound: Number(renditions.notFoundCount) || 0,
    },
    probeError: probeError || renditions.firstError || "",
    hostStatus: renditions.hostStatus || {},
    attemptLog: renditions.attemptLog || [],
    // Carried through so `resolveStream` can report where the wait went. A cache
    // hit has neither, and reports zero for both.
    tokenMs: Number(renditions.tokenMs) || 0,
    probeMs: Number(renditions.probeMs) || 0,
  };
  // A total refusal is remembered briefly (75 s), for the folder: while
  // every signer is refusing, each watch-page retry otherwise re-walks
  // the whole ladder — dozens of subrequests per lecture per student,
  // which is how a signer outage becomes a Worker-limits outage. The
  // window is short enough that a relay coming back is picked up
  // within a minute or so, and `fresh` (a real retry) bypasses it.
  if (!renditions.length && !probe) {
    renditionCache.set(folder, { failure: result, expires: Date.now() + 75000 });
  }
  if (!probe) {
    await notePlayback(
      renditions.length > 0,
      renditions.length
        ? `${renditions.length} renditions signed`
        : result.probeError || `signers refused:${result.counts.refused} unreachable:${result.counts.unreachable}`
    );
  }
  return result;
}

/** The token used by the most recent successful probe, reused by `/api/sign`. */
let lastSignerToken = "";

/**
 * Test seam: forget the cross-request signer memory.
 *
 * `lastSignerToken` outlives a request by design, which also makes it outlive a
 * test. Without this a later test starts with a token already in hand and
 * measures the fast path while claiming to measure the slow one — a test that
 * passes for the wrong reason and proves nothing.
 */
export function forgetSignerToken() {
  lastSignerToken = "";
  // A forgotten token invalidates the own signer's refusal memory
  // too: those refusals were earned by the credential just dropped.
  forgetOwnSignerRefusals();
}

/** folder → { renditions, expires }. Same ten-minute window as `signCache`. */
const renditionCache = new Map();

/**
 * The two caches, exposed as maps rather than as "clear" functions.
 *
 * The healer needs *sizes* as well as the ability to empty them — "dropped 0
 * cached plans" and "dropped 40" are different diagnoses — and handing over the
 * Map keeps that read-only usage honest. Nothing else should import these.
 *
 * They are declared here, at the module's foot, because a `function` is hoisted
 * but the `Map` it returns is not: the bindings must already exist both when
 * `lib/admin.mjs` calls this at request time and when `registerCaches` above
 * runs at import time.
 */
export function signMap() {
  return signCache;
}

export function renditionMap() {
  return renditionCache;
}

/** Back-compat aliases: earlier rounds imported these by name. */
export const forgetSignCache = signMap;
export const forgetRenditionCache = renditionMap;

/**
 * Where the seconds go, measured rather than assumed.
 *
 * "Playback starts quickly" is a latency claim, and latency claims degrade
 * silently: one probe that fans out over every host and rendition is cheap when
 * the signers are healthy and is the entire wait when they are not. The numbers
 * are collected here, returned on the plan as `timing`, and also kept in a small
 * rolling window so `/api/check` can report the *recent* picture rather than one
 * lucky request.
 */
const TIMING_WINDOW = 25;

/**
 * How long to keep collecting the ladder after the first rendition answers.
 *
 * The player needs *one* playable rendition to start; the rest of the ladder is
 * only a quality menu. Waiting for all of them meant the slowest rendition set
 * the latency of the lecture — production measured 2371 ms of probe against 4 ms
 * of token, i.e. the wait was entirely "some rendition has not replied yet".
 * After the first answer the remaining 250 ms is spent widening the ladder, and
 * whatever arrives later still lands in the cache (see `renditions.settled`).
 */
const LADDER_GRACE_MS = 250;

/**
 * Hard ceiling on signer fetches in one probe.
 *
 * On Cloudflare Workers a single invocation may make only 50 subrequests
 * (free plan), and this probe shares that budget with the batch/contents
 * calls and the token mint in the same request. The old sweep — 25 in the
 * burst, 25 more in the polite pass, plus credential retries — blew past
 * the cap on Workers, and every fetch past it throws "Too many
 * subrequests", which the probe quite accurately reported as "signer
 * unreachable" while the single-fetch relay route worked fine. 24 asks,
 * spent anchor-first (best hosts, then widening passes), is enough: a
 * healthy host answers every rendition, so extra asks only ever bought
 * redundancy against dead hosts, which the ranking already orders.
 */
// 20, not 24: the schedule walk and the token mint spend subrequests
// before the probe starts, and a 24-probe sweep on top pushed a cold
// resolve past the Workers cap of 50 — every later probe then "threw"
// and a merely-busy signer read as a total outage. 20 is affordable
// again because a host that refuses once is no longer re-asked per
// rendition (see `hostRefusals` in the probe): the budget now buys
// *hosts*, not repeats, so the proxy lanes at the ladder's end are
// actually reached instead of starving behind five identical 403s.
const PROBE_FETCH_BUDGET = 20;

/**
 * Which rendition to open on.
 *
 * The master playlist carries every level, so this only decides the first one
 * hls.js asks for. Opening on the top rendition is the wrong default: on a line
 * that cannot sustain 1080 the player fetches a segment, discovers it is behind,
 * and steps down — a spinner at the start of every lecture. Opening in the middle
 * starts fast and steps *up*, which is the direction that costs no visible wait.
 *
 * `hint` is the level a resumed player was on when it asked again (see
 * `resolveStream`), so a mid-lecture recovery keeps the quality the student
 * already had rather than climbing back to it.
 *
 * @param {Array} renditions best first
 * @param {string} hint
 */
export function pickStartPoint(renditions, hint) {
  if (!renditions.length) return null;
  const wanted = renditions.find((r) => String(r.quality) === String(hint));
  if (wanted) return wanted;
  return renditions[Math.min(renditions.length - 1, Math.floor(renditions.length / 2))];
}
/** @type {Array<{at:number, total:number, token:number, probe:number, cached:boolean}>} */
const timingSamples = [];

/** Median of a list of numbers, or 0 for an empty list. */
function median(list) {
  if (!list.length) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function resolveTimings() {
  const recent = timingSamples.filter((t) => Date.now() - t.at < 15 * 60 * 1000);
  return {
    samples: recent.length,
    totalMs: median(recent.map((t) => t.total)),
    tokenMs: median(recent.map((t) => t.token)),
    probeMs: median(recent.map((t) => t.probe)),
    cachedShare: recent.length
      ? Math.round((recent.filter((t) => t.cached).length / recent.length) * 100)
      : 0,
  };
}

function recordTiming(sample = {}) {
  // Two spellings, one vocabulary. The plan's timing object is `{totalMs,…}`
  // (what `/api/check` shows a reader) and the cache hit reports `{total,…}`
  // (what the code has in hand). Reading only one of them silently recorded
  // zeros for the other — which is exactly the failure this instrument exists to
  // detect, so it accepts both and never guesses.
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const total = num(sample.total ?? sample.totalMs);
  const token = num(sample.token ?? sample.tokenMs);
  const probe = num(sample.probe ?? sample.probeMs);
  const cached = Boolean(sample.cached);
  // A sample with no cost at all is not a measurement; keeping it would drag the
  // medians towards zero and hide a regression.
  if (!total) return;
  timingSamples.push({ at: Date.now(), total, token, probe, cached });
  while (timingSamples.length > TIMING_WINDOW) timingSamples.shift();
}

// The healer may drop these when they are provably stale (see lib/selfheal.mjs).
// They are registered here, not imported there, so the dependency stays one-way.
registerCaches({ renditions: renditionCache });

/**
 * Ask every signer host for every rendition and keep the ones that answered.
 *
 * Hosts and renditions are both walked exhaustively because availability differs
 * per host (`studyspark` is regularly 403 while `vidcloud` is fine) and per video
 * (renamed renditions, unprocessed 1080p encodes). Probing stops early only when
 * a *single* host has already produced every rendition we could ever need.
 */
async function defaultRenditionProbe(folder) {
  const found = new Map();
  // Why the walk produced nothing, so the caller can tell "PW publishes no
  // stream for this video" apart from "the signer refused to mint one". Both
  // used to read as "not published", which is false in the second case: the
  // recording exists and the URL is right there in the schedule.
  let refused = 0;
  // 5xx answers from the public-proxy template lanes, kept apart from
  // `unreachable`: a proxy's 502 only means the proxy could not fetch
  // its signer, and when every direct host has cleanly answered 404
  // that must not reclassify "not published" as "could not be reached".
  let proxyDown = 0;
  let answered = 0;
  let unreachable = 0;
  let notFound = 0;
  // Start minting the guest token *now*, do not wait for it.
  //
  // The mint is its own round trip and it used to sit in front of the probe, so
  // the two were serialised: measuring this showed a cold start split roughly
  // 50/50 between "get a token" and "ask for renditions", and nothing made them
  // depend on each other. The first attempt uses whatever token is already held
  // (a warm lambda has one); if the signers answer 401/403 the requests are
  // retried with the freshly minted one. The only thing truly waited for is the
  // mint *if* every host rejected us — which is the case the serial version was
  // paying for on every single request.
  const tokenStarted = Date.now();
  const probeStarted = Date.now();
  // `tokenMs` is how long the mint *took*, resolved when it settles — not how
  // long it had been running when the probe finished. Those two were the same
  // number in production (2206/2206/2206), which is what a timer that measures
  // the wrong span looks like: real values, meaningless label.
  let tokenMs = 0;
  let mintSettled = false;
  const tokenPromise = guestToken()
    .catch(() => "")
    .then((t) => {
      tokenMs = Date.now() - tokenStarted;
      mintSettled = true;
      return t;
    });
  let token = lastSignerToken || "";

  // Every host × rendition pair is independent, so ask them all at once: this is
  // one round trip (~1 s) instead of up to fifteen sequential ones (~15 s), and
  // the player waits for this before it can show a manifest.
  // Ask the healthy hosts first. The list is *ordered*, not filtered: a host the
  // healer has quarantined is still tried last, because a slow answer beats none.
  // Every pair is asked at once, so this ordering is about which result is
  // cheapest to use, not about which requests are sent.
  const pairs = HLS_QUALITIES.flatMap((quality) =>
    rankSigners(SIGNER_HOSTS).map((host) => ({ quality, host }))
  );

  /**
   * One host × rendition attempt. `auth` is either a token or, on the retry
   * pass, the minted one; `null` when the mint itself failed.
   */
  const ask = async ({ quality, host }, auth) => {
    // Template lanes (public egress proxies) carry the whole signed
    // URL inside their own parameter; plain hosts take it on the end.
    const assetKey = `${quality}/main.m3u8`;
    const url = String(host).includes("{videoKey}")
      ? String(host)
          .replaceAll("{videoKey}", encodeURIComponent(folder))
          .replaceAll("{key}", encodeURIComponent(assetKey))
          .replaceAll("{auth}", encodeURIComponent(auth || ""))
      : `${host}?videoKey=${encodeURIComponent(folder)}&key=${assetKey}` +
        (auth ? `&authorization=${encodeURIComponent(auth)}` : "");
    // Our own Cloudflare signer is a sentinel host, never a URL: the
    // Worker calls it in process (it may not fetch its own origin).
    if (isOwnSigner(host)) {
      // Probe asks are the critical path to the first frame: the own
      // signer's whole internal walk (upstreams x credentials) gets
      // one small deadline here, not its segment-serving budget —
      // a hung upstream must never hold a rendition hostage.
      return askOwnSigner(folder, assetKey, auth || "", { timeoutMs: 4000, deadlineMs: 9000 });
    }
    const probe = await fetch(url, {
      headers: signerHeaders(auth),
      redirect: "follow",
      // Six seconds, not nine: this probe is on the critical path to the
      // first frame, and a signer that has not answered in six is the one
      // the ladder should route around, not wait for. Template (proxy)
      // lanes and our own Vercel /api/pw lane get fifteen: they fetch
      // upstream *and* relay it back (the Vercel lane walks several
      // upstreams itself), and a six-second cap read the one working
      // lane as unreachable.
      signal: AbortSignal.timeout(
        String(host).includes("{videoKey}") || String(host).includes("/api/pw") ? 15000 : 6000
      ),
    });
    // A proxy's 404 = "could not fetch upstream", not "no such lecture".
    if (String(host).includes("{videoKey}") && probe.status === 404) {
      return new Response(probe.body, { status: 502, headers: probe.headers });
    }
    return probe;
  };

  /** Set by `pass`: starts the grace clock once anything has answered. */
  let onFirstHit = () => {};
  /** The unfinished half of the last sweep, so late answers can widen the plan. */
  let lastSweep = null;

  /** Rows an entry, given a successful probe. Shared by both passes. */
  const accept = (quality, host) => {
    if (found.has(quality)) return;
    onFirstHit();
    found.set(quality, {
      quality,
      main: `/api/sign?host=${encodeURIComponent(host)}&videoKey=${encodeURIComponent(
        folder
      )}&key=${quality}/main.m3u8`,
      host,
    });
  };

  /** One pair's trip: ask a host for a rendition and record what came back. */
  let firstTransportError = "";
  let probeFetches = 0;
  // Latest status seen per host (0 = transport throw), for diagnostics:
  // "all refused" hides whether penpencil was ever asked or answered 404.
  const hostStatus = {};
  // Every ask, in order: host, HTTP status (0 = threw), and which kind of
  // credential rode along. "All hosts refused" is three different bugs
  // (anon refused, minted refused, never asked) wearing one coat.
  const attemptLog = [];
  const credKind = (auth) =>
    !auth ? "anon" : auth === FALLBACK_TOKEN ? "fallback" : "token";
  // One refusal per host+credential is information; the second identical
  // ask is just budget. A host that 403s a 360 playlist with this
  // credential will 403 the 720 with it too (a missing-rendition 404
  // likewise), so later asks on the same pair return the remembered
  // status without fetching. Live proof of the waste: an opening wave
  // that burned five fetches on vidcloud 403s and starved every lane
  // behind it, proxies included. A *different* credential re-asks
  // freely — that distinction is the whole ladder.
  const hostRefusals = new Map();
  const pairAttempt = async ({ quality, host }, auth) => {
    // Keyed by the credential itself, not its kind: two different
    // tokens are both "token" to credKind, and a refusal earned by
    // one must never be inherited by the other — that inheritance
    // silently zeroed the tallies (every later pass "asked" without
    // fetching) and a total signer outage reported as "PW has not
    // published this lecture".
    const refusalKey = `${host}|${auth ? `${auth.length}:${auth.slice(0, 24)}` : "anon"}`;
    if (hostRefusals.has(refusalKey)) return hostRefusals.get(refusalKey);
    // Budget spent: say nothing rather than burn a subrequest (see
    // PROBE_FETCH_BUDGET). Returning 0 keeps this out of the tallies —
    // the ask never happened, so it is neither a refusal nor a failure.
    if (probeFetches >= PROBE_FETCH_BUDGET) return 0;
    // The own-Cloudflare lane spends more than one upstream fetch
    // per ask (the official hosts, then vidcloud); charge it double,
    // or the raw subrequest count outruns the budget this guard
    // exists to protect. Its token mint is single-flight and cached
    // for minutes, so it is not charged per ask.
    probeFetches += isOwnSigner(host) ? 2 : 1;
    let probe;
    const startedAt = Date.now();
    try {
      probe = await ask({ quality, host }, auth);
    } catch (err) {
      hostStatus[host] = 0;
      attemptLog.push(`${host.replace(/^https:\/\//, "").split("/")[0]}:0:${credKind(auth)}`);
      unreachable += 1;
      if (!firstTransportError) {
        const cause = err && err.cause ? String(err.cause.message || err.cause.name || err.cause) : "";
        firstTransportError = String(
          (err && (err.message || err.name)) || err || "fetch failed"
        ) + (cause ? ` (cause: ${cause})` : "");
        firstTransportError = firstTransportError.slice(0, 200);
      }
      return 0;
    }
    hostStatus[host] = probe.status;
    attemptLog.push(
      `${host.replace(/^https:\/\//, "").split("/")[0]}:${probe.status}:${credKind(auth)}`
    );
    if (!probe.ok) {
      recordSignerResult(host, false, { status: probe.status, ms: Date.now() - startedAt });
      // Refusal is a family, not two statuses: 401 (bad credential),
      // 402 (quota/payment wall — our own Vercel lane answered exactly
      // this for a whole outage), 403 (bot/permission wall) and 429
      // (rate limit) all mean "this host will not sign for us". When
      // 402 was not counted here, the lead host 402'd five times, no
      // tally moved, `refused` stayed 0, the mint/anchor passes below
      // never ran, and the ladder reported a total outage after asking
      // exactly ONE host. A 5xx is the host being ill, not refusing:
      // it tallies as unreachable and is memoized the same way so a
      // dead host cannot burn the whole probe budget.
      if ([401, 402, 403, 429].includes(probe.status)) refused += 1;
      // A 404 is an *answer* ("no such rendition here"), not silence:
      // it tallies separately as notFound, or a ladder whose only
      // answers are 404s reports all-zero counters and resolveStream
      // cannot tell "every signer says missing" (genuinely
      // unpublished) from "one lane 404s while others refuse" (a
      // signing outage wearing a 404 coat).
      if (probe.status === 404) notFound += 1;
      if (probe.status >= 500) {
        if (String(host).includes("{videoKey}")) proxyDown += 1;
        else unreachable += 1;
      }
      if ([401, 402, 403, 404, 429].includes(probe.status) || probe.status >= 500) {
        hostRefusals.set(refusalKey, probe.status);
      }
      return probe.status;
    }
    const text = await probe.text().catch(() => "");
    if (!text.includes("#EXTM3U") && !text.includes("<MPD")) {
      // Answered, but not with a playlist (a signer's 404 page in a
      // 200 coat, an HTML wall): same credential, same answer, every
      // rendition — remember it like a refusal.
      hostRefusals.set(refusalKey, probe.status);
      return probe.status;
    }
    // A DASH body means this rendition is not relayable through `/api/sign`
    // (it only stores HLS), so it must not be advertised as an HLS level.
    if (text.includes("<MPD")) return probe.status;
    answered += 1;
    recordSignerResult(host, true, { ms: Date.now() - startedAt });
    // Whichever host answered first wins for this rendition.
    accept(quality, host);
    return probe.status;
  };

  /**
   * The patient pass: one quality at a time, one host at a time, with the
   * signer's own etiquette — a minted token up front, a re-mint when a host
   * answers 401/403, and a breath between asks. Bursts are what the signer
   * throttles (a parallel sweep under throttle came back with whichever
   * rendition happened to squeak through), so the renditions the burst
   * missed are re-asked politely. Runs behind `renditions.settled`.
   */
  const askSequential = async () => {
    let auth = token;
    if (!auth) {
      let cap = null;
      auth = await Promise.race([
        tokenPromise.catch(() => ""),
        new Promise((resolve) => {
          cap = setTimeout(() => resolve(""), 4000);
          if (cap.unref) cap.unref();
        }),
      ]);
      if (cap) clearTimeout(cap);
      if (auth) token = auth;
    }
    let reminted = false;
    // Value order, not ladder order: 720p is the rendition students actually
    // watch, and 1080p is the one PW VODs usually do not have — asking for
    // it first spends the polite pass's budget (and its one re-mint) on the
    // quality nobody is waiting for.
    for (const quality of ["720", "480", "360", "240", "1080"]) {
      if (found.has(quality)) continue;
      for (const host of rankSigners(SIGNER_HOSTS)) {
        if (found.has(quality)) break;
        let status = await pairAttempt({ quality, host }, auth);
        if ((status === 401 || status === 403) && !reminted) {
          reminted = true;
          const fresh = await guestToken(true).catch(() => "");
          if (fresh && fresh !== auth) {
            auth = fresh;
            token = fresh;
            status = await pairAttempt({ quality, host }, auth);
          }
        }
        // `status` 0 means the ask never reached a server (threw): pausing
        // between dead hosts only makes an outage slower to report.
        if (!found.has(quality) && status) await new Promise((r) => setTimeout(r, 250));
      }
    }
  };

  /**
   * The anchor walk: one 720p ask per host, in ranked order, until a host
   * answers — then the rest of the ladder from that host alone.
   *
   * Hosts specialise: vidcloud's decrypt path serves keys and segments
   * but refuses playlists, while penpencil serves playlists and refuses
   * nothing the ladder holds. A burst limited to the top one or two
   * hosts therefore never reaches the host that would have answered,
   * which is exactly how a working signer read as a total refusal. One
   * ask per host is also the gentlest possible walk (six fetches worst
   * case), and the budget guard in pairAttempt caps it regardless.
   */
  const anchorWalk = async (auth) => {
    for (const host of rankSigners(SIGNER_HOSTS)) {
      if (found.size) break;
      // Anchor on 360, not 720: plenty of folders publish no 720 (this
      // one tops out at 360), and penpencil answers a missing rendition
      // with the same 401 it uses for a bad credential — a 720-anchored
      // walk reads "rendition does not exist" as "every host refused"
      // and never asks for the rendition that is actually there. 360 is
      // the near-universal floor; 720 is the second chance on the same
      // host before the walk moves on.
      for (const anchor of ["360", "720"]) {
        await pairAttempt({ quality: anchor, host }, auth);
        if (found.has(anchor)) break;
      }
      if (found.size) {
        const anchor = found.has("360") ? "360" : "720";
        await Promise.all(
          HLS_QUALITIES.filter((q) => q !== anchor).map((q) => pairAttempt({ quality: q, host }, auth))
        );
      }
    }
  };

  /**
   * One sweep over every host × rendition pair with a single credential.
   *
   * Three ways this finishes, in order of preference:
   *
   *  - every rendition is spoken for — nothing left to learn;
   *  - every pair has settled — nothing left to wait for;
   *  - something answered and the grace window closed — enough to start.
   *
   * The third is the one that matters. `Promise.all` waited for the *slowest*
   * request, so one sleepy mirror, or one slow rendition, set the latency of the
   * whole lecture. Stragglers are deliberately left running: their answers widen
   * the ladder in the cache, and a slow host is exactly the one the healer wants
   * to hear about.
   */
  const pass = async (auth, onlyMissing = false, hostLimit = Infinity) => {
    const allowed = new Set(rankSigners(SIGNER_HOSTS).slice(0, hostLimit));
    const todo = pairs.filter(
      (pair) => allowed.has(pair.host) && (!onlyMissing || !found.has(pair.quality))
    );
    if (!todo.length) return;
    // Fire each pair exactly once and keep the promises: this used to also run
    // `Promise.allSettled(pairs.map(pairAttempt))` for `lastSweep`, which started
    // every request a *second* time. Every probe therefore hit every signer host
    // twice per rendition — double the latency pressure, double the rate-limit
    // exposure, and refusals a single sweep would never have earned.
    const attempts = todo.map((pair) => pairAttempt(pair, auth));
    // Exposed so the caller can widen the cached plan when the stragglers land.
    lastSweep = Promise.allSettled(attempts);
    await new Promise((resolve) => {
      let settled = 0;
      let grace = null;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (grace) clearTimeout(grace);
        resolve();
      };
      onFirstHit = () => {
        if (grace || done) return;
        grace = setTimeout(finish, LADDER_GRACE_MS);
        if (grace.unref) grace.unref();
      };
      for (const attempt of attempts) {
        attempt.finally(() => {
          settled += 1;
          if (settled === todo.length || found.size === HLS_QUALITIES.length) finish();
        });
      }
    });
  };

  // One host first, all renditions: five concurrent asks, not fifteen.
  // The relays throttle bursts (a 15-ask opening wave against vidcloud
  // earned 401s for renditions that a single ask mints fine), and a
  // healthy host answers every rendition anyway — extra hosts in the
  // opening wave only ever bought redundancy against a dead first host,
  // which the minted/polite passes below still walk.
  await pass(token, false, 1);

  // Some renditions answered anonymously and some never did. The relay's own
  // fetcher mints a guest token *before* asking and gets fast answers; this
  // probe asked anonymously first (a token used to cost more than it saved),
  // and in production the anonymous lane is the slow one — playlists that
  // serve in a second with a token hang past the grace window without one,
  // which is how a lecture with a working 720p playlist got a 240p plan.
  // Whatever is still missing gets one minted-token pass. It runs behind
  // `renditions.settled`, not in front of the return: the first answer still
  // starts playback immediately, and a resolver that wants the whole ladder
  // (a plan is cached, so it should) waits for the settled sweep instead.
  if (found.size && found.size < HLS_QUALITIES.length && lastSweep) {
    const firstSweep = lastSweep;
    lastSweep = (async () => {
      try {
        await firstSweep;
        if (found.size >= HLS_QUALITIES.length) return;
        await askSequential();
      } catch {
        /* widening is best-effort; the first ladder already plays */
      }
    })();
  }

  // Every host refused us — or the lead lane answered 404 for every
  // rendition (the own-Cloudflare lane's official hosts say 404 where
  // a relay would say 403; a lead-lane 404 must not read as "nothing
  // exists anywhere" any more than the 402 wall did). Either way this
  // is not yet "no renditions": it is "the credential we had is not
  // good enough", and the mint started above is exactly the answer.
  // The anchor walk below re-asks every host with it, and only an
  // all-404 *walk* earns the "not published" classification.
  // Only now is waiting for it worth anything, which is why it is here and not in
  // front of the first pass.
  if (!found.size && (refused || notFound)) {
    let minted = await tokenPromise;
    // A failed mint hands back the built-in fallback, and walking the
    // anchor with it spends the whole probe budget proving what the
    // fallback always proves. The mint endpoints are intermittently
    // unreachable from a given egress, so one fresh retry is worth more
    // than the fallback walk it replaces.
    if (minted === FALLBACK_TOKEN) {
      const retried = await guestToken(true).catch(() => "");
      if (retried && retried !== FALLBACK_TOKEN) minted = retried;
    }
    if (minted && minted !== token) {
      token = minted;
      // The counts describe the attempt that is about to be reported, not the
      // one that was abandoned. Unless the attempt never happened — a spent
      // subrequest budget fires nothing, and zeroing the tallies then would
      // reclassify a refusal as "not published".
      const beforeMintPass = probeFetches;
      const prevTallies = { refused, answered, unreachable, notFound, proxyDown };
      refused = 0;
      answered = 0;
      unreachable = 0;
      notFound = 0;
      proxyDown = 0;
      await anchorWalk(token);
      if (probeFetches === beforeMintPass) {
        ({ refused, answered, unreachable, notFound, proxyDown } = prevTallies);
      }
    }
    // Still nothing: the mint was refused everywhere, which may say more
    // about the credential than the hosts — PW's own API honours the
    // anonymous token, not a relay mint, and the relays the reverse. Walk
    // whatever is left on the ladder before reporting a refusal.
    if (!found.size) {
      const ladderCreds = await credentialLadder().catch(() => []);
      for (const cred of ladderCreds) {
        if (found.size) break;
        if (!cred?.token || cred.token === token) continue;
        token = cred.token;
        const beforeLadderPass = probeFetches;
        const prevLadderTallies = { refused, answered, unreachable, notFound, proxyDown };
        refused = 0;
        answered = 0;
        unreachable = 0;
        notFound = 0;
        proxyDown = 0;
        await anchorWalk(token);
        if (probeFetches === beforeLadderPass) {
          ({ refused, answered, unreachable, notFound, proxyDown } = prevLadderTallies);
        }
      }
    }
  }
  // Nothing answered and the failures were transport-level, not refusals:
  // the burst itself is the likely cause (PW's edge throttles 25 concurrent
  // asks from one client, and from a Workers egress that is all of them).
  // The polite pass — one host, one rendition, a breath between — is the
  // same recovery, so run it before declaring the signer unreachable.
  if (!found.size && unreachable > 0) {
    await askSequential().catch(() => {});
  }

  // Only wait for the mint if we actually need it.
  //
  // This `await` used to be unconditional, so a request that had found every
  // rendition it wanted — without a token, because the signer answers an
  // anonymous probe — still sat out the whole mint. In production that was the
  // entire cold start: 2182 ms total against 2181 ms of minting. When the probe
  // already succeeded the token is only useful to the *next* request, so it is
  // stored when it lands and nobody waits for it.
  if (found.size) {
    tokenPromise.then((minted) => {
      if (minted) lastSignerToken = minted;
    });
  } else {
    if (!token) token = await tokenPromise;
    lastSignerToken = token || lastSignerToken;
  }
  // Only if the mint is still in flight — a request that succeeded without it
  // does not wait, so the honest number is "not measured yet", and the next
  // request that does wait will report the real cost. Reporting the elapsed time
  // instead made tokenMs equal totalMs and hid which half was slow.
  if (!mintSettled) tokenMs = 0;

  const renditions = HLS_QUALITIES.filter((q) => found.has(q)).map((q) => found.get(q));

  /**
   * The sweep may still be running — the lecture started on what had answered.
   *
   * Anyone holding this array can `await renditions.settled` to widen it to the
   * full ladder once the stragglers are in. Nothing has to: the array is already
   * usable, and mutating it in place means a caller that kept the reference sees
   * the extra levels for free.
   */
  let settleLadder = null;
  renditions.settled = new Promise((resolve) => {
    settleLadder = resolve;
  });
  if (lastSweep) {
    lastSweep.then(() => {
      for (const quality of HLS_QUALITIES) {
        if (found.has(quality) && !renditions.some((r) => r.quality === quality)) {
          renditions.push(found.get(quality));
        }
      }
      // Best first, the order every caller already assumes.
      renditions.sort((a, b) => Number(b.quality) - Number(a.quality));
      settleLadder(renditions);
    });
  } else {
    settleLadder(renditions);
  }

  // Attached to the array so every existing caller keeps its signature.
  renditions.tokenMs = tokenMs;
  renditions.probeMs = Date.now() - probeStarted;
  renditions.refused = renditions.length ? 0 : refused;
  renditions.answered = renditions.length ? 1 : answered;
  renditions.unreachable = renditions.length ? 0 : unreachable;
  renditions.notFound = renditions.length ? 0 : notFound;
  // Raw tallies for diagnostics: the booleans above say *whether*, these
  // say *how much* — the difference between one dead relay and all six.
  renditions.firstError = firstTransportError;
  renditions.hostStatus = hostStatus;
  renditions.attemptLog = attemptLog;
  renditions.refusedCount = refused;
  renditions.answeredCount = answered;
  renditions.unreachableCount = unreachable;
  renditions.proxyDownCount = proxyDown;
  renditions.notFoundCount = notFound;
  return renditions;
}

/* Credential handling lives in `lib/pw-auth.mjs` so the proxy, the signer route
 * and this resolver all resolve the *same* token instead of drifting apart. */
import { guestToken, credentialLadder, resolveToken, FALLBACK_TOKEN } from "./pw-auth.mjs";
export { guestToken };

export function parseFolder(url) {
  if (!url) return "";
  // PW puts two shapes of address on the same CDN:
  //
  //   <host>/<uuid>/master.mpd          a plain VOD the signer will mint
  //   <host>/drm/<uuid>/master.mpd      a Widevine-protected VOD
  //
  // The original pattern required the uuid to follow the host directly, so a
  // `/drm/` address produced an empty folder. Every caller read that empty
  // string as "this is not a PW asset" and reported "hosted outside the PW CDN"
  // about a `d1d34p8vz63oiq.cloudfront.net` URL — a true statement about nothing.
  const m = String(url).match(
    /(?:cloudfront\.net|pw\.live)\/(?:drm\/)?([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\//i
  );
  return m ? m[1] : "";
}

/**
 * Is this a DRM-protected PW stream?
 *
 * The `/drm/` path segment is the whole tell. These recordings are Widevine
 * encrypted: the manifest is a licence-gated DASH document, not a playlist of
 * segments we can relay. Knowing this separately from "we could not sign it"
 * matters, because the two need completely different things said to a student —
 * one is a permission this site will never have, the other is worth retrying.
 */
export function isDrmUrl(url) {
  if (!url) return false;
  return /(?:cloudfront\.net|pw\.live)\/drm\//i.test(String(url));
}

export function isSigned(url) {
  return !!url && url.includes("Signature=") && url.includes("Key-Pair-Id=");
}

export function kindOf(url) {
  const clean = String(url || "").split("?")[0].toLowerCase();
  if (clean.endsWith(".mpd")) return "dash";
  if (clean.endsWith(".m3u8")) return "hls";
  if (/\.(mp4|webm|m4v)$/.test(clean)) return "mp4";
  if (/youtu\.be|youtube\.com|youtube-nocookie\.com/.test(clean)) return "youtube";
  if (/vimeo\.com/.test(clean)) return "vimeo";
  return "unknown";
}

/**
 * Pull the id out of any YouTube URL shape PW publishes.
 *
 * Not every lecture is a CloudFront VOD — some batches (notably the PW Skills
 * courses) host the recording on YouTube, and `videoDetails.videoUrl` is then a
 * plain watch/short/embed link. Those used to fall through to "PW has not
 * published a video", which is simply false.
 */
export function youtubeId(url) {
  const s = String(url || "").trim();
  if (!s) return "";
  // Already a bare id.
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  const m =
    // youtu.be/<id>
    s.match(/youtu\.be\/([A-Za-z0-9_-]{11})/) ||
    // /embed/<id>, /shorts/<id>, /live/<id>, /v/<id>
    s.match(/youtube(?:-nocookie)?\.com\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/) ||
    // watch?v=<id>
    s.match(/[?&]v=([A-Za-z0-9_-]{11})/);
  return m ? m[1] : "";
}

/** Vimeo ids are all digits. */
export function vimeoId(url) {
  const m = String(url || "").match(/vimeo\.com\/(?:video\/)?(\d+)/);
  return m ? m[1] : "";
}

/** `folder → { plan, expires }` — probing a folder is the slow part. */
const signCache = new Map();
registerCaches({ plans: signCache });

/**
 * Resolve a playable stream plan for a lecture.
 *
 * PW publishes signed CloudFront URLs. When the URL still carries its
 * signature we can proxy the manifest and every segment through this app
 * (CloudFront sends no CORS headers, so the browser cannot fetch them
 * directly). When the signature is missing we ask the upstream signing
 * relay for freshly signed HLS playlists.
 */
export async function resolveStream({ rawUrl, folder: folderHint, fresh = false, startLevel = "" }) {
  const folder = folderHint || parseFolder(rawUrl);
  const kind = kindOf(rawUrl);

  // A `/drm/` address is Widevine-encrypted and the signer refuses its folder
  // with 401/403 on every host — probing it anyway costs two full signer sweeps
  // (the refused pass is retried with a freshly minted token) before the caller
  // can be told what was already known from the URL alone. Answer immediately:
  // the honest DRM explanation below, with no upstream traffic at all.
  if (isDrmUrl(rawUrl)) {
    return {
      playable: false,
      kind: "drm",
      engine: null,
      url: "",
      reason:
        "This lecture is DRM-protected (Widevine). Physics Wallah encrypts these recordings and issues a per-device licence, so the stream cannot be relayed through this site. Open it in the PW app or on pw.live with a subscribed account. The lecture's notes and DPPs still open here.",
      external: rawUrl,
      drm: true,
      sourceUrl: rawUrl,
    };
  }
  // Why a signing probe came back empty, in case it does. Declared here so the
  // failure answer below can distinguish "no such rendition" from "the signer
  // refused to mint a link for a recording that plainly exists".
  let refused = false;
  let answered = false;
  let unreachable = false;
  let notFound = false;
  let probeDiag = null;

  // Not every lecture is a PW CloudFront VOD. The Skills batches (and a few
  // others) publish the recording as a plain YouTube/Vimeo link, which the
  // player embeds directly. Saying "PW has not published a video" about a
  // lecture that obviously has a video was the most confusing failure we had.
  if (kind === "youtube" || kind === "vimeo") {
    const id = kind === "youtube" ? youtubeId(rawUrl) : vimeoId(rawUrl);
    if (id) {
      return {
        playable: true,
        kind,
        engine: "embed",
        embed: kind === "youtube" ? `https://www.youtube-nocookie.com/embed/${id}` : `https://player.vimeo.com/video/${id}`,
        videoId: id,
        url: rawUrl,
        reason: "",
      };
    }
  }

  // A live class right now (urlType=awsVideo) publishes a public live
  // HLS address on its own CloudFront host — `…/index.m3u8`, no folder,
  // no signature. It used to fall through to "hosted outside the PW CDN,
  // cannot be relayed", which made every live class unwatchable while it
  // was on. The aryavidya player plays exactly this address; so do we,
  // through the media gateway (CloudFront sends no CORS headers, and
  // the gateway rewrites the child playlists back through itself).
  if (rawUrl && !folder && /\.m3u8($|\?)/i.test(rawUrl)) {
    let liveHost = "";
    let liveAsset = "";
    try {
      const u = new URL(rawUrl);
      liveHost = u.hostname;
      liveAsset = u.pathname.replace(/^\/+/, "");
    } catch {
      /* not a URL we can relay */
    }
    if (/(^|\.)cloudfront\.net$/i.test(liveHost) && liveAsset) {
      return {
        playable: true,
        kind: "hls",
        engine: "hls",
        live: true,
        url: `/api/hls?host=${encodeURIComponent(liveHost)}&asset=${encodeURIComponent(liveAsset)}`,
        reason: "",
      };
    }
  }

  if (isSigned(rawUrl)) {
    return {
      playable: true,
      kind: kind === "unknown" ? "dash" : kind,
      engine: kind === "hls" ? "hls" : "dash",
      // The media gateway is `/api/hls`, not `/api/stream`: this used to point the
      // player at the resolver route, which answers with JSON, so every lecture
      // whose schedule already carried a signed URL failed to play.
      url: `/api/hls?folder=${encodeURIComponent(folder)}&sig=${encodeURIComponent(
        rawUrl.slice(rawUrl.indexOf("?") + 1)
      )}&host=${encodeURIComponent(new URL(rawUrl).hostname)}&asset=${kind === "hls" ? "master.m3u8" : "master.mpd"}`,
      reason: "",
    };
  }

  if (folder) {
    const started = Date.now();
    const cached = signCache.get(folder);
    // `fresh` skips the cache: a retry exists precisely because the cached plan
    // (and the signer host it points at) stopped working.
    if (!fresh && cached && cached.expires > Date.now()) {
      // A cache hit is the fast path and has to stay cheap, so it reports its own
      // (near-zero) timing rather than inheriting the numbers from when the plan
      // was built.
      recordTiming({ total: Date.now() - started, token: 0, probe: 0, cached: true });
      return { ...cached.plan, timing: { totalMs: Date.now() - started, cached: true } };
    }
    if (fresh) signCache.delete(folder);

    // Collect *every* rendition that answers, not just the best one, so the
    // player can offer a real quality choice (see `masterPlaylist`).
    const probe = await probeRenditions({ folder, fresh });
    const { renditions } = probe;
    ({ refused, answered, unreachable, notFound } = probe);
    probeDiag = {
      counts: probe.counts || null,
      probeError: probe.probeError || "",
      hostStatus: probe.hostStatus || {},
      attemptLog: probe.attemptLog || [],
    };

    // The probe returns on the first answer plus a grace window so playback
    // can start fast; the rest of the ladder keeps arriving behind it. A plan
    // built from that first answer alone can be a single 240p rendition —
    // and because the plan is cached, "start fast" quietly became "watch the
    // whole lecture at 240p". When the ladder is incomplete, give the sweep
    // a bounded moment (3 s, cold resolves only — the result is then cached
    // for everyone) to finish before the plan is minted.
    if (
      renditions.length &&
      renditions.length < HLS_QUALITIES.length &&
      renditions.settled &&
      typeof renditions.settled.then === "function"
    ) {
      let cap = null;
      await Promise.race([
        renditions.settled.catch(() => {}),
        new Promise((resolve) => {
          cap = setTimeout(resolve, 7000);
          if (cap.unref) cap.unref();
        }),
      ]);
      if (cap) clearTimeout(cap);
    }

    if (renditions.length) {
      // Which rendition to *start* on — see `pickStartPoint`. `fresh` and
      // `startLevel` are independent: a retry wants a new *signature* (fresh) and
      // the same *quality* (startLevel). The level is a start point, not a pin —
      // ABR still owns the ladder once playback resumes.
      const best = pickStartPoint(renditions, startLevel);
      const plan = {
        playable: true,
        kind: "hls",
        engine: "hls",
        quality: best.quality,
        // The player loads a master playlist so hls.js exposes one level per
        // rendition; requesting a rendition path directly would pin playback to
        // that single quality forever. That master is built by our own relay:
        // the signer only stores `720/main.m3u8`-style playlists and answers 403
        // to `master.m3u8`, which is exactly how playback died — the plan looked
        // perfect and the manifest request was a 403.
        url: `/api/sign?videoKey=${encodeURIComponent(folder)}&key=master.m3u8&renditions=${encodeURIComponent(
          renditions.map((r) => r.quality).join(",")
        )}`,
        renditions: renditions.map((r) => r.quality),
        reason: "",
      };
      const timing = {
        // At least 1: a fast probe can finish inside one millisecond, and
        // a reported 0 reads as "not measured" — the exact lie the timing
        // instrumentation exists to prevent.
        totalMs: Math.max(1, Date.now() - started),
        tokenMs: Number(probe.tokenMs) || 0,
        probeMs: Number(probe.probeMs) || 0,
        host: best.host ? best.host.replace(/^https:\/\//, "").split("/")[0] : "",
        cached: false,
      };
      recordTiming(timing);
      plan.timing = timing;
      // A successful probe is worth caching: it is the expensive step. Only
      // a complete ladder earns the full window, though — a partial plan is
      // provisional and must re-probe within the minute, not pin a lecture
      // to its lowest rendition for ten.
      signCache.set(folder, {
        plan,
        expires: Date.now() + (renditions.length >= HLS_QUALITIES.length ? 10 * 60 * 1000 : 45 * 1000),
      });
      return plan;
    }
  }

  // A URL we recognise but cannot relay (an unknown host, or a YouTube link
  // whose id would not parse) must not be reported as "not published" — the
  // video plainly exists. Say what actually happened and offer the direct link.
  // No PW folder in the URL and no signature → this is not a PW CDN asset at
  // all (an mp4 on some other host, a playlist we do not recognise). It exists;
  // it just cannot be relayed through this site.
  // DRM before "unrecognised": a /drm/ address *is* a PW CDN asset, it just is
  // not one this site can relay. Saying "hosted outside the PW CDN" about a
  // cloudfront.net URL sends the reader looking for a broken link that works.
  const drmOnly = isDrmUrl(rawUrl);
  const unrecognised = Boolean(rawUrl) && !folder && !isSigned(rawUrl) && !drmOnly;
  // PW did publish a stream and the schedule carries its address; what failed is
  // the *signing* step that turns a folder into playable bytes. Telling the
  // student "PW has not published a video" about a lecture whose `.mpd` is in
  // the schedule is simply untrue, and sends them hunting for a problem that is
  // on our side of the fence.
  // A 404 from every signer really does mean "this video has no such rendition",
  // which is what the old message described. A 401/403, or a signer we could not
  // reach at all, is a failure on the signing step — never "PW did not publish
  // this", because the schedule hands us the address of a recording that exists.
  const published = Boolean(rawUrl) && Boolean(folder) && !unrecognised;
  const refusalReason = refused
    ? "This lecture's recording exists and its address is in the schedule, but Physics Wallah's signing service refuses to mint a playable link for it (401/403). This site holds only a guest PW session, so it cannot sign this one. Its notes and DPPs still open and download normally."
    : answered
      ? "This lecture's recording exists, but Physics Wallah's signing service returned no usable playlist for it. This is usually temporary — try again in a moment."
      : "This lecture's recording exists, but Physics Wallah's signing service could not be reached to mint a playable link. Your notes and DPPs are unaffected. Reloading the page retries the signer.";
  // Pure 404 — every signer, PW's own hosts included, says the
  // rendition is not there — really is "not published". A 404 mixed
  // with refusals or silence is a signing outage in a 404 coat (a
  // proxy lane returns its first upstream rejection, which may be a
  // 404 that says nothing about this lecture).
  const pureNotFound = Boolean(notFound && !refused && !answered && !unreachable);
  // A schedule URL with a folder IS a published recording. Unless every
  // signer answered a clean 404 (pureNotFound), an empty probe is a
  // signing-side failure — including the all-zero tallies case, where
  // the probe budget or the refusal memo starved the walk before any
  // fetch could classify itself. That case used to fall through to
  // "PW has not published", which is a false claim about a recording
  // whose address the schedule just handed us (the November 2026
  // regression, when the Vercel lane's tallies came back zeroed).
  const signingFailure = published && !pureNotFound;

  // A signing failure while we hold only the built-in fallback token is not
  // this lecture's refusal: every public guest-token mint is down (that is
  // the November 2026 outage — vidcloud 502, streamvideo 500, studyspark
  // denying), so *no* lecture can be signed. Mark it as the temporary,
  // retryable outage it is; the old wording told the student this one
  // lecture "cannot be signed", which strands them on a message that stops
  // being true the minute a relay comes back.
  let signerDown = false;
  let tokenSource = "";
  if (signingFailure) {
    try {
      const { source } = await resolveToken();
      tokenSource = source || "";
      signerDown = source === "built-in fallback" || /\(stale\)$/.test(source || "");
    } catch {
      /* token state unknown: keep the per-lecture explanation */
    }
  }
  const outageReason =
    "Physics Wallah's signing relays are not answering right now, so lectures cannot be signed at the moment. This is a temporary outage on the signing side — not a problem with this lecture — and this page keeps retrying on its own. The notes and DPPs for this chapter still open and download normally.";

  return {
    playable: false,
    kind: drmOnly ? "drm" : unrecognised ? "external" : kind,
    engine: null,
    url: "",
    reason: drmOnly
      ? "This lecture is DRM-protected (Widevine). Physics Wallah encrypts these recordings and issues a per-device licence, so the stream cannot be relayed through this site. Open it in the PW app or on pw.live with a subscribed account. The lecture's notes and DPPs still open here."
      : unrecognised
      ? "This lecture is hosted outside the PW CDN, so it cannot be relayed here. Use the source player link to watch it."
      : signingFailure
        ? signerDown
          ? outageReason
          : refusalReason
        : "PW has not published a playable stream for this lecture. It is either an upcoming live class, a notes-only entry, or a video the source has not finished processing — try an older lecture from the same chapter.",
    external: unrecognised || drmOnly ? rawUrl : "",
    // Structured, so the player can label it without string-matching prose.
    drm: drmOnly,
    signerDown,
    ...(signerDown ? { retryAfter: 15 } : null),
    // Support diagnostics: how the signer walk went, never the token itself.
    ...(signingFailure
      ? {
          diag: {
            refused: probeDiag?.counts?.refused ?? (refused ? 1 : 0),
            notFound: probeDiag?.counts?.notFound ?? (notFound ? 1 : 0),
            answered: probeDiag?.counts?.answered ?? (answered ? 1 : 0),
            unreachable: probeDiag?.counts?.unreachable ?? (unreachable ? 1 : 0),
            probeError: probeDiag?.probeError || "",
            hosts: probeDiag?.hostStatus || {},
            attempts: probeDiag?.attemptLog || [],
            tokenFromRelay: Boolean(tokenSource) && tokenSource !== "built-in fallback",
          },
        }
      : null),
    sourceUrl: rawUrl || "",
  };
}

export { attachmentUrl, mapVideo, mapDoc };
