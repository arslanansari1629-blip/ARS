/* Next Toppers upgraded player (dedicated watch page).
   Audio truth for this platform, checked live: the VideoCrypt
   non-DRM HLS carries audio MUXED into the TS segments (master
   CODECS="…,mp4a.40.2", no separate EXT-X-MEDIA audio rendition) —
   so "no audio" can only be a mute/autoplay artefact, and the
   player says which: the audio badge tracks muted state, the
   console reports the audio codec + decoded-audio bytes, and IF a
   stream ever ships split audio tracks the Audio menu switches
   them (hls.audioTracks), because our playlist rewrite routes
   EXT-X-MEDIA through the playlist proxy, never the plain relay. */

import { ntApiRequest, ntApiUrl, ntPlayerUrl, ntTimeoutSignal as ntAbort, ntInstallDashRequestModifier, NT_MAIN_SITE } from "./nt-api.js";

const $ = (s) => document.querySelector(s);
const q = new URLSearchParams(location.search);
const courseId = q.get("course") || "";
const contentId = q.get("content") || "";
const folderId = q.get("folder") || "0";
const title = q.get("title") || "Lecture";
const queryFlag = (value) => value === 1 || value === true || value === "1" || String(value || "").toLowerCase() === "true";
const locked = queryFlag(q.get("locked")) && !queryFlag(q.get("purchased"));
const requestedDrm = ["drm", "drm_protected", "is_drm"].some((key) => queryFlag(q.get(key)));
const resolverRefusalType = (data) => {
  if (queryFlag(data?.drm ?? data?.drm_protected ?? data?.is_drm)) return "drm";
  const lockValue = data?.is_locked ?? data?.isLocked ?? data?.locked;
  const purchaseValue = data?.is_purchased ?? data?.isPurchased ?? data?.purchased;
  if (queryFlag(lockValue) && !queryFlag(purchaseValue)) return "locked";
  return "";
};
const POS_KEY = (id) => `arsvibe.nt.pos.${id}`;

const v = $("#ntwVideo");
const shell = $("#ntwShell");
let hls = null;
let dash = null;
let siblings = [];
let recovered = false;
let recoveryCount = 0;
let resolveGeneration = 0;
let stallTimer = null;
let recoveryTimer = null;
// `paused` alone is not a reliable play/pause state: a rejected or pending
// autoplay play() can leave it false before any frame has played. Track the
// actual playing event so the next user gesture always gets a chance to play.
let playbackStarted = false;
let autoplayBlocked = false;
let nativeFallback = "";
let nativeFallbackTried = false;

const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};
const note = (t) => ($("#ntwNote").textContent = t);
const spin = (on) => ($("#ntwSpin").style.display = on ? "block" : "none");
// Icons are local SVG symbols, never upstream markup. Keeping them in one
// helper also makes play/pause and mute state changes consistent.
const playerIcon = (name) => `<svg class="ntw-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#ntw-i-${name}"/></svg>`;
const setPlayerIcon = (selector, name) => {
  const element = $(selector);
  if (element) element.innerHTML = playerIcon(name);
};
const setStageMessage = (heading, detail) => {
  const stage = $("#ntwStageMessage");
  if (!stage) return;
  const title = stage.querySelector("strong");
  const subtitle = stage.querySelector("span:last-child");
  if (title) title.textContent = heading;
  if (subtitle) subtitle.textContent = detail;
};

$("#ntwTitle").textContent = title;
$("#ntwStageTitle").textContent = title;
document.title = `${title} — Next Toppers · ArsVibe`;
$("#ntwMeta").textContent = q.get("courseTitle") || "Next Toppers";
if ($("#ntwCourseLabel")) $("#ntwCourseLabel").textContent = q.get("courseTitle") || "Next Toppers";
const playerPageUrl = new URL(ntPlayerUrl(location.search));
const playerUrlElement = $("#ntwPlayerUrl");
if (playerUrlElement) playerUrlElement.textContent = playerPageUrl.toString();
$("#ntwBack").addEventListener("click", () => {
  location.href = courseId ? `/nexttopper?course=${encodeURIComponent(courseId)}` : "/nexttopper";
});
// This dedicated player intentionally does not mount the site's sidebar or
// command widgets. A small local menu keeps the same navigation on phones.
const navToggle = $("#navToggle");
const navLinks = $("#navLinks");
navToggle?.addEventListener("click", () => {
  const open = navLinks?.classList.toggle("ntw-nav-open") || false;
  navToggle.setAttribute("aria-expanded", String(open));
  navToggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
});
navLinks?.querySelectorAll("a").forEach((link) => link.addEventListener("click", () => {
  navLinks.classList.remove("ntw-nav-open");
  navToggle?.setAttribute("aria-expanded", "false");
}));

/* ---------- audio surface ---------- */
function paintAudio() {
  const badge = $("#ntwAudioBadge");
  const muted = v.muted || v.volume === 0;
  badge.textContent = muted ? "Muted" : "Audio on";
  badge.classList.toggle("muted", muted);
  setPlayerIcon("#ntwMute", muted ? "muted" : "volume");
  $("#ntwMute").setAttribute("aria-label", muted ? "Unmute" : "Mute");
  if (!muted && $("#ntwVol")) $("#ntwVol").value = String(v.volume);
}
function audioReport() {
  // Muxed streams expose the codec on the level; decoded-byte
  // counters prove samples are actually flowing, not just present.
  const level = hls?.levels?.[hls.currentLevel] || hls?.levels?.[0];
  const codec = level?.audioCodec || (dash ? "DASH" : "muxed");
  const decoded = v.webkitAudioDecodedByteCount;
  const tracks = hls?.audioTracks?.length || 0;
  return tracks > 1 ? `${codec} · ${tracks} tracks` : decoded !== undefined ? `${codec} · muxed · ${Math.round(decoded / 1024)} KB decoded` : `${codec} · muxed`;
}

/* ---------- stream loading ---------- */

/* The Nexthope host's Cloudflare zone challenges datacenter IPs (our
   Worker gets "Just a moment...") but answers a residential browser
   directly — verified live: /api/vc hands back plain JSON. So when the
   server's resolve fails, this player asks the upstream ITSELF, in the
   browser, and builds the same answer the server would have built. */
const NT_PLAY_RELAYS = [
  (u) => u,
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  (u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`,
];

function ntIsDownloadUrl(raw) {
  try {
    return /\/file_library\/videos\/download(?:\/|$)/i.test(new URL(String(raw)).pathname);
  } catch {
    return false;
  }
}

function ntBrowserMediaUrl(raw) {
  const url = String(raw || "").trim();
  try {
    const parsed = new URL(url);
    if (!/^https?:$/i.test(parsed.protocol)) return null;
    if (!/\.(?:m3u8|mpd|mp4|pdf)$/i.test(parsed.pathname) && !ntIsDownloadUrl(url)) return null;
    return { url };
  } catch {
    return null;
  }
}

function ntBrowserDeepLink(node, depth = 0) {
  if (!node || depth > 6) return null;
  if (typeof node === "string") return ntBrowserMediaUrl(node);
  if (Array.isArray(node)) {
    for (const value of node) {
      const hit = ntBrowserDeepLink(value, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof node !== "object") return null;
  const token = String(node.token || node.license_token || node.licenseToken || node.drm_token || node.drmToken || "");
  const purchased = queryFlag(node.is_purchased ?? node.isPurchased ?? node.purchased);
  const locked = queryFlag(node.is_locked ?? node.isLocked ?? node.locked) && !purchased;
  const drm = queryFlag(node.drm) || queryFlag(node.drm_protected) || queryFlag(node.is_drm);
  const withMeta = (hit) => hit ? {
    ...hit,
    token: hit.token || token,
    locked: queryFlag(hit.is_locked ?? hit.isLocked ?? hit.locked) || locked,
    purchased: queryFlag(hit.is_purchased ?? hit.isPurchased ?? hit.purchased) || purchased,
    drm: queryFlag(hit.drm ?? hit.drm_protected ?? hit.is_drm) || drm,
  } : null;
  for (const key of ["file_url", "url", "m3u8_url", "stream_url", "link"]) {
    const hit = ntBrowserDeepLink(node[key], depth + 1);
    if (hit) return withMeta(hit);
  }
  for (const value of Object.values(node)) {
    const hit = ntBrowserDeepLink(value, depth + 1);
    if (hit) return withMeta(hit);
  }
  return null;
}

async function ntBrowserResolvePlay() {
  // A direct browser request is a fallback transport, never an authorization
  // bypass. An unpurchased locked or explicitly DRM-marked leaf stops here even
  // if a file URL was supplied.
  if (locked || requestedDrm) return null;
  const vdcId = q.get("vdc") || "";
  const tries = [];
  if (vdcId) tries.push(`https://apps.nexthope.sbs/nexttopper/api/vc?${encodeURIComponent(vdcId)}`);
  if (courseId && contentId)
    tries.push(
      `https://apps.nexthope.sbs/nexttopper/api/content-details?course_id=${encodeURIComponent(courseId)}&content_id=${encodeURIComponent(contentId)}&parent_course_id=0&vdc_id=${encodeURIComponent(vdcId)}`
    );

  const playable = (link) => {
    const url = link?.url || "";
    const download = link?.download === true || ntIsDownloadUrl(url);
    if (!url) return null;
    const linkLocked = queryFlag(link?.is_locked ?? link?.isLocked ?? link?.locked);
    const linkPurchased = queryFlag(link?.is_purchased ?? link?.isPurchased ?? link?.purchased);
    if (linkLocked && !linkPurchased) {
      return { success: false, locked: true, error: "Ye content upstream par locked hai (purchase required)." };
    }
    const linkDrm = queryFlag(link?.drm ?? link?.drm_protected ?? link?.is_drm);
    if (linkDrm || String(link?.token || "").trim()) {
      return { success: false, drm: true, error: "This lecture is Widevine-DRM upstream; DRM playback is not wired yet." };
    }
    const isHls = /\.m3u8($|\?)/i.test(url);
    const isDash = /\.mpd($|\?)/i.test(url);
    const isMp4 = /\.mp4($|\?)/i.test(url) || download;
    return {
      success: true,
      kind: isHls ? "hls" : isDash ? "dash" : isMp4 ? "mp4" : "file",
      url,
      // HLS must ride the main Worker's playlist proxy (segment rewriting);
      // an mp4 rides its media relay. Absolute URLs are important here: the
      // player is hosted on Vercel, but these requests belong to the Worker.
      proxyUrl: isHls || isDash
        ? ntApiUrl(`/api/nexttopper?view=playlist&u=${encodeURIComponent(url)}`, NT_MAIN_SITE)
        : isMp4
          ? ntApiUrl(`/api/media?url=${encodeURIComponent(url)}`, NT_MAIN_SITE)
          : url,
      ...(isDash ? { playerProxyUrl: ntApiUrl(`/api/nexttopper?view=playlist&player=1&u=${encodeURIComponent(url)}`, NT_MAIN_SITE) } : {}),
      via: "browser-direct",
    };
  };

  // A challenged upstream can leave every relay hanging. Start all hops
  // together with one bounded wait instead of walking six 12-second
  // timeouts serially; the first usable public stream wins.
  const attempts = [];
  for (const target of tries) {
    for (const wrap of NT_PLAY_RELAYS) {
      attempts.push((async () => {
        const res = await fetch(wrap(target), { headers: { Accept: "application/json, */*" }, signal: ntAbort(6000) });
        if (!res.ok) throw new Error(`Upstream answered ${res.status}`);
        const json = await res.json();
        const link = ntBrowserDeepLink(json);
        const result = link ? playable(link) : null;
        if (!result) throw new Error("No playable stream in the upstream answer");
        return result;
      })());
    }
  }
  // Explicit public files and quality downloads need no resolver round trip.
  // The latter are commonly extensionless MP4s, so mark them for the media
  // relay instead of accidentally attaching the direct CDN URL.
  const explicit = [
    { url: q.get("file") || "", download: false },
    { url: q.get("download") || "", download: true },
  ];
  for (const candidate of explicit) {
    if (!candidate.url) continue;
    if (!candidate.download && !/\.(m3u8|mpd|mp4)($|\?)/i.test(candidate.url) && !ntIsDownloadUrl(candidate.url)) continue;
    if (candidate.download && /\.pdf($|\?)/i.test(candidate.url)) continue;
    const result = playable({
      url: candidate.url,
      locked,
      purchased: queryFlag(q.get("purchased")),
      drm: queryFlag(q.get("drm")),
      download: candidate.download,
    });
    if (result) attempts.push(Promise.resolve(result));
  }
  if (!attempts.length) return null;
  // Wait for the bounded parallel attempts before choosing. A locked/DRM
  // answer is an authorization result, not a failed transport to race away.
  const settled = await Promise.all(attempts.map((attempt) => attempt.then(
    (value) => ({ status: "fulfilled", value }),
    (reason) => ({ status: "rejected", reason })
  )));
  const refusal = settled.map((entry) => entry.value).find((value) => resolverRefusalType(value));
  if (refusal) return refusal;
  const successful = settled
    .map((entry, index) => ({ value: entry.value, index }))
    .filter((entry) => entry.value?.success);
  // A quality download is a fallback, not a reason to hide a canonical HLS
  // (or DASH) answer from another resolver. Keep the original order within
  // each kind so the direct resolver still wins its normal tie.
  const rank = (value) => value?.kind === "hls" || value?.kind === "dash" ? 0 : value?.kind === "mp4" ? 1 : 2;
  successful.sort((a, b) => rank(a.value) - rank(b.value) || a.index - b.index);
  return successful[0]?.value || null;
}

let hlsLibraryPromise = null;
let dashLibraryPromise = null;

/** Load an engine only when this lecture needs it. The old player loaded
 * both 400–800 KB engines before the module could even resolve a stream. */
function loadPlayerScript(src, globalName, timeoutMs = 7000) {
  if (window[globalName]) return Promise.resolve(window[globalName]);
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    const script = existing || document.createElement("script");
    let settled = false;
    let timer;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(value);
    };
    script.onload = () => {
      const library = window[globalName];
      if (library) finish(resolve, library);
      else finish(reject, new Error(`${globalName} did not initialize`));
    };
    script.onerror = () => finish(reject, new Error(`Failed to load ${src}`));
    timer = setTimeout(() => {
      if (!existing) script.remove();
      finish(reject, new Error(`Timed out loading ${src}`));
    }, timeoutMs);
    if (!existing) {
      script.src = src;
      script.async = true;
      script.setAttribute("fetchpriority", "high");
      document.head.appendChild(script);
    }
  });
}

function ensureHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (!hlsLibraryPromise) {
    hlsLibraryPromise = loadPlayerScript("/assets/vendor/hls.min.js", "Hls")
      .then((library) => library || window.Hls)
      .catch(() => {
        hlsLibraryPromise = null; // retry remains possible on the retry button
        return null;
      });
  }
  return hlsLibraryPromise;
}

function ensureDash() {
  if (window.dashjs) return Promise.resolve(window.dashjs);
  if (!dashLibraryPromise) {
    dashLibraryPromise = loadPlayerScript("/assets/vendor/dash.all.min.js", "dashjs")
      .then((library) => library || window.dashjs)
      .catch(() => {
        dashLibraryPromise = null;
        return null;
      });
  }
  return dashLibraryPromise;
}

function stopEngines() {
  playbackStarted = false;
  autoplayBlocked = false;
  nativeFallback = "";
  nativeFallbackTried = false;
  if (stallTimer) clearTimeout(stallTimer);
  stallTimer = null;
  if (recoveryTimer) clearTimeout(recoveryTimer);
  recoveryTimer = null;
  if (hls) {
    try { hls.destroy(); } catch { /* already gone */ }
  }
  if (dash) {
    try {
      if (typeof dash.reset === "function") dash.reset();
      else if (typeof dash.destroy === "function") dash.destroy();
    } catch { /* already gone */ }
  }
  hls = null;
  dash = null;
}

function playVideo(userInitiated = false) {
  if (locked) {
    note("Ye content upstream par locked hai (purchase required).");
    return;
  }
  autoplayBlocked = false;
  try {
    const playing = v.play?.();
    if (playing && typeof playing.catch === "function") {
      playing.catch((error) => {
        if (error?.name === "AbortError") return;
        if (error?.name === "NotAllowedError") {
          autoplayBlocked = true;
          note(userInitiated
            ? "Play dabao — browser ne autoplay rok diya."
            : "Play dabao — autoplay roka gaya hai.");
          return;
        }
        autoplayBlocked = false;
        const reason = error?.name === "NotSupportedError"
          ? "video format/source available nahi"
          : "media load nahi hua";
        note(`Video play nahi hua (${reason}) — ↻ se try karo.`);
      });
    }
  } catch {
    autoplayBlocked = false;
    note("Video play nahi hua — ↻ se try karo.");
  }
}

function attachNative(src, label, fallbackSrc = "") {
  nativeFallback = fallbackSrc && fallbackSrc !== src ? fallbackSrc : "";
  nativeFallbackTried = false;
  playbackStarted = false;
  autoplayBlocked = false;
  shell.classList.add("has-source");
  v.hidden = false;
  $("#ntwFrame").hidden = true;
  v.src = src;
  try { v.load(); } catch { /* jsdom and older browsers */ }
  spin(false);
  note(`${label} native playback shuru…`);
  playVideo();
}

function armStallWatchdog() {
  if (stallTimer) clearTimeout(stallTimer);
  stallTimer = setTimeout(() => {
    stallTimer = null;
    // readyState can still be 3 while a decoder or fragment is stuck. A
    // waiting event is the signal to retry, not a reason to ignore the stall.
    if (v.paused || v.ended || recoveryCount >= 2) return;
    if (!hls) return;
    recoveryCount += 1;
    recovered = true;
    note("Buffer kam hai — next fragment turant load kar rahe hain…");
    try {
      if (hls.autoLevelEnabled && hls.currentLevel > 0) hls.nextLoadLevel = hls.currentLevel - 1;
      hls.startLoad();
    } catch { /* the normal HLS error path will handle it */ }
  }, 5000);
}

function createDashPlayer(dashjs, origin) {
  const context = {};
  let player;
  let usedContext = false;
  try {
    player = dashjs.MediaPlayer(context).create();
    usedContext = true;
  } catch {
    player = dashjs.MediaPlayer().create();
  }
  if (!usedContext) return { player, relayed: false };
  try {
    return { player, relayed: ntInstallDashRequestModifier(dashjs, context, origin) };
  } catch {
    return { player, relayed: false };
  }
}

function showResolverRefusal(data) {
  const type = resolverRefusalType(data);
  if (!type) return false;
  spin(false);
  if (type === "drm") {
    setStageMessage("DRM playback unavailable", "This lecture uses an upstream license that this player cannot open.");
    note("Ye lecture Widevine-DRM upstream par hai; isme playback available nahi hai.");
  } else {
    shell.classList.add("is-locked");
    setStageMessage("Purchase required", "This lecture is locked upstream. Your purchase keeps it protected.");
    note("Ye content upstream par locked hai (purchase required).");
  }
  return true;
}

async function resolve(warmHls = null, warmDash = null) {
  const generation = ++resolveGeneration;
  stopEngines();
  shell.classList.remove("is-locked");
  spin(true);
  if (locked || requestedDrm) {
    // A URL-supplied lock/DRM flag is an authorization answer too. Show the
    // same refusal as the resolver instead of racing a supplied fallback URL.
    showResolverRefusal({ locked, drm: requestedDrm });
    return;
  }
  note("Stream taiyaar kar rahe hain…");
  const qs = new URLSearchParams({
    view: "play",
    course: courseId,
    content: contentId,
    file: q.get("file") || "",
    download: q.get("download") || "",
    vdc: q.get("vdc") || "",
    locked: q.get("locked") || (locked ? "1" : "0"),
    purchased: q.get("purchased") || "0",
    drm: q.get("drm") || q.get("drm_protected") || q.get("is_drm") || "",
  });

  let d = null;
  let apiOrigin = location.origin;
  try {
    // The fastest healthy JSON answer wins. If Vercel is behind SSO or its
    // deployment is old, the main Worker still gets a chance to resolve it.
    const answer = await ntApiRequest(`/api/nexttopper?${qs}`, { timeoutMs: 5000 });
    if (generation !== resolveGeneration) return;
    d = answer.data;
    apiOrigin = answer.origin;
  } catch (error) {
    // Keep a valid JSON refusal: it is not a transport failure and must not
    // trigger a browser retry that could bypass its lock/DRM instruction.
    d = error?.ntData || null;
  }

  if (generation !== resolveGeneration) return;
  if (showResolverRefusal(d)) return;
  if (d?.needsDirect || !d?.success) {
    note("Seedha upstream se stream maang rahe hain…");
    // A successful download plan can still be only a fallback when the VDC
    // resolver was challenged. Let the browser try the canonical /vc or
    // content-details response before accepting that fallback.
    d = (await ntBrowserResolvePlay()) || d;
  }
  if (generation !== resolveGeneration) return;
  if (showResolverRefusal(d)) return;
  if (!d?.success) {
    spin(false);
    note(`Yeh lecture abhi play nahi ho raha: ${d?.error || "stream nahi mila"} — ↻ se try karo.`);
    return;
  }

  // A relative proxy URL belongs to the origin that returned it. Making it
  // absolute prevents a Worker answer from accidentally calling Vercel (or
  // vice versa) for every playlist and segment.
  if (d.proxyUrl) {
    try { d.proxyUrl = ntApiUrl(d.proxyUrl, apiOrigin); } catch { /* keep the original */ }
  }
  if (d.playerProxyUrl) {
    try { d.playerProxyUrl = ntApiUrl(d.playerProxyUrl, apiOrigin); } catch { /* keep the original */ }
  }
  if (d.kind === "youtube") {
    const m = d.url.match(/(?:v=|youtu\.be\/)([\w-]{6,})/);
    shell.classList.add("has-source");
    v.hidden = true;
    const f = $("#ntwFrame");
    f.src = m ? `https://www.youtube-nocookie.com/embed/${m[1]}?autoplay=1` : d.url;
    f.hidden = false;
    spin(false);
    note("YouTube lecture");
    return;
  }
  const src = d.proxyUrl || d.url;
  // Keep the engine selection explicit: an HLS answer never waits for DASH,
  // and a DASH answer never pays for the HLS bundle.
  const hlsLibrary = d.kind === "hls" ? ensureHls() : null;

  if (d.kind === "dash") {
    const dashjs = await (warmDash || ensureDash());
    if (generation !== resolveGeneration) return;
    const nativeDash = (label = "DASH") => {
      if (v.canPlayType?.("application/dash+xml")) {
        // Native DASH can use the authorised CDN directly; the rewritten MPD
        // is specifically for dash.js/MSE, whose relative URLs need the proxy.
        attachNative(d.url || src, label);
        return true;
      }
      spin(false);
      note("Is browser mein DASH playback available nahi hai — ↻ se fresh try karo.");
      return false;
    };
    if (dashjs) {
      let nativeTried = false;
      try {
        const created = createDashPlayer(dashjs, apiOrigin);
        dash = created.player;
        dash.updateSettings?.({
          streaming: {
            abr: { autoSwitchBitrate: { video: true }, initialBitrate: { video: 800 } },
            buffer: { fastSwitchEnabled: true, stableBufferTime: 90, bufferTimeAtTopQuality: 150 },
          },
        });
        dash.on?.("streamInitialized", () => {
          if (generation !== resolveGeneration) return;
          spin(false);
          note("Lecture ready hai (DASH)");
          playVideo();
        });
        dash.on?.("error", () => {
          if (generation !== resolveGeneration) return;
          if (!nativeTried && v.canPlayType?.("application/dash+xml")) {
            nativeTried = true;
            note("DASH engine ruk gaya — native playback try kar rahe hain…");
            try { dash.reset(); } catch { /* already detached */ }
            dash = null;
            attachNative(d.url || src, "DASH native");
            return;
          }
          spin(false);
          note("DASH stream ruk gaya — ↻ se fresh try karo.");
        });
        const dashSource = created.relayed && d.playerProxyUrl ? d.playerProxyUrl : src;
        dash.initialize(v, dashSource, false);
        spin(false);
        note("Lecture ready hai (DASH)");
        return;
      } catch {
        try { dash?.reset(); } catch { /* already detached */ }
        dash = null;
      }
    }
    nativeDash();
    return;
  }

  if (d.kind === "hls") {
    const Hls = await (warmHls || hlsLibrary);
    if (generation !== resolveGeneration) return;
    if (Hls && Hls.isSupported()) {
      let onPhone = window.innerWidth < 640;
      try { onPhone = onPhone || document.documentElement.dataset.device === "phone"; } catch { /* desktop default */ }
      hls = new Hls({
        // A real read-ahead buffer absorbs short network wobbles. The first
        // fragment still starts at the lowest rendition; ABR climbs afterward.
        maxBufferLength: onPhone ? 180 : 300,
        maxMaxBufferLength: onPhone ? 360 : 600,
        maxBufferSize: (onPhone ? 80 : 150) * 1000 * 1000,
        backBufferLength: 60,
        appendErrorMaxRetry: 6,
        maxStarvationDelay: 4,
        maxLoadingDelay: 4,
        maxBufferHole: 0.5,
        highBufferWatchdogPeriod: 4,
        nudgeMaxRetry: 6,
        nudgeOffset: 0.2,
        testBandwidth: false,
        abrEwmaFastVoD: 3,
        abrEwmaSlowVoD: 8,
        startLevel: 0,
        abrEwmaDefaultEstimate: 1500000,
        startFragPrefetch: true,
        abrBandWidthFactor: 0.85,
        abrBandWidthUpFactor: 0.7,
        fragLoadingMaxRetry: 10,
        manifestLoadingMaxRetry: 6,
        levelLoadingMaxRetry: 6,
        fragLoadingRetryDelay: 250,
        fragLoadingMaxRetryTimeout: 3000,
        manifestLoadingMaxRetryTimeout: 3000,
        levelLoadingMaxRetryTimeout: 3000,
        fragLoadingTimeOut: 20000,
        manifestLoadingTimeOut: 10000,
        levelLoadingTimeOut: 20000,
        lowLatencyMode: false,
        enableWorker: true,
        startPosition: -1,
        capLevelToPlayerSize: true,
        capLevelOnFPSDrop: true,
      });
      hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
        buildQuality(data.levels || []);
        buildAudio();
        playVideo();
      });
      hls.on(Hls.Events.LEVEL_SWITCHED, (_e, data) => {
        const l = hls.levels[data.level];
        if (l) $("#ntwQualityBtn").textContent = hls.autoLevelEnabled ? "Auto" : `${l.height}p`;
        buildAudio();
      });
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, buildAudio);
      if (Hls.Events.FRAG_BUFFERED) {
        let lastRefill = 0;
        hls.on(Hls.Events.FRAG_BUFFERED, () => {
          const now = Date.now();
          const rate = Math.max(1, Number(v.playbackRate) || 1);
          if (now - lastRefill < Math.max(2000, 6000 / rate)) return;
          try {
            const ahead = v.buffered.length ? v.buffered.end(v.buffered.length - 1) - v.currentTime : 0;
            if (ahead > 0 && ahead < 10 * rate && hls.autoLevelEnabled && hls.currentLevel > 0) {
              lastRefill = now;
              hls.nextLoadLevel = hls.currentLevel - 1;
            }
          } catch { /* buffered ranges are not ready yet */ }
        });
      }
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data?.fatal) return;
        const details = String(data.details || "");
        if (recoveryCount >= 2) {
          spin(false);
          note("Stream ruk gaya — ↻ se fresh try karo.");
          return;
        }
        recoveryCount += 1;
        recovered = true;
        if (/manifest|level|key/i.test(details)) {
          note("Stream link expire hua — fresh address la rahe hain…");
          if (recoveryTimer) clearTimeout(recoveryTimer);
          recoveryTimer = setTimeout(() => {
            recoveryTimer = null;
            if (generation === resolveGeneration) resolve();
          }, 300);
        } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          note("Network atka — stream phir se jod rahe hain…");
          try { hls.startLoad(); } catch { /* retry button remains */ }
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          note("Media error — recover kar rahe hain…");
          try { hls.recoverMediaError(); } catch { /* retry button remains */ }
        } else {
          spin(false);
          note("Stream ruk gaya — ↻ se fresh try karo.");
        }
      });
      // Register first: a warm cache can answer the manifest in the same task.
      hls.loadSource(src);
      hls.attachMedia(v);
    } else {
      attachNative(src, "HLS");
    }
  } else {
    // A resolved, unlocked MP4 may be reachable directly even when the
    // server-side relay cannot fetch it. Keep the relay as the first choice,
    // but never turn a resolver refusal/DRM response into a bypass: this
    // fallback exists only after a successful MP4 plan above.
    const fallback = d.kind === "mp4" && d.proxyUrl && d.url !== d.proxyUrl ? d.url : "";
    attachNative(src, d.kind === "mp4" ? "MP4" : "Video", fallback);
  }
  spin(false);
}

function buildQuality(levels) {
  const menu = $("#ntwQualityMenu");
  menu.querySelectorAll("[data-quality]:not([data-quality='-1'])").forEach((b) => b.remove());
  levels.forEach((l, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.quality = String(i);
    b.textContent = `${l.height}p · ${Math.round((l.bitrate || 0) / 1000)} kbps`;
    menu.appendChild(b);
  });
  menu.querySelectorAll("[data-quality]").forEach((b) => {
    b.onclick = () => {
      const i = Number(b.dataset.quality);
      if (hls) hls.nextLevel = i;
      menu.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      $("#ntwQualityBtn").textContent = i < 0 ? "Auto" : `${levels[i]?.height || ""}p`;
      toggleMenu(menu, false);
    };
  });
}

function buildAudio() {
  const menu = $("#ntwAudioMenu");
  const tracks = hls?.audioTracks || [];
  // Rebuilding a menu must not accumulate handlers or a second “muxed” row.
  menu.querySelectorAll("[data-audio]:not([data-audio='-1']), .ntw-audio-generated").forEach((b) => b.remove());
  const defaultButton = menu.querySelector("[data-audio='-1']");
  if (defaultButton) {
    defaultButton.textContent = tracks.length ? "Default (muxed)" : "Muxed audio (video ke saath)";
    defaultButton.classList.toggle("on", !tracks.length || hls?.audioTrack === -1);
  }
  tracks.forEach((t, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.audio = String(i);
    b.textContent = t.name || t.lang || `Audio ${i + 1}`;
    if (i === hls?.audioTrack) b.classList.add("on");
    menu.appendChild(b);
  });
  menu.querySelectorAll("[data-audio]").forEach((b) => {
    b.onclick = () => {
      const i = Number(b.dataset.audio);
      if (hls && i >= 0) hls.audioTrack = i;
      menu.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      toggleMenu(menu, false);
    };
  });
}

/* ---------- controls ---------- */
const togglePlay = () => {
  if (locked || requestedDrm) {
    showResolverRefusal({ locked, drm: requestedDrm });
    return;
  }
  // A pending/rejected autoplay request can leave paused=false without a
  // playing event. Only pause when playback actually started; otherwise the
  // next click must retry play instead of accidentally pausing the request.
  if (playbackStarted && !v.paused && !autoplayBlocked) {
    v.pause();
    return;
  }
  autoplayBlocked = false;
  if (v.error) {
    note("Video source reload kar rahe hain…");
    void resolve();
    return;
  }
  playVideo(true);
};
$("#ntwPlay").addEventListener("click", togglePlay);
$("#ntwBigPlay").addEventListener("click", togglePlay);
v.addEventListener("click", togglePlay);
const seekBy = (d) => {
  v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + d));
  const fx = $(d < 0 ? "#ntwFxL" : "#ntwFxR");
  fx.classList.add("show");
  setTimeout(() => fx.classList.remove("show"), 550);
};
$("#ntwBack10").addEventListener("click", () => seekBy(-10));
$("#ntwFwd10").addEventListener("click", () => seekBy(10));
$("#ntwCBack").addEventListener("click", (e) => { e.stopPropagation(); seekBy(-10); });
$("#ntwCFwd").addEventListener("click", (e) => { e.stopPropagation(); seekBy(10); });

let lastTap = 0;
shell.addEventListener("dblclick", (e) => {
  const r = shell.getBoundingClientRect();
  seekBy(e.clientX - r.left < r.width / 2 ? -10 : 10);
});
shell.addEventListener("touchend", (e) => {
  const now = Date.now();
  if (now - lastTap < 300) {
    const t = e.changedTouches[0];
    const r = shell.getBoundingClientRect();
    seekBy(t.clientX - r.left < r.width / 2 ? -10 : 10);
  }
  lastTap = now;
});

v.addEventListener("play", () => {
  shell.classList.add("playing");
  setPlayerIcon("#ntwPlay", "pause");
  setPlayerIcon("#ntwBigPlay", "pause");
  $("#ntwPlay").setAttribute("aria-label", "Pause");
  $("#ntwBigPlay").setAttribute("aria-label", "Pause lecture");
});
v.addEventListener("pause", () => {
  playbackStarted = false;
  shell.classList.remove("playing");
  setPlayerIcon("#ntwPlay", "play");
  setPlayerIcon("#ntwBigPlay", "play");
  $("#ntwPlay").setAttribute("aria-label", "Play");
  $("#ntwBigPlay").setAttribute("aria-label", "Play lecture");
});
v.addEventListener("error", () => {
  playbackStarted = false;
  spin(false);
  if (locked || v.error?.code === 1) return;
  if (nativeFallback && !nativeFallbackTried) {
    const fallback = nativeFallback;
    nativeFallback = "";
    nativeFallbackTried = true;
    note("Media relay ruk gaya — direct MP4 source try kar rahe hain…");
    v.src = fallback;
    try { v.load(); } catch { /* jsdom and older browsers */ }
    playVideo();
    return;
  }
  note("Video load nahi hua — ↻ se fresh try karo.");
});
v.addEventListener("waiting", () => { spin(true); armStallWatchdog(); });
v.addEventListener("playing", () => {
  playbackStarted = true;
  if (stallTimer) clearTimeout(stallTimer);
  stallTimer = null;
  recoveryCount = 0;
  recovered = false;
  spin(false);
});
v.addEventListener("volumechange", paintAudio);
$("#ntwMute").addEventListener("click", () => { v.muted = !v.muted; paintAudio(); });
$("#ntwVol").addEventListener("input", (e) => { v.volume = Number(e.target.value); v.muted = v.volume === 0; paintAudio(); });

const updateProgress = () => {
  const duration = Number.isFinite(v.duration) ? v.duration : 0;
  const percent = duration ? Math.max(0, Math.min(100, (v.currentTime / duration) * 100)) : 0;
  $("#ntwPlayed").style.width = `${percent}%`;
  $("#ntwProgress").style.setProperty("--ntw-progress", `${percent}%`);
  $("#ntwProgress").setAttribute("aria-valuenow", String(Math.round(percent)));
  $("#ntwProgress").setAttribute("aria-valuetext", `${fmt(v.currentTime)} of ${fmt(duration)}`);
  $("#ntwTime").textContent = `${fmt(v.currentTime)} / ${fmt(duration)}`;
};
v.addEventListener("timeupdate", () => {
  updateProgress();
  if (v.currentTime > 5 && !v.ended && contentId) localStorage.setItem(POS_KEY(contentId), String(Math.floor(v.currentTime)));
});
v.addEventListener("progress", () => {
  try {
    const d = v.duration || 0;
    if (d && v.buffered.length) $("#ntwBuffered").style.width = `${(v.buffered.end(v.buffered.length - 1) / d) * 100}%`;
  } catch { /* no buffered ranges yet */ }
});
v.addEventListener("loadedmetadata", () => {
  const at = Number(localStorage.getItem(POS_KEY(contentId)) || 0);
  if (at > 5 && v.duration && at < v.duration - 10) v.currentTime = at;
  updateProgress();
  paintAudio();
});
v.addEventListener("ended", () => {
  playbackStarted = false;
  if (contentId) localStorage.removeItem(POS_KEY(contentId));
  const i = siblings.findIndex((s) => s.id === contentId);
  if (i >= 0 && siblings[i + 1]) {
    note("Lecture khatm — agla chala rahe hain…");
    setTimeout(() => goTo(siblings[i + 1]), 1500);
  }
});
$("#ntwProgress").addEventListener("click", (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  if (v.duration && r.width) v.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * v.duration;
});
$("#ntwProgress").addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    e.preventDefault();
    e.stopPropagation();
    seekBy(e.key === "ArrowLeft" ? -5 : 5);
  } else if (e.key === "Home" && Number.isFinite(v.duration)) {
    e.preventDefault();
    e.stopPropagation();
    v.currentTime = 0;
  } else if (e.key === "End" && Number.isFinite(v.duration)) {
    e.preventDefault();
    e.stopPropagation();
    v.currentTime = Math.max(0, v.duration - 1);
  }
});

const menuIds = ["#ntwSpeedMenu", "#ntwQualityMenu", "#ntwAudioMenu"];
const menuButtons = { ntwSpeedMenu: "#ntwSpeedBtn", ntwQualityMenu: "#ntwQualityBtn", ntwAudioMenu: "#ntwAudioBtn" };
const toggleMenu = (menu, showIt) => {
  const open = showIt === undefined ? menu.hidden : !showIt;
  for (const selector of menuIds) {
    const item = $(selector);
    const isOpen = item === menu && open;
    item.hidden = !isOpen;
    const button = $(menuButtons[item.id]);
    if (button) button.setAttribute("aria-expanded", String(isOpen));
  }
};
const closeMenus = () => {
  for (const selector of menuIds) {
    const item = $(selector);
    item.hidden = true;
    const button = $(menuButtons[item.id]);
    if (button) button.setAttribute("aria-expanded", "false");
  }
};
$("#ntwSpeedBtn").addEventListener("click", () => toggleMenu($("#ntwSpeedMenu")));
$("#ntwQualityBtn").addEventListener("click", () => toggleMenu($("#ntwQualityMenu")));
$("#ntwAudioBtn").addEventListener("click", () => toggleMenu($("#ntwAudioMenu")));
$("#ntwSpeedMenu").querySelectorAll("[data-speed]").forEach((b) =>
  b.addEventListener("click", () => {
    v.playbackRate = Number(b.dataset.speed);
    $("#ntwSpeedBtn").textContent = `${b.dataset.speed}×`;
    $("#ntwSpeedMenu").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    toggleMenu($("#ntwSpeedMenu"), false);
  })
);
document.addEventListener("click", (e) => {
  if (!e.target.closest(".ntw-menuwrap")) closeMenus();
});

$("#ntwStatsBtn").addEventListener("click", () => { $("#ntwStats").hidden = !$("#ntwStats").hidden; });
const statsTimer = setInterval(() => {
  if ($("#ntwStats").hidden) return;
  const q2 = v.getVideoPlaybackQuality?.();
  $("#ntwStRes").textContent = v.videoWidth ? `${v.videoWidth}×${v.videoHeight}` : "—";
  const l = hls?.levels?.[hls.currentLevel];
  $("#ntwStBitrate").textContent = l ? `${Math.round(l.bitrate / 1000)} kbps` : "—";
  $("#ntwStAudio").textContent = v.muted ? "muted" : audioReport();
  let ahead = 0;
  try {
    for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime && v.currentTime <= v.buffered.end(i)) ahead = v.buffered.end(i) - v.currentTime;
  } catch { /* ranges not ready */ }
  $("#ntwStBuffer").textContent = `${ahead.toFixed(1)}s`;
  $("#ntwStDropped").textContent = q2 ? String(q2.droppedVideoFrames) : "—";
  $("#ntwStEngine").textContent = hls ? "hls.js" : dash ? "dash.js" : "native";
}, 1000);

$("#ntwRetry").addEventListener("click", () => {
  recovered = false;
  recoveryCount = 0;
  resolve();
});
$("#ntwPip").addEventListener("click", async () => {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await v.requestPictureInPicture();
  } catch { note("PiP is browser mein nahi chal raha."); }
});
$("#ntwFull").addEventListener("click", () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else shell.requestFullscreen?.();
});

function goTo(item) {
  const qs = new URLSearchParams({
    course: courseId, content: item.id, vdc: item.vdcId || "", file: item.fileUrl || "",
    download: item.downloadUrl || "",
    title: item.title, folder: folderId, courseTitle: q.get("courseTitle") || "",
    locked: queryFlag(item.locked) ? "1" : "0", purchased: queryFlag(item.purchased) ? "1" : "0",
    drm: queryFlag(item.drm) ? "1" : "0",
  });
  location.href = ntPlayerUrl(qs.toString());
}
$("#ntwPrev").addEventListener("click", () => {
  const i = siblings.findIndex((s) => s.id === contentId);
  if (i > 0) goTo(siblings[i - 1]);
});
$("#ntwNext").addEventListener("click", () => {
  const i = siblings.findIndex((s) => s.id === contentId);
  if (i >= 0 && siblings[i + 1]) goTo(siblings[i + 1]);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeMenus();
    return;
  }
  if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")) return;
  const k = e.key.toLowerCase();
  if (k === " " || k === "k") { e.preventDefault(); togglePlay(); }
  else if (k === "arrowleft" || k === "j") seekBy(-10);
  else if (k === "arrowright" || k === "l") seekBy(10);
  else if (k === "f") $("#ntwFull").click();
  else if (k === "m") { v.muted = !v.muted; paintAudio(); }
  else if (k === "i") $("#ntwStatsBtn").click();
});

/* ---------- up next ---------- */
let upNextScheduled = false;
let upNextRequest = 0;

function siblingField(raw, ...keys) {
  for (const key of keys) {
    const value = raw?.[key];
    if (value !== undefined && value !== null && String(value).trim() !== "") return value;
  }
  return "";
}

function siblingAnyFlag(raw, ...keys) {
  for (const key of keys) {
    const camel = key.replace(/_([a-z])/g, (match, letter) => letter.toUpperCase());
    for (const source of [raw, raw?.data]) {
      if (source && typeof source === "object" && queryFlag(source[key] ?? source[camel])) return true;
    }
  }
  return false;
}

/** Only HTTPS images (or same-origin HTTP in local preview) are safe to put
 *  in the sidebar. Upstream titles are always assigned with textContent. */
function siblingThumbnail(raw) {
  try {
    const url = new URL(String(raw || ""), location.href);
    if (url.protocol === "https:" || (url.protocol === "http:" && url.origin === location.origin)) return url.toString();
  } catch { /* a missing/broken thumbnail is not a playback error */ }
  return "";
}

function normalizeSibling(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = String(siblingField(raw, "id", "content_id", "contentId", "entity_id", "item_id") || "").trim();
  if (!id) return null;
  const rawKind = String(siblingField(raw, "kind", "type", "item_type", "content_type") || "").toLowerCase();
  if (rawKind && rawKind !== "video" && rawKind !== "lecture") return null;
  if (!rawKind && !siblingField(raw, "file_url", "fileUrl", "download_url", "downloadUrl", "vdc_id", "vdcId")) return null;
  const isLocked = queryFlag(siblingField(raw, "is_locked", "isLocked", "locked"));
  const isPurchased = queryFlag(siblingField(raw, "is_purchased", "isPurchased", "purchased"));
  const isDrm = siblingAnyFlag(raw, "drm", "drm_protected", "is_drm");
  return {
    ...raw,
    id,
    kind: "video",
    title: String(siblingField(raw, "title", "name", "content_title") || "Untitled lecture").trim(),
    thumbnail: siblingThumbnail(siblingField(raw, "thumbnail", "image", "thumb")),
    duration: String(siblingField(raw, "duration", "total_time", "video_duration") || "").trim(),
    fileUrl: String(siblingField(raw, "file_url", "fileUrl", "url") || "").trim(),
    downloadUrl: String(siblingField(raw, "download_url", "downloadUrl") || "").trim(),
    vdcId: String(siblingField(raw, "vdc_id", "vdcId", "video_id") || "").trim(),
    locked: isLocked ? 1 : 0,
    purchased: isPurchased ? 1 : 0,
    drm: isDrm ? 1 : 0,
  };
}

function siblingDuration(item) {
  const seconds = Number(item.duration);
  if (!Number.isFinite(seconds) || seconds <= 0) return "Lecture";
  return `${Math.max(1, Math.round(seconds / 60))} min`;
}

function updatePlayerNavigation() {
  const index = siblings.findIndex((item) => String(item.id) === String(contentId));
  const previous = $("#ntwPrev");
  const next = $("#ntwNext");
  if (previous) previous.disabled = index <= 0;
  if (next) next.disabled = index < 0 || !siblings[index + 1];
}

function upNextMessage(text, retry = false) {
  const container = $("#ntwUpNext");
  const message = document.createElement("p");
  message.className = "ntw-next-empty";
  message.textContent = text;
  container.replaceChildren(message);
  if (retry) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ntw-next-retry";
    button.textContent = "Try again";
    button.addEventListener("click", () => { void loadUpNext(); });
    container.appendChild(button);
  }
}

function renderUpNext() {
  const container = $("#ntwUpNext");
  const upcoming = siblings.filter((item) => String(item.id) !== String(contentId));
  const count = $("#ntwNextCount");
  if (count) count.textContent = upcoming.length ? `${upcoming.length} lecture${upcoming.length === 1 ? "" : "s"}` : "This folder";
  container.replaceChildren();
  if (!upcoming.length) {
    upNextMessage("Is folder mein aur lectures nahi hain.");
    updatePlayerNavigation();
    return;
  }
  for (const item of upcoming) {
    const button = document.createElement("button");
    button.className = `ntw-nextitem${item.locked && !item.purchased ? " is-locked" : ""}`;
    button.dataset.go = item.id;
    button.type = "button";
    const restricted = item.locked && !item.purchased;
    button.setAttribute("aria-label", `${item.title}${restricted ? " — purchase required" : ""}`);

    const thumbnail = document.createElement("span");
    thumbnail.className = "ntw-nextthumb";
    if (item.thumbnail) {
      const image = document.createElement("img");
      image.src = item.thumbnail;
      image.alt = "";
      image.loading = "lazy";
      image.referrerPolicy = "no-referrer";
      image.addEventListener("error", () => image.remove(), { once: true });
      thumbnail.appendChild(image);
    } else {
      const placeholder = document.createElement("span");
      placeholder.className = "ntw-nextplaceholder";
      placeholder.textContent = "▶";
      placeholder.setAttribute("aria-hidden", "true");
      thumbnail.appendChild(placeholder);
    }
    button.appendChild(thumbnail);

    const copy = document.createElement("span");
    copy.className = "ntw-nextcopy";
    const name = document.createElement("strong");
    name.textContent = item.title;
    const meta = document.createElement("span");
    meta.className = "ntw-nextmeta";
    meta.textContent = restricted ? "Locked · purchase required" : `${siblingDuration(item)} · Lecture`;
    copy.append(name, meta);
    button.appendChild(copy);

    const arrow = document.createElement("span");
    arrow.className = "ntw-nextarrow";
    arrow.textContent = "↗";
    arrow.setAttribute("aria-hidden", "true");
    button.appendChild(arrow);
    button.addEventListener("click", () => goTo(item));
    container.appendChild(button);
  }
  updatePlayerNavigation();
}

async function requestUpNextFolder(source = "") {
  const params = new URLSearchParams({ view: "content", course: courseId, folder: folderId });
  if (source) params.set("source", source);
  const answer = await ntApiRequest(`/api/nexttopper?${params}`, { timeoutMs: 6000, allowFailure: true });
  return answer.data;
}

async function loadUpNext() {
  if (locked || !courseId) return;
  const request = ++upNextRequest;
  if (!siblings.length) upNextMessage("Loading lectures…");
  const usable = (data) => Boolean(data && Array.isArray(data.items) && (data.success || data.empty));
  const videos = (data) => (Array.isArray(data?.items) ? data.items : []).map(normalizeSibling).filter(Boolean);
  try {
    let primary = null;
    try { primary = await requestUpNextFolder(); } catch { /* try the mirror below */ }
    if (request !== upNextRequest) return;
    let selected = primary;
    // The primary Nexthope route can be healthy but incomplete. A mirror
    // response is preferable whenever it has actual lectures to show.
    if (!usable(primary) || !videos(primary).length) {
      let alternate = null;
      try { alternate = await requestUpNextFolder("streamfiles"); } catch { /* keep the primary error */ }
      if (request !== upNextRequest) return;
      if (usable(alternate) && (videos(alternate).length || alternate.empty || !usable(primary))) selected = alternate;
    }
    if (!usable(selected)) throw new Error(selected?.error || "Lecture list unavailable");
    siblings = videos(selected);
    renderUpNext();
  } catch (error) {
    if (request !== upNextRequest) return;
    if (!siblings.length) upNextMessage(`Lectures nahi load hue: ${String(error?.message || error).slice(0, 100)}`, true);
    updatePlayerNavigation();
  }
}
function scheduleUpNext() {
  if (locked || upNextScheduled) return;
  upNextScheduled = true;
  const run = () => loadUpNext().catch(() => {});
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 2500 });
  else setTimeout(run, 1200);
}
// The sidebar must never compete with the first manifest/segments.
v.addEventListener("playing", scheduleUpNext, { once: true });
const upNextTimer = locked ? null : setTimeout(scheduleUpNext, 5000);
window.addEventListener("pagehide", () => {
  resolveGeneration += 1;
  clearInterval(statsTimer);
  clearTimeout(upNextTimer);
  if (stallTimer) clearTimeout(stallTimer);
  stallTimer = null;
  stopEngines();
}, { once: true });

// Start the likely engine while the resolver is still working. This removes
// the old serial "resolve, then download 400–800 KB" gap. Explicit MP4/DASH
// files warm only the engine they can actually use.
const initialFile = q.get("file") || "";
// Warm only an engine that the explicit file can actually use. When the file
// is absent, the resolver tells us HLS vs DASH before either bundle loads.
const warmHls = !locked && /\.m3u8($|\?)/i.test(initialFile) ? ensureHls() : null;
const warmDash = !locked && /\.mpd($|\?)/i.test(initialFile) ? ensureDash() : null;
updatePlayerNavigation();
paintAudio();
resolve(warmHls, warmDash);
