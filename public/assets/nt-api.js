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
    const jsonFailure = failures.find((reason) => reason?.ntData);
    if (jsonFailure) {
      error.ntData = jsonFailure.ntData;
      error.ntOrigin = jsonFailure.ntOrigin;
    }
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

/** Return the same-origin relay for a final Dash.js request URL.
 * Dash.js has already resolved BaseURLs and substituted template tokens when
 * this runs, so relaying here preserves nested/multiple BaseURLs and avoids
 * asking a CDN for a relative `/api/...` path. Non-GET license requests are
 * deliberately left alone by ntDashRequestModifier. */
export function ntDashRequestUrl(raw, origin = "") {
  if (typeof raw !== "string" || !raw) return "";
  let current = "";
  try { current = location.origin; } catch { /* non-browser test/import */ }
  const apiOrigin = origin || current;
  let url;
  try {
    const base = typeof location !== "undefined" && location.href ? location.href : `${apiOrigin || NT_MAIN_SITE}/`;
    url = new URL(raw, base);
  } catch {
    return "";
  }
  if (url.origin === current || (apiOrigin && url.origin === apiOrigin)) return "";
  if (!/^https?:$/i.test(url.protocol)) return "";
  // Do not leave an unknown external URL for Dash.js to fetch directly.
  // The server-side relay has the authoritative allowlist and rejects hosts
  // it does not trust, so an external reference fails closed instead.
  const isMpd = /\.mpd$/i.test(url.pathname);
  const isPlaylist = isMpd || /\.m3u8?$/i.test(url.pathname);
  const target = isMpd
    ? `/api/nexttopper?view=playlist&player=1&u=${encodeURIComponent(url.toString())}`
    : isPlaylist
      ? `/api/nexttopper?view=playlist&u=${encodeURIComponent(url.toString())}`
      : `/api/media?url=${encodeURIComponent(url.toString())}`;
  return ntApiUrl(target, apiOrigin || NT_MAIN_SITE);
}

/** Dash.js RequestModifier hook. Only safe media/manifest GETs are relayed;
 * authorization/license POSTs must retain their original method and body. */
export function ntDashRequestModifier(request, origin = "") {
  if (!request || typeof request.url !== "string") return request;
  if (request.method && !/^(?:GET|HEAD)$/i.test(request.method)) return request;
  const rewritten = ntDashRequestUrl(request.url, origin);
  if (rewritten) request.url = rewritten;
  return request;
}

/** Install the relay into Dash.js's own request pipeline. Both the XHR and
 * fetch loaders call modifyRequest with the full request (including method)
 * before dispatch. Keep modifyRequestURL untouched: it receives only a URL
 * string and therefore cannot protect a license POST. */
export function ntInstallDashRequestModifier(dashjs, context, origin = "") {
  try {
    const factory = dashjs?.FactoryMaker?.getSingletonFactoryByName?.("RequestModifier");
    if (!factory) return false;
    const modifier = factory(context).getInstance();
    const original = modifier.modifyRequest;
    modifier.modifyRequest = (request) => {
      const result = typeof original === "function" ? original.call(modifier, request) : null;
      const relay = () => ntDashRequestModifier(request, origin);
      return result && typeof result.then === "function" ? result.then(relay) : relay();
    };
    return true;
  } catch {
    return false;
  }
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
