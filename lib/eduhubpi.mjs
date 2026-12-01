/**
 * EduHubPi resolve lane — the public video API behind stream.aryavidya.cc
 * (`eduhubpi-video-api.onrender.com`, source: github.com/edu-dwlu/eduhubpi-video-api).
 *
 * Why this lane exists: PW's own signing relays (vidcloud / studyspark /
 * streamvideo) and every public guest-token mint went down together in
 * November 2026 — the site was left holding only the built-in fallback
 * token, which every signer answers 403. Without a signature there is no
 * playback at all, because PW's CloudFront URLs are useless unsigned.
 *
 * EduHubPi resolves a PW lecture (video id + batch id) into a signed HLS
 * stream on its own infrastructure and serves it through a CORS-open
 * proxy (`Access-Control-Allow-Origin: *`). It is a public, unauthenticated
 * API by design ("No env vars required"), so this lane simply *asks* it —
 * the same way our other signer lanes ask their hosts. It is a fallback:
 * our own signer ladder always runs first, and this lane is consulted
 * only when every door of ours has refused.
 *
 * Answers are cached in-process: a warm EduHubPi cache answers in
 * ~100 ms, a cold resolve takes ~15–30 s, and an upstream "E2E job"
 * answers `status: "processing"` — which this lane reports as
 * retryable so the player keeps asking instead of dead-ending.
 */

const EDUHUBPI_BASE = "https://eduhubpi-video-api.onrender.com";

/** videoId -> { url, streamUrl, expires } */
const cache = new Map();
/** How long a resolved playback URL is trusted locally (their signed
 *  URLs live ~3 h; stay well inside that). */
const CACHE_MS = 30 * 60 * 1000;
/** Negative answers are re-asked soon: their side negative-caches for
 *  5 min, and a lecture that fails once is usually a burst, not a verdict. */
const NEGATIVE_MS = 60 * 1000;
const negatives = new Map();

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/**
 * Ask EduHubPi to resolve one PW lecture.
 *
 * @param {string} videoId  PW schedule/content id (24-hex)
 * @param {string} batchId  PW batch id (24-hex)
 * @param {{ timeoutMs?: number, force?: boolean }} [opts]
 * @returns {Promise<null | { url: string, streamUrl: string, expiresAt: number|null }
 *                 | { processing: true, progress: number|null }>}
 *   `null` when the lane has nothing for this lecture.
 */
/** videoId -> in-flight background long resolve. A cold EduHubPi
 *  resolve takes 25-90 s (their upstream POST alone is ~19-25 s), far
 *  beyond one request's lane cap. When a capped ask times out, this
 *  background ask keeps holding the line on their side: it registers
 *  the E2E job / fills their cache, so the player's next poll answers
 *  in milliseconds instead of starting another cold chain. */
const backgroundResolves = new Map();

export async function resolveViaEduHubPi(videoId, batchId, { timeoutMs = 55000, force = false, title = "", poster = "", subjectId = "", topicId = "", background = false } = {}) {
  const vid = String(videoId || "");
  const bid = String(batchId || "");
  if (!/^[0-9a-f]{24}$/i.test(vid)) return null;

  const hit = cache.get(vid);
  if (!force && hit && hit.expires > Date.now()) {
    return { url: hit.url, streamUrl: hit.streamUrl, expiresAt: hit.expiresAt, drm: Boolean(hit.drm) };
  }
  const neg = negatives.get(vid);
  if (!force && neg && neg > Date.now()) return null;

  const qs = new URLSearchParams({ video_id: vid });
  if (/^[0-9a-f]{24}$/i.test(bid)) qs.set("batch_id", bid);
  // Title + poster ride along: their resolver passes them to its own
  // player flow (the metadata its cache warms against), and a resolve
  // that names the lecture resolves measurably more reliably than a
  // bare id on lectures whose upstream doc is thin.
  if (title) qs.set("title", String(title).slice(0, 200));
  if (poster) qs.set("poster", String(poster).slice(0, 500));
  // The full resolve protocol also accepts the lecture's subject/topic
  // ids (the same hints their own play page carries as hidden fields);
  // forward them whenever the caller knows them.
  if (subjectId) qs.set("subject_id", String(subjectId).slice(0, 100));
  if (topicId) qs.set("topic_id", String(topicId).slice(0, 100));
  if (force) qs.set("force", "1");

  let data = null;
  try {
    const res = await fetch(`${EDUHUBPI_BASE}/api/videos/resolve?${qs}`, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      redirect: "follow",
      signal: AbortSignal.timeout(Math.max(5000, timeoutMs)),
      cache: "no-store",
    });
    data = await res.json().catch(() => null);
    if (!res.ok && !data) return null;
  } catch {
    // A timeout here usually means a cold resolve is still running on
    // their side; the next ask hits their in-flight lock/cache. Report
    // "processing" so the player retries instead of giving up — and
    // leave a background ask holding the line (see above) so their
    // cache actually fills while the player polls.
    if (!background) warmEduHubPiResolve(vid, bid, { title, poster, subjectId, topicId });
    return { processing: true, progress: null };
  }

  if (data && data.status === "processing") {
    // Their job protocol says how soon to ask again (`poll_ms`, 2000)
    // and how far along the job is — surface both so the player polls
    // at the service's own cadence and can show real progress.
    return {
      processing: true,
      progress: Number.isFinite(data.progress) ? data.progress : null,
      pollMs: Number.isFinite(data.poll_ms) && data.poll_ms > 0 ? Number(data.poll_ms) : null,
    };
  }

  // Deterministic upstream breakage ("API Failed" on their side, the
  // same answer their own player gets): they negative-cache it for
  // ~20 min and say so. Report it as broken, not as a generic refusal,
  // so the player stops re-arming the resolve storm and says why.
  if (data && data.upstream_broken) {
    negatives.set(vid, Date.now() + NEGATIVE_MS);
    return {
      broken: true,
      recheckIn: Number.isFinite(data.recheck_in) ? Number(data.recheck_in) : null,
    };
  }

  // Circuit-breaker open on their side: a short retryable pause, not a
  // verdict on this lecture. Treat it like a job still warming up.
  if (data && data.retryable && Number.isFinite(data.retry_after)) {
    return { processing: true, progress: null, pollMs: Math.max(1000, Number(data.retry_after) * 1000) };
  }

  const url = data && data.ok && data.playback_url ? String(data.playback_url) : "";
  if (!url) {
    negatives.set(vid, Date.now() + NEGATIVE_MS);
    return null;
  }

  const expiresAt = Number(data.expires_at) > 0 ? Number(data.expires_at) * 1000 : null;
  const drm = Boolean(data.drm && data.drm.has_drm);
  cache.set(vid, {
    url,
    streamUrl: data.stream_url ? String(data.stream_url) : "",
    expiresAt,
    drm,
    expires: Date.now() + CACHE_MS,
  });
  return { url, streamUrl: data.stream_url ? String(data.stream_url) : "", expiresAt, drm };
}

/** batchId -> last index-warm kick (ms). Their index pass harvests a
 *  whole batch and pre-resolves every lecture into their cache, so one
 *  kick per batch per window turns later lecture opens into <100 ms
 *  cache hits. The kick is fire-and-forget: it never blocks playback. */
const indexKicks = new Map();
const INDEX_KICK_MS = 10 * 60 * 1000;

export async function warmEduHubPiIndex(batchId, { timeoutMs = 8000 } = {}) {
  const bid = String(batchId || "");
  if (!/^[0-9a-f]{24}$/i.test(bid)) return false;
  const last = indexKicks.get(bid) || 0;
  if (Date.now() - last < INDEX_KICK_MS) return false;
  indexKicks.set(bid, Date.now());
  try {
    const res = await fetch(`${EDUHUBPI_BASE}/api/index?batch_id=${encodeURIComponent(bid)}`, {
      method: "POST",
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(Math.max(3000, timeoutMs)),
      cache: "no-store",
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * The plan URL for a lane-resolved lecture: our own advance proxy
 * (`lib/eduhub-media.mjs`) carrying their raw signed `stream_url`, so
 * segments ride our edge instead of their free-tier proxy host. Falls
 * back to their `playback_url` when no raw stream URL was returned.
 */
export function eduhubPlanUrl(got) {
  if (!got) return "";
  if (got.streamUrl) {
    return `/api/stream?action=eduhub-media&u=${encodeURIComponent(got.streamUrl)}`;
  }
  return got.url || "";
}

/**
 * Fire-and-forget long resolve (90 s) that fills EduHubPi's cache and
 * registers its background job. Deduped per video; never throws.
 */
export function warmEduHubPiResolve(videoId, batchId, opts = {}) {
  const vid = String(videoId || "");
  if (!/^[0-9a-f]{24}$/i.test(vid)) return false;
  if (backgroundResolves.has(vid)) return false;
  const job = resolveViaEduHubPi(vid, batchId, { ...opts, timeoutMs: 90000, background: true })
    .catch(() => null)
    .finally(() => backgroundResolves.delete(vid));
  backgroundResolves.set(vid, job);
  return true;
}
