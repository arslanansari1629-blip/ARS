/**
 * `GET /api/stream?action=eduhub-media&u=<signed upstream url>` — the
 * ARS advance proxy for EduHubPi-lane media.
 *
 * Why this exists: EduHubPi resolves a lecture into a *signed* upstream
 * URL (`stream_url`) and also offers its own stream proxy on a free-tier
 * Render host (`playback_url`). Handing the browser that Render URL
 * makes every segment of a two-hour lecture ride a host that sleeps
 * after ~15 idle minutes and answers from another continent. This proxy
 * takes the raw signed URL instead and serves it from our own edge:
 * playlists are rewritten so every child request comes back here,
 * segments are piped straight through with range support, and the
 * upstream sees the browser-like fetch metadata its CDN demands
 * (see STREAM_HEADERS in the upstream `aryavidya.py` — the CDN 403s
 * without it).
 *
 * The host allowlist mirrors the upstream service's own
 * (`testwave.cc`, `de5.net`, `pw.live`, `aryavidya.cc` + subdomains):
 * this route must never become an open proxy.
 */

import { cors } from "./http.mjs";

const ALLOWED_SUFFIXES = ["testwave.cc", "de5.net", "pw.live", "aryavidya.cc"];

const STREAM_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  Referer: "https://stream.aryavidya.cc/",
  Origin: "https://stream.aryavidya.cc",
  Accept: "*/*",
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "cross-site",
};

export function isAllowedEduHubMediaUrl(raw) {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = u.hostname.toLowerCase();
    return ALLOWED_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
  } catch {
    return false;
  }
}

function wrap(rawUrl) {
  return `/api/stream?action=eduhub-media&u=${encodeURIComponent(rawUrl)}`;
}

export function rewriteEduHubPlaylist(text, baseUrl) {
  const base = String(baseUrl).split("?")[0];
  return text
    .split("\n")
    .map((line) => {
      const raw = line.trim();
      if (!raw) return line;
      if (raw.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
          try {
            return `URI="${wrap(new URL(uri, base).href)}"`;
          } catch {
            return `URI="${uri}"`;
          }
        });
      }
      try {
        return wrap(new URL(raw, base).href);
      } catch {
        return line;
      }
    })
    .join("\n");
}

export default async function handler(req, res) {
  cors(res, req);
  if (req.method === "OPTIONS") return res.end();

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const target = url.searchParams.get("u") || "";

  if (!isAllowedEduHubMediaUrl(target)) {
    res.statusCode = 403;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    return res.end(JSON.stringify({ success: false, error: "host not allowed" }));
  }

  const headers = { ...STREAM_HEADERS };
  const range = req.headers && (req.headers.range || req.headers.Range);
  if (range) headers.Range = String(range);

  let upstream = null;
  let fetchError = null;
  // Segments are immutable and small: one quick retry absorbs a CDN
  // hiccup instead of surfacing a stall to the player.
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      upstream = await fetch(target, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(30000),
        cache: "no-store",
      });
      fetchError = null;
      if (![429, 502, 503, 504].includes(upstream.status) || tries === 1) break;
      await upstream.arrayBuffer().catch(() => {});
      upstream = null;
    } catch (err) {
      fetchError = err;
      upstream = null;
    }
    if (tries === 0) await new Promise((r) => setTimeout(r, 250));
  }

  if (!upstream) {
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    return res.end(
      JSON.stringify({
        success: false,
        error: fetchError?.message || "media host unreachable",
        hint: "The CDN did not answer. The player asks for a fresh plan on its own.",
      })
    );
  }

  if (!upstream.ok && upstream.status !== 206) {
    res.statusCode = upstream.status;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    return res.end(
      JSON.stringify({
        success: false,
        error: `media host answered ${upstream.status}`,
        hint: "The signature on this URL may have expired: reload the lecture for a fresh plan.",
      })
    );
  }

  const type = upstream.headers.get("content-type") || "";
  // Only a likely playlist is read as text; segments stream untouched.
  const maybePlaylist = /\.m3u8($|\?)/i.test(target) || /mpegurl/i.test(type);
  const text = maybePlaylist ? await upstream.text().catch(() => "") : "";
  const isPlaylist = text.trimStart().startsWith("#EXTM3U");

  if (isPlaylist) {
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    return res.end(rewriteEduHubPlaylist(text, target));
  }

  res.statusCode = upstream.status;
  res.setHeader("Content-Type", type || "application/octet-stream");
  // Signed segments are immutable until the signature dies (~3 h);
  // cache well inside that, like the upstream proxy does.
  res.setHeader("Cache-Control", "public, max-age=600");
  const length = upstream.headers.get("content-length");
  if (length) res.setHeader("Content-Length", length);
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) res.setHeader("Content-Range", contentRange);

  if (!upstream.body) return res.end(Buffer.from(await upstream.arrayBuffer()));
  const reader = upstream.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(Buffer.from(value));
  }
  return res.end();
}
