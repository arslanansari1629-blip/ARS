/* Shared Next Toppers transport for the catalogue and the dedicated player.
   The Vercel deployment and the main Cloudflare Worker expose the same API.
   Race them, but only accept real JSON: a Vercel SSO/login page is not a
   successful API answer and must not win the race. */

export const NT_MAIN_SITE = "https://arsvibe.arsvibepw.workers.dev";
export const NT_PLAYER_SITE = "https://arsvibe.vercel.app";

const PRODUCTION_PLAYER_HOSTS = new Set([
  "arsvibe.vercel.app",
  "arsvibe-pw.vercel.app",
  "arsvibe-pw-sepia.vercel.app",
  "arsvibe.arsvibepw.workers.dev",
]);

/** AbortSignal.timeout is absent in a few older browsers. Keep the same
 * bounded-wait contract there instead of letting a dead relay hang forever. */
export function ntTimeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) return AbortSignal.timeout(ms);
  } catch { /* use the controller fallback below */ }
  if (typeof AbortController === "undefined") return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  // Node-based browser tests should not be kept alive by a fallback timer.
  if (typeof timer.unref === "function") timer.unref();
  return controller.signal;
}

export function ntApiOrigins() {
  let current = "";
  try { current = location.origin; } catch { /* non-browser test/import */ }
  return [...new Set([current, NT_MAIN_SITE].filter((origin) => /^https?:\/\//i.test(String(origin || ""))))];
}

/** Fetch and parse one API response. JSON error bodies are returned too: the
 * Next Toppers API uses HTTP 502 for a valid `needsDirect` fallback, and the
 * caller must still be able to hand those exact URLs to the browser. SSO and
 * other HTML responses remain transport failures. */
export async function ntFetchJson(url, { timeoutMs = 6000 } = {}) {
  const controller = typeof AbortController === "undefined" ? null : new AbortController();
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  if (timer && typeof timer.unref === "function") timer.unref();
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json, */*" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch {
      throw new Error(`Next Toppers API returned non-JSON (${res.status})`);
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Next Toppers API returned an invalid JSON body");
    }
    return data;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function firstFulfilled(values) {
  if (typeof Promise.any === "function") return Promise.any(values);
  return new Promise((resolve, reject) => {
    let pending = values.length;
    const errors = [];
    if (!pending) return reject(new Error("No Next Toppers API origin is available"));
    values.forEach((value, index) => Promise.resolve(value).then(resolve, (error) => {
      errors[index] = error;
      pending -= 1;
      if (!pending) reject(new Error(errors.filter(Boolean).map((e) => e?.message || String(e)).join("; ") || "All Next Toppers API origins failed"));
    }));
  });
}

function usableAnswer(data, allowFailure) {
  if (data?.success || data?.locked || data?.drm) return true;
  // Empty folders and explicit browser-direct instructions are useful catalogue
  // answers, but a generic upstream outage must not hide a healthy origin.
  return Boolean(allowFailure && (data?.empty || data?.items?.length || data?.courses?.length));
}

/**
 * Resolve an API path against the current site and the main Worker.
 * `allowFailure` is for catalogue/empty-folder responses, whose valid JSON
 * error/empty shape must be returned rather than treated as a network failure.
 * Playback uses the default: only a playable, locked, or explicit DRM answer
 * can win; a generic failure cannot hide a healthy answer from the other origin.
 */
export async function ntApiRequest(path, { timeoutMs = 6000, allowFailure = false } = {}) {
  const origins = ntApiOrigins();
  if (!origins.length) throw new Error("No Next Toppers API origin is available");
  const attempts = origins.map(async (origin) => {
    const url = new URL(path, `${String(origin).replace(/\/+$/, "")}/`);
    const data = await ntFetchJson(url, { timeoutMs });
    if (usableAnswer(data, allowFailure)) return { data, origin };
    const error = new Error(data?.error || `Next Toppers API answered ${data?.status || "with no playable stream"}`);
    error.ntData = data;
    error.ntOrigin = origin;
    throw error;
  });
  try {
    return await firstFulfilled(attempts);
  } catch (error) {
    // If every origin failed, preserve an explicit needsDirect payload. This
    // is what lets the existing authorised browser fallback run even when the
    // server used HTTP 502 for that instruction.
    const failures = await Promise.all(attempts.map((attempt) => attempt.catch((reason) => reason)));
    const fallback = failures.find((reason) => reason?.ntData?.needsDirect) ||
      (allowFailure ? failures.find((reason) => reason?.ntData) : null);
    if (fallback) return { data: fallback.ntData, origin: fallback.ntOrigin };
    throw error;
  }
}

/** Resolve a relative proxy URL against the API origin that actually answered.
 * This matters on Vercel: a relative /api/... URL must not silently switch the
 * media request back to a different deployment. */
export function ntApiUrl(path, origin) {
  let current = "";
  try { current = location.origin; } catch { /* non-browser */ }
  const base = origin || current || NT_MAIN_SITE;
  return new URL(path, `${String(base).replace(/\/+$/, "")}/`).toString();
}

/** Catalogue clicks use the requested Vercel player when the catalogue is
 * served by a known production host or the main Worker. Preview and local
 * development stay on their own origin so the new deployment can be tested
 * without accidentally sending the tester to production. */
export function ntPlayerUrl(search = "", path = "/ntwatch") {
  let current = "";
  try { current = location.origin; } catch { /* non-browser */ }
  let hostname = "";
  try { hostname = new URL(current).hostname; } catch { /* non-browser */ }
  const production = !current || PRODUCTION_PLAYER_HOSTS.has(hostname);
  const url = new URL(path, production ? NT_PLAYER_SITE : current);
  url.search = String(search || "").replace(/^\?/, "");
  return url.toString();
}
