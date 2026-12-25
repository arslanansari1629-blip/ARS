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

const $ = (s) => document.querySelector(s);
const q = new URLSearchParams(location.search);
const courseId = q.get("course") || "";
const contentId = q.get("content") || "";
const folderId = q.get("folder") || "0";
const title = q.get("title") || "Lecture";
const POS_KEY = (id) => `arsvibe.nt.pos.${id}`;

const v = $("#ntwVideo");
const shell = $("#ntwShell");
let hls = null;
let dash = null;
let siblings = [];
let recovered = false;

const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};
const note = (t) => ($("#ntwNote").textContent = t);
const spin = (on) => ($("#ntwSpin").style.display = on ? "block" : "none");

$("#ntwTitle").textContent = title;
$("#ntwStageTitle").textContent = title;
document.title = `${title} — Next Toppers · ArsVibe`;
$("#ntwMeta").textContent = q.get("courseTitle") || "Next Toppers";
$("#ntwBack").addEventListener("click", () => {
  location.href = courseId ? `/nexttopper?course=${encodeURIComponent(courseId)}` : "/nexttopper";
});

/* ---------- audio surface ---------- */
function paintAudio() {
  const badge = $("#ntwAudioBadge");
  const muted = v.muted || v.volume === 0;
  badge.textContent = muted ? "🔇 Muted" : "🔊 Audio";
  badge.classList.toggle("muted", muted);
  $("#ntwMute").textContent = muted ? "🔇" : "🔊";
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

function ntBrowserDeepUrl(node, depth = 0) {
  if (!node || depth > 6) return "";
  if (typeof node === "string") return /^https?:\/\/\S+\.(?:m3u8|mpd|mp4|pdf)(?:\?\S*)?$/i.test(node.trim()) ? node.trim() : "";
  if (Array.isArray(node)) {
    for (const x of node) {
      const hit = ntBrowserDeepUrl(x, depth + 1);
      if (hit) return hit;
    }
    return "";
  }
  if (typeof node === "object") {
    for (const k of ["file_url", "url", "m3u8_url", "stream_url", "link"]) {
      const hit = ntBrowserDeepUrl(node[k], depth + 1);
      if (hit) return hit;
    }
    for (const val of Object.values(node)) {
      const hit = ntBrowserDeepUrl(val, depth + 1);
      if (hit) return hit;
    }
  }
  return "";
}

async function ntBrowserResolvePlay() {
  const vdcId = q.get("vdc") || "";
  const tries = [];
  if (vdcId) tries.push(`https://apps.nexthope.sbs/nexttopper/api/vc?${encodeURIComponent(vdcId)}`);
  if (courseId && contentId)
    tries.push(
      `https://apps.nexthope.sbs/nexttopper/api/content-details?course_id=${encodeURIComponent(courseId)}&content_id=${encodeURIComponent(contentId)}&parent_course_id=0&vdc_id=${encodeURIComponent(vdcId)}`
    );

  const playable = (url) => {
    const isHls = /\.m3u8($|\?)/i.test(url);
    const isMp4 = /\.mp4($|\?)/i.test(url);
    return {
      success: true,
      kind: isHls ? "hls" : isMp4 ? "mp4" : "file",
      url,
      // HLS must ride our playlist proxy (segment rewriting); an mp4
      // rides the media relay. The proxy itself is served by the
      // Worker, which CAN reach the CloudFront CDN even though it
      // cannot reach the challenge-protected host.
      proxyUrl: isHls
        ? `/api/nexttopper?view=playlist&u=${encodeURIComponent(url)}`
        : isMp4
          ? `/api/media?url=${encodeURIComponent(url)}`
          : url,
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
        const url = ntBrowserDeepUrl(json);
        const result = url ? playable(url) : null;
        if (!result) throw new Error("No playable stream in the upstream answer");
        return result;
      })());
    }
  }
  // An explicit public file needs no resolver round trip at all.
  const direct = q.get("file") || "";
  if (direct && /\.m3u8($|\?)/i.test(direct)) {
    const result = playable(direct);
    if (result) attempts.push(Promise.resolve(result));
  }
  if (!attempts.length) return null;
  try {
    return await Promise.any(attempts);
  } catch {
    return null;
  }
}

function ntAbort(ms) {
  try {
    return typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
  } catch {
    return undefined;
  }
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

async function resolve() {
  spin(true);
  note("Stream taiyaar kar rahe hain…");
  const qs = new URLSearchParams({
    view: "play",
    course: courseId,
    content: contentId,
    file: q.get("file") || "",
    download: q.get("download") || "",
    vdc: q.get("vdc") || "",
  });
  let d = await fetch(`/api/nexttopper?${qs}`, {
    headers: { Accept: "application/json" },
    signal: ntAbort(8000),
  })
    .then((r) => r.json())
    .catch(() => null);
  if (!d?.success && (d?.needsDirect || !d)) {
    note("Seedha upstream se stream maang rahe hain…");
    d = (await ntBrowserResolvePlay()) || d;
  }
  if (!d?.success) {
    spin(false);
    note(`Yeh lecture abhi play nahi ho raha: ${d?.error || "stream nahi mila"} — ↻ se try karo.`);
    return;
  }
  if (d.kind === "youtube") {
    const m = d.url.match(/(?:v=|youtu\.be\/)([\w-]{6,})/);
    v.hidden = true;
    const f = $("#ntwFrame");
    f.src = m ? `https://www.youtube-nocookie.com/embed/${m[1]}?autoplay=1` : d.url;
    f.hidden = false;
    spin(false);
    note("YouTube lecture");
    return;
  }
  const src = d.proxyUrl || d.url;
  // Only the engine for this lecture is downloaded. In particular, a DASH
  // lecture must not pay for the HLS bundle (or vice versa).
  const hlsLibrary = d.kind === "hls" ? ensureHls() : null;
  if (d.kind === "dash") {
    const dashjs = await ensureDash();
    if (dashjs) {
      dash = dashjs.MediaPlayer().create();
      dash.initialize(v, src, true);
      spin(false);
      note("Lecture ready hai (DASH)");
      return;
    }
  }
  if (d.kind === "hls") {
    const Hls = await hlsLibrary;
    if (Hls && Hls.isSupported()) {
      // Start at the smallest rendition for a fast first frame, then let
      // ABR move up. Capping to the element avoids fetching 720p on a phone.
      hls = new Hls({
        maxBufferLength: 20,
        capLevelToPlayerSize: true,
        startLevel: 0,
        abrEwmaDefaultEstimate: 700000,
        maxStarvationDelay: 2,
        maxLoadingDelay: 2,
      });
      hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
        buildQuality(data.levels || []);
        buildAudio();
        v.play().catch(() => note("Play dabao — autoplay roka gaya hai."));
      });
      hls.on(Hls.Events.LEVEL_SWITCHED, (_e, data) => {
        const l = hls.levels[data.level];
        if (l) $("#ntwQualityBtn").textContent = hls.autoLevelEnabled ? "Auto" : `${l.height}p`;
        buildAudio();
      });
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, buildAudio);
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data?.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !recovered) {
          recovered = true;
          note("Network atka — stream phir se jod rahe hain…");
          hls.startLoad();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) {
          recovered = true;
          note("Media error — recover kar rahe hain…");
          hls.recoverMediaError();
        } else {
          spin(false);
          note("Stream ruk gaya — ↻ se fresh try karo.");
        }
      });
      // Register first: a warm cache can answer the manifest in the same
      // task, and missing MANIFEST_PARSED would leave the play button dead.
      hls.loadSource(src);
      hls.attachMedia(v);
    } else {
      // Native HLS (notably Safari) remains a no-library fallback.
      v.src = src;
      v.play().catch(() => {});
    }
  } else {
    v.src = src;
    v.play().catch(() => {});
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
  menu.querySelectorAll("[data-quality]").forEach((b) =>
    b.addEventListener("click", () => {
      const i = Number(b.dataset.quality);
      if (hls) hls.nextLevel = i;
      menu.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      $("#ntwQualityBtn").textContent = i < 0 ? "Auto" : `${levels[i]?.height || ""}p`;
      toggleMenu(menu, false);
    })
  );
}

function buildAudio() {
  const menu = $("#ntwAudioMenu");
  const tracks = hls?.audioTracks || [];
  menu.querySelectorAll("[data-audio]:not([data-audio='-1'])").forEach((b) => b.remove());
  tracks.forEach((t, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.audio = String(i);
    b.textContent = t.name || t.lang || `Audio ${i + 1}`;
    if (i === hls.audioTrack) b.classList.add("on");
    menu.appendChild(b);
  });
  // No split renditions upstream (muxed audio): say so honestly
  // instead of showing an empty menu that looks broken.
  if (!tracks.length) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = "Muxed audio (video ke saath)";
    b.classList.add("on");
    menu.appendChild(b);
  }
  menu.querySelectorAll("[data-audio]").forEach((b) =>
    b.addEventListener("click", () => {
      const i = Number(b.dataset.audio);
      if (hls && i >= 0) hls.audioTrack = i;
      menu.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
      toggleMenu(menu, false);
    })
  );
}

/* ---------- controls ---------- */
const togglePlay = () => (v.paused ? v.play().catch(() => {}) : v.pause());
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

v.addEventListener("play", () => { shell.classList.add("playing"); $("#ntwPlay").textContent = "⏸"; $("#ntwBigPlay").firstElementChild.textContent = "⏸"; });
v.addEventListener("pause", () => { shell.classList.remove("playing"); $("#ntwPlay").textContent = "▶"; $("#ntwBigPlay").firstElementChild.textContent = "▶"; });
v.addEventListener("waiting", () => spin(true));
v.addEventListener("playing", () => spin(false));
v.addEventListener("volumechange", paintAudio);
$("#ntwMute").addEventListener("click", () => { v.muted = !v.muted; paintAudio(); });
$("#ntwVol").addEventListener("input", (e) => { v.volume = Number(e.target.value); v.muted = v.volume === 0; paintAudio(); });

v.addEventListener("timeupdate", () => {
  const d = v.duration || 0;
  $("#ntwPlayed").style.width = d ? `${(v.currentTime / d) * 100}%` : "0";
  $("#ntwTime").textContent = `${fmt(v.currentTime)} / ${fmt(d)}`;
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
  paintAudio();
});
v.addEventListener("ended", () => {
  if (contentId) localStorage.removeItem(POS_KEY(contentId));
  const i = siblings.findIndex((s) => s.id === contentId);
  if (i >= 0 && siblings[i + 1]) {
    note("Lecture khatm — agla chala rahe hain…");
    setTimeout(() => goTo(siblings[i + 1]), 1500);
  }
});
$("#ntwProgress").addEventListener("click", (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  if (v.duration) v.currentTime = ((e.clientX - r.left) / r.width) * v.duration;
});

const toggleMenu = (menu, showIt) => {
  for (const m of ["#ntwSpeedMenu", "#ntwQualityMenu", "#ntwAudioMenu"]) $(m).hidden = m !== `#${menu.id}` ? true : showIt === undefined ? !menu.hidden : !showIt;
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
  if (!e.target.closest(".ntw-menuwrap")) for (const m of ["#ntwSpeedMenu", "#ntwQualityMenu", "#ntwAudioMenu"]) $(m).hidden = true;
});

$("#ntwStatsBtn").addEventListener("click", () => { $("#ntwStats").hidden = !$("#ntwStats").hidden; });
setInterval(() => {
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
  if (hls) { try { hls.destroy(); } catch { /* gone */ } hls = null; }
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
    title: item.title, folder: folderId, courseTitle: q.get("courseTitle") || "",
  });
  location.href = `/ntwatch?${qs}`;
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
async function loadUpNext() {
  if (!courseId) return;
  try {
    const d = await fetch(`/api/nexttopper?view=content&course=${encodeURIComponent(courseId)}&folder=${encodeURIComponent(folderId)}`, {
      headers: { Accept: "application/json" },
    }).then((r) => r.json());
    siblings = (d.items || []).filter((x) => x.kind === "video");
    $("#ntwUpNext").innerHTML = siblings
      .filter((s) => s.id !== contentId)
      .map((s) => `<button class="ntw-nextitem" data-go="${s.id}" type="button">${s.thumbnail ? `<img src="${s.thumbnail}" alt="" loading="lazy" />` : ""}<strong>${s.title}</strong><span>${s.duration && s.duration !== "0" ? `${Math.round(Number(s.duration) / 60)} min · ` : ""}Lecture</span></button>`)
      .join("") || `<p class="tiny dim">Is folder mein aur lectures nahi hain.</p>`;
    $("#ntwUpNext").querySelectorAll("[data-go]").forEach((el) =>
      el.addEventListener("click", () => {
        const item = siblings.find((s) => s.id === el.dataset.go);
        if (item) goTo(item);
      })
    );
  } catch { /* sidebar is garnish */ }
}
function scheduleUpNext() {
  if (upNextScheduled) return;
  upNextScheduled = true;
  const run = () => loadUpNext().catch(() => {});
  if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 2500 });
  else setTimeout(run, 1200);
}
// The sidebar must never compete with the first manifest/segments.
v.addEventListener("playing", scheduleUpNext, { once: true });
setTimeout(scheduleUpNext, 5000);

paintAudio();
resolve();
