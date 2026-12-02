/**
 * `GET /api/sign?videoKey=&key=` — the HLS signing relay.
 *
 * PW hands out a *folder* (an object prefix), not a playable URL: the playlist,
 * the AES key and the segments are all minted by a partner signer that answers
 * only for real client traffic. This is the one place those halves meet — the
 * player asks our origin, we sign upstream, and the bytes come back through us.
 * That is what makes a lecture playable without sending the viewer to another
 * site, and what keeps the player free of CORS problems.
 *
 * Two behaviours are load-bearing and were both bugs once:
 *   1. the signer must receive the anonymous guest token, or it answers 401;
 *   2. a playlist must be read as text and rewritten, never streamed raw — a raw
 *      playlist leaves the browser requesting relative variants it cannot reach.
 */

import { credentialLadder, pwHeaders } from "../lib/pw-auth.mjs";
import { masterPlaylist } from "./api-data.mjs";
import { recordSignerResult, recordRelayFailure, rankSigners } from "./selfheal.mjs";
import { UPSTREAM_BASE } from "./upstream.mjs";
import { OWN_SIGNER_HOST, isOwnSigner, askOwnSigner } from "./own-signer.mjs";

/** Signer relays, tried in order until one answers. */
const SIGNERS = [
  // Our own signer (worker/signer-worker.js on our Cloudflare account)
  // leads when configured: the partner relays below are other people's
  // Workers with other people's quotas, and vidcloud's owner hitting
  // their plan limit (Cloudflare 1027) is what took every lecture down.
  ...(process.env.ARS_SIGNER_URL
    ? [`${String(process.env.ARS_SIGNER_URL).replace(/\/+$/, "")}/api/v1/videos/get-hls-key`]
    : []),
  // Our own signer, on Cloudflare (lib/own-signer.mjs — runs inside
  // this very Worker and presents our credential to PW's official API
  // directly). It replaced the Vercel lane, whose 402 fair-use wall
  // took every lecture down: no third-party quota stands between this
  // lane and PW any more. The sentinel host is never fetched —
  // `signed` recognises it and calls the signer in process.
  // (`ARS_SIGNER_URL`, when set, still outranks it.)
  OWN_SIGNER_HOST,
  "https://vidcloud.eu.org/api/v1/videos/get-hls-key",
  // learnxpw serves the same penpencil surface from its own backend —
  // and its own site plays lectures with no login, which means its
  // signing lane carries its own credential instead of asking the
  // caller for one. When the partner relays all bot-block this egress
  // (403) and PW direct refuses the public token (401), this is a lane
  // that can still mint. Second only to vidcloud (fast refusal, cheap
  // to open on); the health ranking promotes whichever truly answers.
  "https://www.learnxpw.site/api/v1/videos/get-hls-key",
  "https://proxy.streamvideo.co.in/api/v1/videos/get-hls-key",
  "https://api.studyspark.study/api/penpencil/v1/videos/get-hls-key",
  // PW's own API speaks the same protocol and is the one signer that cannot
  // be rate-limited away by a third party's Cloudflare plan: when every
  // partner relay is down (vidcloud answered Cloudflare 1027 — its owner's
  // worker quota — while streamvideo 500'd and studyspark whitelisted
  // itself), the official hosts plus the credential ladder are the only
  // path left. They want the token as the `authorization` query parameter
  // (see `pwParams`), which `signed` now sends alongside the headers.
  "https://api.penpencil.xyz/v1/videos/get-hls-key",
  "https://api.penpencil.co/v1/videos/get-hls-key",
  // Public-egress proxy lanes, last: when every direct relay bot-blocks
  // this Worker's egress (403) and PW direct refuses its token (401),
  // the same asks can still leave through public CORS proxies, whose
  // egress IPs the relays do not block. These are URL *templates* —
  // `{videoKey}` / `{key}` / `{auth}` are expanded inside the already-
  // encoded `url=` / `quest=` parameter (see `signerFetchUrl`), because
  // a plain `?videoKey=` appended after `?url=…` would land on the
  // proxy, not on the signer behind it. A proxy that answers 404 (it
  // could not fetch upstream) is re-labelled 502 by `signed`, so it
  // reads as "lane down", never as "asset missing" — the genuine-404
  // short-circuit below must only fire for a signer speaking for
  // itself.
  "https://api.allorigins.win/raw?url=https%3A%2F%2Fvidcloud.eu.org%2Fapi%2Fv1%2Fvideos%2Fget-hls-key%3FvideoKey%3D{videoKey}%26key%3D{key}%26authorization%3D{auth}",
  "https://api.codetabs.com/v1/proxy?quest=https://vidcloud.eu.org/api/v1/videos/get-hls-key%3FvideoKey%3D{videoKey}%26key%3D{key}%26authorization%3D{auth}",
  "https://api.allorigins.win/raw?url=https%3A%2F%2Fapi.penpencil.co%2Fv1%2Fvideos%2Fget-hls-key%3FvideoKey%3D{videoKey}%26key%3D{key}%26authorization%3D{auth}",
  // `PW_UPSTREAM_BASE` pointed at a local fixture (development and CI only) is a
  // signer too. Without this the relay ignored the fixture and went to the live
  // mirrors, so a download could not be exercised end to end offline at all.
  ...(UPSTREAM_BASE.startsWith("http") ? [`${UPSTREAM_BASE}/v1/videos/get-hls-key`] : []),
];

/**
 * The ladder, re-ordered by observed health.
 *
 * The order above is a guess about today's mirrors; the healer replaces it with
 * what actually answered a moment ago. A host that is quarantined sorts last
 * rather than being removed, so a full outage still tries everything instead of
 * failing with nothing to try. This is the whole point of the demotion: the
 * first request after a window reset should go to a signer that works, not to
 * the one that has been 403-ing for an hour.
 */
function ladder() {
  return rankSigners(SIGNERS);
}

/** Host part of a signer URL, for the ledger and weighting. */
function hostOf(signer) {
  return String(signer || "").replace(/^https?:\/\//, "").split("/")[0];
}

/**
 * The relay is fetched by the browser (hls.js, dash.js, a `<video>` element),
 * so it has to be readable cross-origin. The old handler set no CORS header at
 * all, which only looked harmless because the player happened to be same-origin.
 */
function corsHeaders(req) {
  const origin = String(req.headers.origin || "*");
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
    Vary: "Origin",
  };
}

function selfBase(req) {
  const proto = (req.headers["x-forwarded-proto"] || "https").toString().split(",")[0];
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  return `${proto}://${host}`;
}

/**
 * The upstream file a reference points at, as `rendition/file`.
 *
 * Three shapes arrive here and all three must land on a key the signer accepts:
 *   `enc.key`                                   → rendition-relative
 *   `720/000.ts`                                → already a key
 *   `https://sec1.pw.live/hls/<folder>/720/001.ts?Signature=…` → reduce to key
 * A relay-rewritten `URI` hides the real key in its own query string, so that is
 * read first — otherwise the relay's endpoint leaks into the key path.
 */
function keyFor(ref, folder, rendition) {
  let raw = String(ref || "").trim();
  if (!raw) return "";

  if (raw.includes("?")) {
    const query = raw.slice(raw.indexOf("?") + 1);
    const fromQuery = new URLSearchParams(query).get("key");
    if (fromQuery) return fromQuery;
    raw = raw.slice(0, raw.indexOf("?"));
  }

  if (/^https?:\/\//i.test(raw)) {
    try {
      const path = new URL(raw).pathname;
      const afterFolder = folder && path.includes(`/${folder}/`) ? path.split(`/${folder}/`)[1] : "";
      raw = afterFolder || path;
    } catch {
      /* fall through with the raw value */
    }
  }

  raw = raw.replace(/^\/+/, "");
  // A bare file name belongs to the rendition that was requested.
  if (!raw.includes("/") && rendition) return `${rendition}/${raw}`;
  return raw;
}

/**
 * An absolute URL that already carries its own CloudFront signature.
 *
 * PW's own API answers `get-hls-key` with playlists whose segments are
 * fully signed absolute URLs — the signature *is* the credential, and no
 * signer round trip exists for the segment itself (asking the official
 * hosts to sign a `.ts` key answers 401). The partner relays, by contrast,
 * return relative references and mint per segment. Both shapes arrive
 * here; this tells them apart.
 */
function isSignedAbsolute(raw) {
  return /^https?:\/\//i.test(raw) && /[?&](Signature|Key-Pair-Id|Expires|Policy)=/i.test(raw);
}

/** Rewrite every child reference so the browser asks this relay again. */
function rewritePlaylist(text, { videoKey, folder, rendition }) {
  // The aryavidya rule, learned the hard way: a playlist may contain ONLY
  // our own relative relay links. Two things used to leak in and both read
  // to the student as "the signer stream link expired":
  //   1. absolute links baked with the host of whoever asked first — an
  //      edge-cached master once pointed every variant at
  //      `https://localhost/...`, so the manifest loaded and every
  //      rendition 404'd on a machine that does not exist;
  //   2. upstream CloudFront-signed segment URLs (`direct=`) — the
  //      signature dies in minutes, but the playlist carrying it was
  //      edge-cached for ten minutes and shadow-cached for a day, so the
  //      player retried an expired signature forever.
  // A folder-relative key never expires: the relay mints it fresh on
  // every ask. That is the whole play.php method — the page hands over
  // a folder, the server signs per request, nothing signed is stored.
  const link = (key) => `/api/sign?videoKey=${encodeURIComponent(videoKey)}&key=${encodeURIComponent(key)}`;

  return text
    .split("\n")
    .map((line) => {
      const raw = line.trim();
      if (!raw) return line;
      if (raw.startsWith("#")) {
        // URI="..." attributes (EXT-X-KEY, EXT-X-MAP, EXT-X-MEDIA, …)
        return line.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${link(keyFor(uri, folder, rendition))}"`);
      }
      return link(keyFor(raw, folder, rendition));
    })
    .join("\n");
}

/** Hosts a `direct=` URL may point at: PW's own media infrastructure only. */
const DIRECT_HOSTS = /(^|\.)(pw\.live|cloudfront\.net|penpencil\.co|penpencil\.xyz)$/i;

/**
 * Fetch one signed file from the first signer that will mint it.
 *
 * Returns the upstream `Response` (unread) or `{ error, status }`. Both `/api/sign`
 * and the media gateway's 403 fallback need exactly this, and the gateway must be
 * able to call it *in process*: a loopback `fetch` of our own origin looks fine
 * locally and fails wherever the function cannot reach itself.
 *
 * @returns {Promise<{ok: boolean, response?: Response, error?: string, status?: number}>}
 */
/**
 * Statuses that mean "ask again in a moment", not "this does not exist".
 *
 * The signers answer 401/403 in bursts when they are busy or when their own
 * guest-token minting is lagging, and the identical request succeeds seconds
 * later. Treating that as final is what made a download die on one segment out
 * of five hundred — and the visitor was told the lecture "could not be
 * downloaded" when a retry would have finished it.
 *
 * 404 is deliberately *not* here: a missing rendition or segment is a real
 * answer, and retrying it only wastes the function's wall clock.
 */
const TRANSIENT = new Set([401, 403, 408, 425, 429, 500, 502, 503, 504]);

/** How many full passes over the ladder one asset gets. */
const SIGN_ATTEMPTS = 3;
/** First backoff gap; it grows per attempt. Overridable for tests. */
const SIGN_GAP_MS = 400;

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/**
 * The last signer + credential that actually minted something in this
 * instance. A lecture is ~500 segment requests; walking the full ladder
 * from the top for every one of them is how "zero buffer" dies — the
 * first segment pays the walk, the other 499 go straight to the door
 * that opened. Per-instance on purpose: health is local evidence.
 */
let lastGood = { signer: "", credIdx: 0 };

/**
 * The last-good door, shared across isolates through the edge cache.
 *
 * `lastGood` above is per-isolate memory, and Cloudflare spins up fresh
 * isolates constantly — each one used to re-walk the signer ladder from
 * the top for its first segment. The shared copy (two minutes, one tiny
 * JSON) lets a cold isolate inherit the door that worked a moment ago
 * anywhere on the edge. Local evidence still wins: the shared value is
 * only read while this isolate knows nothing.
 */
const SHARED_DOOR_URL = "https://ars-cache.internal/v1/last-good-signer";
let sharedDoorRead = false;

async function loadSharedDoor() {
  if (sharedDoorRead) return;
  sharedDoorRead = true;
  try {
    if (typeof caches === "undefined" || lastGood.signer) return;
    const hit = await caches.default.match(SHARED_DOOR_URL);
    if (!hit) return;
    const j = await hit.json();
    if (j && j.signer && Date.now() - Number(j.at || 0) < 120000) {
      lastGood = { signer: String(j.signer), credIdx: Number(j.credIdx) || 0 };
    }
  } catch {
    /* local ladder order still applies */
  }
}

function shareDoor() {
  try {
    if (typeof caches === "undefined" || !lastGood.signer) return;
    const res = new Response(
      JSON.stringify({ signer: lastGood.signer, credIdx: lastGood.credIdx, at: Date.now() }),
      { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=120" } }
    );
    caches.default.put(SHARED_DOOR_URL, res).catch(() => {});
  } catch {
    /* best-effort */
  }
}

export async function fetchSigned(videoKey, key, { attempts = SIGN_ATTEMPTS, gapMs = SIGN_GAP_MS, range = "", deadlineMs = 0 } = {}) {
  /* One asset, one wall-clock. The fetch budget below caps *how many*
     asks; nothing capped *how long* they may take, so on a day when
     every signer host times out instead of refusing (10-25 s each),
     one playlist request walked doors for minutes — the Worker died
     mid-walk and the browser's player saw a lecture that simply
     never starts. A playlist earns 30 s, a segment 20 s; past the
     deadline the walk stops and answers 502, which the player's own
     recovery retries against a warmer isolate. The segment budget
     used to be 9 s, which was exactly wrong in the current outage:
     the direct doors refuse in milliseconds, and the only doors
     still answering — the public proxy lanes — need 15-25 s a mint.
     "Playable plan, frozen picture" was a playlist that minted
     inside 18 s followed by segments that never lived to 9. */
  const isMedia = /\.(ts|m4s|mp4|cmfv|cmfa)$/i.test(key) || /(^|\/)enc\.key$/i.test(key);
  const deadline = Date.now() + (deadlineMs > 0 ? deadlineMs : isMedia ? 20000 : 30000);
  const expired = () => Date.now() > deadline;
  await loadSharedDoor();
  // Every credential we can present, best first (pinned env token, the relay
  // mint, the long-lived anonymous token). A single token was a hard ceiling:
  // the relays each honour different credentials, and PW's own API honours
  // none of the relay mints — so one 403 per host said nothing about the
  // next credential. The ladder is walked per host before the host is blamed.
  let credentials = (await credentialLadder().catch(() => [])).map((c) => c.token).filter(Boolean);
  if (!credentials.length) credentials = [""];
  let credIdx = Math.min(lastGood.credIdx || 0, Math.max(0, credentials.length - 1));
  let lastError = "the signing service did not answer";
  let lastStatus = 0;
  let reminted = false;
  // One asset, one subrequest budget: on Workers an invocation may fetch
  // only ~50 times in total, and the full ladder (6 hosts x credentials x
  // attempts) plus a re-mint walks past that on its own — every fetch past
  // the cap throws, which reads exactly like a dead signer. A working
  // signer answers within the first few asks; 30 is generous headroom.
  let signFetches = 0;
  const SIGN_FETCH_BUDGET = 30;
  const token = () => credentials[Math.min(credIdx, credentials.length - 1)];

  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    if (expired()) return { ok: false, error: lastError, status: lastStatus || 502 };
    // Back off between passes: signer throttling clears in seconds, and a second
    // ask is far cheaper than telling someone their lecture is unavailable.
    if (attempt > 0) await sleep(gapMs * attempt * attempt);

    const doors = ladder();
    if (lastGood.signer && doors.includes(lastGood.signer)) {
      doors.sort((a, b) => (a === lastGood.signer ? -1 : b === lastGood.signer ? 1 : 0));
    }
    for (const signer of doors) {
      if (expired()) return { ok: false, error: lastError, status: lastStatus || 502 };
      if (signFetches >= SIGN_FETCH_BUDGET) {
        return { ok: false, error: lastError, status: lastStatus };
      }
      const host = hostOf(signer);
      // One host, successive credentials: a 401/403 advances the ladder
      // before it advances the host list, and one re-mint refreshes the
      // ladder when every credential on it has been refused.
      for (;;) {
        let upstream;
        const signStartedAt = Date.now();
        signFetches += 1;
        try {
          upstream = await signed(signer, videoKey, key, token(), range, Math.max(0, deadline - Date.now()));
        } catch (err) {
          lastError = err?.message || "signer unreachable";
          // The healer learns from this: a host that keeps throwing is demoted and
          // the ladder is re-ordered; a run of network failures drops the caches
          // that would otherwise keep handing out the same dead URL.
          recordSignerResult(host, false, { error: lastError });
          recordRelayFailure({ relay: "sign", kind: "unreachable", detail: lastError });
          break;
        }

        if (upstream.ok) {
          recordSignerResult(host, true, { ms: Date.now() - signStartedAt });
          lastGood = { signer, credIdx };
          shareDoor();
          return { ok: true, response: upstream };
        }
        lastStatus = upstream.status;
        lastError = `the signing service answered ${upstream.status}`;

        // A host that answered a real 404 is telling us the asset is not there —
        // no other mirror will have it either, and no retry will conjure it.
        if (!TRANSIENT.has(upstream.status)) {
          recordSignerResult(host, false, { status: upstream.status });
          return { ok: false, error: lastError, status: lastStatus };
        }

        // 401/403 with credentials left: the asset may be fine and only the
        // credential wrong (a relay mint means nothing to PW's own API, and
        // vice versa). Advance the ladder and ask the same host again.
        if ([401, 402, 403].includes(upstream.status) && credIdx < credentials.length - 1) {
          credIdx += 1;
          continue;
        }
        // Everything on the ladder refused and no re-mint yet: refresh the
        // mint once — a stale guest token draws exactly this answer from
        // every host at once — then walk the fresh ladder on this host.
        if ((upstream.status === 401 || upstream.status === 403) && !reminted) {
          reminted = true;
          const fresh = (await credentialLadder(true).catch(() => [])).map((c) => c.token).filter(Boolean);
          if (fresh.length) {
            credentials = fresh;
            credIdx = 0;
            continue;
          }
        }

        // Transient and out of credentials for this host: keep the ladder
        // moving, and only blame this host once the retries are exhausted —
        // otherwise one busy spell quarantines a signer that was working a
        // second ago.
        if (attempt === Math.max(1, attempts) - 1) {
          recordSignerResult(host, false, { status: upstream.status });
          recordRelayFailure({
            relay: "sign",
            kind: "signature",
            detail: `signer ${host} answered ${upstream.status}`,
          });
        }
        if (upstream.status === 429) {
          const retry = Number(upstream.headers.get("retry-after")) || 0;
          if (retry > 0) await sleep(Math.min(retry * 1000, 2000));
        }
        // A 403 that follows a burst of requests is the signer throttling, not
        // refusing: the same playlist serves moments later. Give the ladder a
        // breath before the next host instead of spending every mirror inside
        // the same throttled second.
        if (upstream.status === 403 || upstream.status === 429) await sleep(350);
        break;
      }
    }
  }

  return { ok: false, error: lastError, status: lastStatus };
}

/** True when a failed sign is worth asking about again. */
export function isTransientStatus(status) {
  return TRANSIENT.has(Number(status) || 0);
}

/** One signer call with the current token. */
/**
 * The URL one signer is actually fetched at. Plain hosts take the
 * query on the end; template lanes (public egress proxies) carry the
 * whole signed URL inside their own parameter, pre-encoded, with
 * `{videoKey}` / `{key}` / `{auth}` placeholders to expand.
 */
export function signerFetchUrl(signer, videoKey, key, token) {
  const s = String(signer || "");
  if (s.includes("{videoKey}")) {
    return s
      .replaceAll("{videoKey}", encodeURIComponent(videoKey))
      .replaceAll("{key}", encodeURIComponent(key))
      .replaceAll("{auth}", encodeURIComponent(token || ""));
  }
  const auth = token ? `&authorization=${encodeURIComponent(token)}` : "";
  return `${s}?videoKey=${encodeURIComponent(videoKey)}&key=${encodeURIComponent(key)}${auth}`;
}

/** Whether a signer entry is a public-proxy template (see SIGNERS). */
export function isProxySigner(signer) {
  return String(signer || "").includes("{videoKey}");
}

async function signed(signer, videoKey, key, token, range = "", budgetMs = 0) {
  // The caller's wall clock, honoured per ask: a door may not spend
  // longer than the walk has left, or one 25 s own-signer stroll
  // eats the whole deadline the walk promised to keep.
  const cap = (ms) => (budgetMs > 0 ? Math.max(1000, Math.min(ms, budgetMs)) : ms);
  // A hung mirror must cost a segment less than a playlist: the player
  // gives up on a fragment in ~8 s, so a signer still silent at 6 s is a
  // door to walk away from, while a playlist (one per lecture, on the
  // critical path) earns the longer 10 s. One flat 12 s timeout let a
  // single sleepy host eat the player's whole fragment budget.
  const isMediaKey = /\.(ts|m4s|mp4|cmfv|cmfa)$/i.test(key) || /(^|\/)enc\.key$/i.test(key);
  // Our own Cloudflare signer is a sentinel host, never a URL: call
  // it in process (a Worker may not fetch its own origin). Its whole
  // walk gets the same budget a single fetched signer would — a
  // playlist may spend it, a segment may not.
  if (isOwnSigner(signer)) {
    return askOwnSigner(videoKey, key, token || "", {
      range,
      timeoutMs: cap(isMediaKey ? 6000 : 10000),
      deadlineMs: cap(isMediaKey ? 12000 : 25000),
    });
  }
  // Our Vercel /api/pw lane walks several upstreams before answering;
  // the flat caps below would call its working walk "hung" mid-flight.
  const walksUpstreams = String(signer).includes("/api/pw") || isProxySigner(signer);
  const upstream = await fetch(signerFetchUrl(signer, videoKey, key, token), {
    headers: { ...pwHeaders(token), ...(range ? { Range: range } : {}) },
    redirect: "follow",
    signal: AbortSignal.timeout(cap(walksUpstreams ? (isMediaKey ? 15000 : 25000) : isMediaKey ? 6000 : 10000)),
  });
  // A proxy lane's 404 means "the proxy could not fetch upstream", not
  // "the asset does not exist": re-label it transient so the ladder
  // keeps walking instead of short-circuiting on a stranger's answer.
  if (isProxySigner(signer) && upstream.status === 404) {
    return new Response(upstream.body, { status: 502, headers: upstream.headers });
  }
  return upstream;
}

function isPlaylist(upstream, key) {
  const type = upstream.headers.get("content-type") || "";
  return /mpegurl|dash\+xml/i.test(type) || /\.(m3u8|mpd)$/i.test(key) || /main\.(m3u8|mpd)/i.test(key);
}

/** Copy upstream bytes to the response without ever holding a segment in memory. */
async function pipe(res, upstream, cache) {
  // A Range ask (native players seeking in fMP4/MP4, download managers)
  // is answered 206 by the signer; collapsing it to a 200 full-body reply
  // makes those players restart from byte zero or refuse the stream.
  res.statusCode = upstream.status === 206 ? 206 : 200;
  res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
  res.setHeader("Cache-Control", cache);
  res.setHeader("Accept-Ranges", "bytes");
  const range = upstream.headers.get("content-range");
  if (range) res.setHeader("Content-Range", range);
  const length = upstream.headers.get("content-length");
  if (length) res.setHeader("Content-Length", length);

  if (!upstream.body) {
    res.write(Buffer.from(await upstream.arrayBuffer()));
    return res.end();
  }
  const reader = upstream.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(Buffer.from(value));
  }
  return res.end();
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    // A preflight with no CORS headers reads as "not allowed" to any
    // cross-origin embed, even though the GET beside it would succeed.
    for (const [k, v] of Object.entries(corsHeaders(req))) res.setHeader(k, v);
    res.setHeader("Access-Control-Max-Age", "86400");
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const headers = corsHeaders(req);

  // Direct mode: proxy one already-signed PW CDN URL. The signature in the
  // URL is the whole credential, so this costs no signer request at all —
  // it is the cheapest segment path there is, and the only one that works
  // while every partner relay is down. Allowlisted to PW's own hosts so
  // the relay can never be pointed at an arbitrary URL.
  const direct = url.searchParams.get("direct") || "";
  if (direct) {
    let target = null;
    try {
      target = new URL(direct);
    } catch {
      /* falls through to the 400 below */
    }
    if (!target || target.protocol !== "https:" || !DIRECT_HOSTS.test(target.hostname)) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      return res.end(JSON.stringify({ success: false, error: "direct URL is not a PW media URL" }));
    }
    let upstream;
    try {
      upstream = await fetch(target, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
          ...(req.headers.range ? { Range: String(req.headers.range) } : {}),
        },
        redirect: "follow",
        signal: AbortSignal.timeout(12000),
      });
    } catch (err) {
      res.statusCode = 502;
      res.setHeader("Content-Type", "application/json");
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      return res.end(
        JSON.stringify({ success: false, error: `Could not fetch the signed media URL: ${err?.message || "unreachable"}` })
      );
    }
    if (!upstream.ok && upstream.status !== 206) {
      res.statusCode = 502;
      res.setHeader("Content-Type", "application/json");
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      return res.end(
        JSON.stringify({ success: false, error: `The signed media URL answered ${upstream.status}.`, upstreamStatus: upstream.status })
      );
    }
    res.statusCode = upstream.status;
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
    // The signed URL is unique per playlist mint; its bytes never change.
    res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=86400, immutable");
    const length = upstream.headers.get("content-length");
    if (length) res.setHeader("Content-Length", length);
    const range = upstream.headers.get("content-range");
    if (range) res.setHeader("Content-Range", range);
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    if (!upstream.body) {
      res.write(Buffer.from(await upstream.arrayBuffer()));
      return res.end();
    }
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    return res.end();
  }
  // `folder` is accepted as an alias for `videoKey`: the player has the folder,
  // and making it know which of the two the relay wants was a bug magnet.
  const videoKey = url.searchParams.get("videoKey") || url.searchParams.get("folder") || "";
  const key = url.searchParams.get("key") || "";

  if (!videoKey) {
    res.statusCode = 400;
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify({ success: false, error: "videoKey is required" }));
  }

  /**
   * The master playlist is *ours*, not the signer's.
   *
   * This is why lectures did not play. Resolution gave the player
   * `key=master.m3u8`, but no signer host stores a master playlist — it keeps
   * one media playlist per rendition — so every ask came back 403 and hls.js
   * reported a dead manifest. The per-rendition playlists, the AES key and the
   * segments were all fine; only the entry point did not exist. We already know
   * which renditions answered (the resolver probed them), so we mint the master
   * here and point every variant at the real rendition playlist.
   */
  if (/^master\.m3u8$/i.test(key)) {
    const list = String(url.searchParams.get("renditions") || "")
      .split(",")
      .map((q) => q.trim())
      .filter((q) => /^\d{3,4}$/.test(q));
    if (!list.length) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      return res.end(
        JSON.stringify({
          success: false,
          error: "renditions is required for the master playlist",
          videoKey,
        })
      );
    }
    // Relative on purpose (see rewritePlaylist): the master is cached at
    // the edge, and an absolute link would bake in whichever host asked
    // first — students were handed variant URLs pointing at localhost.
    const link = (quality) =>
      `/api/sign?videoKey=${encodeURIComponent(videoKey)}&key=${encodeURIComponent(
        `${quality}/main.m3u8`
      )}`;
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "public, max-age=60");
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    return res.end(
      masterPlaylist(list.map((quality) => ({ quality, main: link(quality) })))
    );
  }

  // The rendition a bare file name belongs to ("enc.key" inside 720/main.m3u8).
  const rendition = /^(\d+)\//.test(key) ? key.split("/")[0] : "";

  // One ladder pass per asset was the flaky path: the signers refuse in
  // bursts (a 720p playlist that probed fine answered 403 seconds later),
  // and a single pass turned that burst into a dead player. `fetchSigned`
  // is the retrying fetch the downloader already uses — token remint on
  // 401, backoff between passes, every host per pass — so the relay uses
  // it too instead of maintaining a weaker copy of the same logic.
  // Media is impatient, playlists are precious: a segment that fails gets
  // two fast passes (the player re-asks on its own schedule), while a
  // playlist — one per lecture, on the critical path — keeps the full
  // three-pass patience. Backoff shrinks to match: 120 ms, not 400.
  const isMedia = /\.(ts|m4s|mp4|cmfv|cmfa)$/i.test(key) || /(^|\/)enc\.key$/i.test(key);
  const got = await fetchSigned(videoKey, key, {
    attempts: isMedia ? 2 : 3,
    gapMs: isMedia ? 120 : SIGN_GAP_MS,
    range: isMedia ? String(req.headers.range || "") : "",
  }).catch((err) => ({
    ok: false,
    error: err?.message || "signer unreachable",
    status: 0,
  }));

  if (got.ok && got.response) {
    const upstream = got.response;
    if (isPlaylist(upstream, key)) {
      const text = await upstream.text();
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      // A rendition playlist's segment list never changes for a given
      // videoKey+key: ten minutes at the edge absorbs the reload storm a
      // popular lecture creates, instead of a signer fetch per student.
      res.setHeader("Cache-Control", "public, max-age=600, s-maxage=600");
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      return res.end(
        rewritePlaylist(text, {
          videoKey,
          folder: videoKey,
          rendition,
        })
      );
    }
    // A segment's bytes never change for a given videoKey+key, and the URL
    // is identical for every viewer: a day at the edge turns the second
    // student's segment into a CDN hit instead of another signer round
    // trip, which is most of what "buffer-free" means in practice.
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    return pipe(res, upstream, "public, max-age=86400, s-maxage=86400, immutable");
  }

  res.statusCode = 502;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  return res.end(
    JSON.stringify({
      success: false,
      error: `Could not sign this video: ${got.error || "the signing service did not answer"}.`,
      videoKey,
      key,
      upstreamStatus: got.status || 0,
    })
  );
}
