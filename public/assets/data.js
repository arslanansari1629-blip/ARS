/* Data access layer: server API first, live browser relay fallback second. */

import { upstream, normalizeCatalog, normalizeSearch, normalizeBatch, normalizeChapters, normalizeContents, normalizeAnnouncements, normalizeSchedule, UPSTREAM } from "./client-api.js";

async function getJson(path) {
  // A hung server call used to leave pages on their skeleton forever: the
  // function may take up to a minute upstream, and "not loading" is what a
  // student calls a spinner with no deadline. Twenty-five seconds is far
  // beyond a healthy answer; past it, the relay fallback (or an honest
  // error with a retry) beats silence.
  const res = await fetch(path, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(25000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!data) throw new Error(`Empty response (${res.status})`);
  if (data.success === false && !data.needsProxy) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

const browserSubjectCache = new Map();
const browserId = (value) => {
  if (!value) return "";
  if (typeof value === "object") return String(value._id || value.id || "");
  return String(value);
};

/**
 * Resolve the public subject slug only when the browser relay is needed. The
 * server route does the same resolution itself; this is the equivalent fallback
 * for networks where the server cannot reach PW but the browser can.
 */
async function browserSubjectRefs(batch, subject) {
  const asked = String(subject || "");
  if (/^[0-9a-f]{24}$/i.test(asked)) return { batchSubjectId: asked, subjectId: asked };
  const key = `${batch}:${asked}`;
  const cached = browserSubjectCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  try {
    const info = await loadBatch(batch);
    const match = (info?.subjects || []).find((s) => {
      const genericId = browserId(s.subjectId);
      return [s.slug, s.id, genericId, s.subjectId && s.subjectId.slug].filter(Boolean).includes(asked);
    });
    if (match) {
      const refs = {
        batchSubjectId: browserId(match.id) || browserId(match.subjectId) || asked,
        subjectId: browserId(match.subjectId) || browserId(match.id) || asked,
      };
      browserSubjectCache.set(key, { value: refs, expires: Date.now() + 5 * 60 * 1000 });
      return refs;
    }
  } catch {
    // The original reference still gets a chance through the relay.
  }
  return { batchSubjectId: asked, subjectId: asked };
}

/**
 * Run a server route; if the server cannot reach the upstream API (blocked
 * network / datacenter IP), fetch the same JSON in the browser and normalise.
 * `upstreamPath` may return several paths; they are tried in order so the
 * legacy relay remains compatible while the current v2 route is available.
 */
async function fetchData(serverPath, upstreamPath, normalizer) {
  let serverError = null;
  try {
    const data = await getJson(serverPath);
    if (!data.needsProxy) return data;

    // An auth refusal is final. The browser relay presents the same guest
    // credential the server just presented, so it will be refused in exactly the
    // same way — retrying it wastes a round trip and, worse, turns a clear
    // "PW will not serve this to guests" into a vague relay error.
    if (data.auth) {
      const err = new Error(data.reason || "Physics Wallah is not serving this to guests right now.");
      err.auth = true;
      throw err;
    }
  } catch (err) {
    serverError = err;
  }

  const requested = typeof upstreamPath === "function" ? await upstreamPath() : upstreamPath;
  const paths = Array.isArray(requested) ? requested : [requested];
  let json = null;
  let relayError = null;
  for (const path of paths) {
    try {
      const candidate = await upstream(path);
      if (candidate && candidate.success === false) {
        relayError = new Error(candidate.error || "Upstream refused the request");
        continue;
      }
      json = candidate;
      break;
    } catch (err) {
      relayError = err;
    }
  }
  if (!json) throw relayError || new Error("Physics Wallah did not answer just now.");
  // Normalisers may finish the job themselves: the relay path has to call
  // `GetPdf` for keyless attachments before the list is complete (see
  // `client-api.js`), so this is awaited rather than assumed synchronous.
  const out = await normalizer(json);
  return out;
}

/**
 * Query string for the catalogue filters.
 *
 * These are sent to the server, not applied here: the catalogue is 14,201 rows
 * over 711 pages, and filtering the twenty already on screen is not filtering.
 * An empty value is omitted so the routes keep their cacheable default shape.
 */
function catalogQuery({ page = 1, term = "", lang = "", price = "", sort = "" } = {}) {
  const qs = new URLSearchParams();
  if (term) qs.set("search", term);
  if (lang) qs.set("lang", lang);
  if (price && price !== "all") qs.set("price", price);
  if (sort && sort !== "default") qs.set("sort", sort);
  if (page && page !== 1) qs.set("page", String(page));
  return qs.toString();
}

export async function loadCatalog(page = 1, filters = {}) {
  const query = catalogQuery({ ...filters, page });
  const search = filters.term || filters.lang || (filters.price && filters.price !== "all");
  return fetchData(
    `/api/batches${query ? `?${query}` : ""}`,
    `/AllBatches?page=${page}`,
    // A filtered listing comes back in the search shape (one page of best hits),
    // so it must be normalised the same way or the pager loses its totals.
    (json) => (search ? normalizeSearch(json, page) : normalizeCatalog(json, page))
  );
}

export async function searchBatches(term, filters = {}) {
  const query = catalogQuery({ ...filters, term });
  return fetchData(
    `/api/batches?${query}`,
    `/searchBatch?name=${encodeURIComponent(term)}`,
    (json) => normalizeSearch(json)
  );
}

/** Languages and price counts for the filter controls. */
export async function loadFacets() {
  const data = await getJson("/api/batches?facets=1");
  return {
    languages: Array.isArray(data.languages) ? data.languages : [],
    prices: data.prices || { free: 0, paid: 0, total: 0 },
  };
}

export async function loadBatch(id) {
  return fetchData(
    `/api/batch?id=${encodeURIComponent(id)}`,
    `/BatchInfo?BatchId=${encodeURIComponent(id)}&Type=details`,
    (json) => normalizeBatch(json, id)
  );
}

/**
 * Header-only variant of `loadBatch`: the shipped catalogue row, no upstream
 * call. The batch page paints its hero from this and then asks for the full
 * record, so a slow `/BatchInfo` costs the subject list — not the whole page.
 */
export async function loadBatchHeader(id) {
  try {
    const data = await getJson(`/api/batch?header=1&id=${encodeURIComponent(id)}`);
    if (data && data.batch && Array.isArray(data.batch.subjects) === false) {
      return { batch: { ...data.batch, subjects: [] }, headerOnly: true };
    }
    return null;
  } catch {
    return null;
  }
}

export async function loadChapters(batch, subject) {
  return fetchData(
    `/api/contents?batch=${encodeURIComponent(batch)}&subject=${encodeURIComponent(subject)}`,
    async () => {
      const refs = await browserSubjectRefs(batch, subject);
      return [
        `/v1/batches/${encodeURIComponent(batch)}/subject/${encodeURIComponent(refs.batchSubjectId)}/topics?page=1`,
        `/v2/batches/${encodeURIComponent(batch)}/subject/${encodeURIComponent(refs.batchSubjectId)}/topics?page=1`,
        `/SubjectInfo?BatchId=${encodeURIComponent(batch)}&SubjectId=${encodeURIComponent(refs.subjectId)}&page=1`,
      ];
    },
    (json) => normalizeChapters(json)
  );
}

export async function loadContents(batch, subject, topic, type) {
  let relaySubject = subject;
  return fetchData(
    `/api/contents?batch=${encodeURIComponent(batch)}&subject=${encodeURIComponent(subject)}&topic=${encodeURIComponent(topic)}&type=${encodeURIComponent(type)}`,
    async () => {
      const refs = await browserSubjectRefs(batch, subject);
      relaySubject = refs.subjectId;
      const tag = `&tag=${encodeURIComponent(topic)}`;
      return [
        `/TopicInfo?BatchId=${encodeURIComponent(batch)}&SubjectId=${encodeURIComponent(refs.subjectId)}&TopicId=${encodeURIComponent(topic)}&ContentType=${encodeURIComponent(type)}&page=1`,
        `/v2/batches/${encodeURIComponent(batch)}/subject/${encodeURIComponent(refs.batchSubjectId)}/contents?page=1&contentType=${encodeURIComponent(type)}${tag}`,
      ];
    },
    // The relay has to be told which batch and subject the attachments belong
    // to: resolving a keyless PDF means calling `GetPdf` with all four ids.
    (json) => normalizeContents(json, type, batch, relaySubject)
  );
}

export async function loadAnnouncements(batch) {
  return fetchData(
    `/api/lecture?batch=${encodeURIComponent(batch)}&announcements=1`,
    `/BatchInfo?BatchId=${encodeURIComponent(batch)}&Type=announcement&page=1`,
    (json) => normalizeAnnouncements(json)
  );
}

/**
 * One read of the Khazana program surface.
 *
 * `what` is the level: subjects · chapters · topics · sections · contents. Every
 * one goes through `/api/batch?khazana=<what>`, which is our own proxy against
 * PW's v1/v2 program routes — never a third-party relay and never the batch-id
 * routes, which 404 for a program id.
 *
 * Throws on a refused read so callers can keep their existing error branches.
 */
export async function loadKhazana(programId, what, params = {}) {
  const qs = new URLSearchParams({
    id: programId,
    khazana: what,
    // `program=` means "the id above *is* an archive id, skip the lookup". That is
    // right for every level below the program, and wrong for the pointer read,
    // where the id is a *batch* and the whole question is which archive it names.
    // Sending it unconditionally made `?khazana=1` answer with the batch id as its
    // own archive — a pointer that resolves to nothing.
    ...(what === "1" ? {} : { program: programId }),
    ...Object.fromEntries(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null && String(v) !== "")
    ),
  });
  const res = await fetch(`/api/batch?${qs.toString()}`, { headers: { accept: "application/json" } });
  const data = await res.json();
  if (!data || data.success === false) {
    throw new Error((data && (data.error || data.note)) || "The archive did not answer.");
  }
  return data;
}

/**
 * Is a Khazana archive linked to this batch, and if so which one?
 *
 * This has to exist as its own call because the *header* payload cannot answer
 * it. The shipped catalogue row carries no `khazanaProgramId` — the pointer only
 * ever arrives with the live `/BatchInfo` document — so a tab that trusts the
 * header's `batch.khazana` concludes "no archive" on every batch on the site and
 * never spends the one read that would prove otherwise. That is exactly the bug
 * this replaces: the Khazana tab said "No linked archive" for Lakshya JEE 2025,
 * whose pointer is `62cd3a81c521a200190acaca` and whose archive has 17,000
 * lectures behind it.
 *
 * `?khazana=1` answers the state without content, so this is cheap.
 */
export async function loadKhazanaPointer(id) {
  const data = await loadKhazana(id, "1");
  const state = (data.khazana && data.khazana.state) || "none";
  return { programId: data.programId || "", state, verdict: data.khazana || null };
}

export async function loadLecture(batch, subject, id) {
  return fetchData(
    `/api/lecture?batch=${encodeURIComponent(batch)}&subject=${encodeURIComponent(subject)}&id=${encodeURIComponent(id)}`,
    `/Schedule?BatchId=${encodeURIComponent(batch)}&SubjectId=${encodeURIComponent(subject)}&ContentId=${encodeURIComponent(id)}`,
    (json) => normalizeSchedule(json, id, batch, subject)
  );
}

export { UPSTREAM };
