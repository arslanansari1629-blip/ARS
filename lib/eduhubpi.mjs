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
export async function resolveViaEduHubPi(videoId, batchId, { timeoutMs = 55000, force = false, title = "", poster = "" } = {}) {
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
    // "processing" so the player retries instead of giving up.
    return { processing: true, progress: null };
  }

  if (data && data.status === "processing") {
    return { processing: true, progress: Number.isFinite(data.progress) ? data.progress : null };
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
