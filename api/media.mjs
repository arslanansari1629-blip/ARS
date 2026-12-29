import { cors } from "../lib/http.mjs";
import { maintenanceGate } from "../lib/maintenance.mjs";

/**
 * GET /api/media?id=<fileId>[&base=...]        → relay a PW PDF / image
 * GET /api/media?url=<absolute url>            → relay any allowed asset
 *
 * Upstream assets live on static.pw.live and CloudFront, which send no CORS
 * headers, so PDFs and thumbnails are streamed through our own origin.
 * HTTP Range is forwarded so big PDFs stream progressively.
 */

const ALLOWED = [
  "pw.live",
  "cloudfront.net",
  "learnxpw.site",
  "penpencil",
  "static.pw.live",
  "d2bps9p1kiy4ka.cloudfront.net",
  // The Allen section's upstream (catalogue/assets relay for /allen).
  "streamhope.cc.cd",
  "nexthope.sbs",
  // Next Toppers playback hosts (also used by the NT playlist rewriter).
  "vdocipher.com",
  "classplusapp.com",
  "s3.amazonaws.com",
  // Allen's own asset/stream CDN (lecture thumbnails, resolved streams).
  "allen.in",
  // Allen's live platform host and its segment CDNs.
  "allenbpms.in",
  "akamaized.net",
  "akamaihd.net",
];

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

export function allowed(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return ALLOWED.some((h) => {
      // Keep the historical penpencil TLD support without allowing a host
      // such as evilcloudfront.net to pass a substring check.
      if (h === "penpencil") return /(^|\.)penpencil\.[a-z]{2,}$/i.test(host);
      if (h === "s3.amazonaws.com") return /(^|\.)s3(?:\.[a-z0-9-]+)?\.amazonaws\.com$/i.test(host);
      return host === h || host.endsWith(`.${h}`);
    });
  } catch {
    return false;
  }
}

const VIDEO_FILE = /\.(?:ts|m4s|mp4|m4a|aac|webm|ogg|mov|m3u8|mpd|key)$/i;
const DOCUMENT_FILE = /\.(?:pdf|png|jpe?g|webp|gif|svg|woff2?)$/i;
const SIGNED_PARAM = /^(?:sig|signature|expires|exp|token|key|policy|x-amz-signature|x-amz-credential|x-amz-date|x-amz-expires|cloudfront-policy|cloudfront-signature|cloudfront-key-pair-id|key-pair-id)$/i;

/** Signed playback and every video response stay out of shared/browser
 * caches. Only ordinary documents/images/fonts retain the old public cache;
 * unknown binary and extensionless responses are safer uncached too. */
/** Extensionless Next Toppers quality downloads are MP4 even when CloudFront
 *  labels the binary as a generic octet-stream. Give the native video player
 *  the correct MIME type without changing ordinary document relays. */
export function mediaContentType(target, upstreamType = "") {
  try {
    const path = new URL(target).pathname;
    if (/\/file_library\/videos\/download(?:\/|$)/i.test(path)
      && /^(?:application|binary)\/octet-stream/i.test(upstreamType)) return "video/mp4";
    // Some Next Toppers CloudFront origins answer a TS request with a
    // generic/text MIME when the response-content-type hint is used. The
    // bytes are still MPEG-TS; do not hand that incorrect type to HLS.js.
    if (/\.ts$/i.test(path) && /^(?:application\/octet-stream|text\/plain)(?:\s*;|$)/i.test(upstreamType)) {
      return "video/mp2t";
    }
  } catch { /* the caller has already validated the target URL */ }
  return upstreamType;
}

/**
 * A few Next Toppers TS origins return 500 for the ordinary media request but
 * answer the same public object when CloudFront's response-content-type hint
 * is application/octet-stream. Retry only that narrow, non-authorization case.
 * In particular, never turn a 401/403/422 lock or DRM refusal into a new
 * request: those responses must remain authorization results.
 */
function mediaRetryTarget(target) {
  try {
    const url = new URL(target);
    if (!/\.(?:ts|m4s)$/i.test(url.pathname)) return "";
    if (url.searchParams.has("response-content-type")) return "";
    url.searchParams.set("response-content-type", "application/octet-stream");
    return url.toString();
  } catch {
    return "";
  }
}

async function fetchMedia(target, headers) {
  const request = (url) => fetch(url, {
    headers,
    redirect: "follow",
    signal: AbortSignal.timeout(30000),
  });
  let upstream;
  let retried = false;
  try {
    upstream = await request(target);
  } catch (error) {
    const retry = mediaRetryTarget(target);
    if (!retry) throw error;
    upstream = await request(retry);
    retried = true;
  }
  if ((!upstream.ok && upstream.status !== 206 && upstream.status >= 500)) {
    const retry = mediaRetryTarget(target);
    if (retry) {
      try { upstream.body?.cancel?.(); } catch { /* the failed body is disposable */ }
      upstream = await request(retry);
      retried = true;
    }
  }
  return { upstream, retried };
}

export function mediaCacheControl(target, contentType = "") {
  let signed = false;
  let video = /video|mpegurl|dash\+xml/i.test(contentType);
  let document = /application\/pdf|image\/|font\//i.test(contentType);
  try {
    const url = new URL(target);
    video ||= VIDEO_FILE.test(url.pathname);
    document ||= DOCUMENT_FILE.test(url.pathname);
    signed = [...url.searchParams.keys()].some((key) => SIGNED_PARAM.test(key));
  } catch {
    signed = true;
  }
  return !signed && !video && document ? "public, max-age=3600, s-maxage=86400" : "private, max-age=0, no-store";
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.end();
  if (await maintenanceGate(req, res)) return;

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  let target = url.searchParams.get("url") || "";

  if (!target) {
    const id = url.searchParams.get("id");
    const base = url.searchParams.get("base") || "https://static.pw.live/";
    if (id) target = `${base.replace(/\/+$/, "")}/${String(id).replace(/^\/+/, "")}`;
  }

  if (!target || !allowed(target)) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    return res.end(JSON.stringify({ success: false, error: "A valid asset url or id is required" }));
  }

  try {
    const headers = { "User-Agent": UA, Accept: "*/*" };
    if (req.headers.range) headers.Range = req.headers.range;

    const { upstream, retried } = await fetchMedia(target, headers);

    if (!upstream.ok && upstream.status !== 206) {
      res.statusCode = upstream.status === 404 ? 404 : 502;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      return res.end(
        JSON.stringify({ success: false, error: `Upstream returned ${upstream.status}` })
      );
    }

    const upstreamType = upstream.headers.get("content-type") || "application/octet-stream";
    const type = retried && /\.m4s$/i.test(new URL(target).pathname)
      ? "video/mp4"
      : mediaContentType(target, upstreamType);
    cors(res);
    res.statusCode = upstream.status;
    res.setHeader("Content-Type", type);
    res.setHeader("Cache-Control", mediaCacheControl(target, type));

    for (const h of ["content-length", "content-range", "accept-ranges", "last-modified", "etag"]) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!res.getHeader("accept-ranges")) res.setHeader("Accept-Ranges", "bytes");

    if (req.method === "HEAD" || !upstream.body) return res.end();

    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ success: false, error: err?.message || "Asset relay failed" }));
    } else {
      res.end();
    }
  }
}
