/* Selection Way — TEST MODE native client.
   Batches → topics/classes → player (HLS classLink + MP4 ladder +
   PDF notes), all through /api/selectionway. Deliberately unlinked
   from the landing: the platform goes live only on the operator's
   word. No nested template literals (build gate). */

const view = document.getElementById("swView");
const crumbs = document.getElementById("swCrumbs");
const player = document.getElementById("swPlayer");
const video = document.getElementById("swVideo");
const sourceSel = document.getElementById("swSource");
const HlsCtor = window.Hls;
let hls = null;
let allBatches = [];
let activeCategory = "All";
let currentPlay = null;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const diag = (msg) => { const el = document.getElementById("swDiag"); if (el) el.textContent = msg; };
window.addEventListener("error", (e) => {
  diag("⚠️ Error: " + (e.message || "unknown") + " — page reload karke dekho, phir bhi aaye to ye line ka screenshot bhejo.");
});
const cache = new Map();

async function api(path) {
  if (cache.has(path)) return cache.get(path);
  const pending = fetch(path, { headers: { Accept: "application/json" } }).then(async (r) => {
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || data.success === false) throw new Error((data && data.error) || `Request failed (${r.status})`);
    return data;
  });
  cache.set(path, pending);
  try { return await pending; } catch (e) { cache.delete(path); throw e; }
}

function setCrumb(html) { crumbs.innerHTML = html; }
function skeleton(n) {
  let out = '<div class="sw-grid">';
  for (let i = 0; i < n; i++) out += '<div class="sw-skel"></div>';
  return out + "</div>";
}
function paintStats(patch) {
  const set = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.textContent = v; };
  set("swStatBatches", patch.batches);
  set("swStatClasses", patch.classes);
  set("swStatNotes", patch.notes);
  set("swStatCats", patch.cats);
}

function batchCard(b) {
  const meta = [];
  if (b.classesCount) meta.push(b.classesCount + " classes");
  if (b.topicsCount) meta.push(b.topicsCount + " topics");
  if (b.validity) meta.push("⏳ " + b.validity);
  const img = b.banner || b.facultyImage || "/assets/platforms/selectionway.png";
  const price = b.discountPrice > 0
    ? '<span class="sw-price-now">₹' + b.discountPrice + "</span>" + (b.price > b.discountPrice ? " <s>₹" + b.price + "</s>" : "")
    : (b.isFree ? '<span class="sw-price-now">Free</span>' : "");
  const badge = b.isLive ? '<span class="sw-badge sw-badge-live">● LIVE</span>'
    : (b.isRecorded ? '<span class="sw-badge">Recorded</span>' : (b.isFree ? '<span class="sw-badge">Free</span>' : ""));
  return '<a class="sw-card" href="#/batch/' + encodeURIComponent(b.id) + '">' +
    '<span class="sw-thumb"><img loading="lazy" src="' + esc(img) + '" alt="" onerror="this.onerror=null;this.src=&quot;/assets/platforms/selectionway.png&quot;" />' +
    '<span class="sw-badges">' + (b.mainCategory ? '<span class="sw-badge sw-badge-cat">' + esc(b.mainCategory) + "</span>" : "") + badge + "</span></span>" +
    "<h3>" + esc(b.title) + "</h3>" +
    (b.shortDescription ? "<p>" + esc(b.shortDescription) + "</p>" : "") +
    '<div class="sw-meta">' + meta.map((m) => "<span>" + esc(m) + "</span>").join("") + "</div>" +
    '<div class="sw-card-foot">' +
    (b.facultyName ? '<span class="sw-faculty"><img loading="lazy" src="' + esc(b.facultyImage || "/assets/platforms/selectionway.png") + '" alt="" onerror="this.onerror=null;this.src=&quot;/assets/platforms/selectionway.png&quot;" /> ' + esc(b.facultyName) + "</span>" : "<span></span>") +
    (price ? '<span class="sw-price">' + price + "</span>" : "") +
    "</div>" +
    "<span class=\"sw-cta\">Let's Study →</span></a>";
}

function renderHome() {
  setCrumb("");
  const cats = ["All", ...new Set(allBatches.map((b) => b.mainCategory).filter(Boolean))].sort();
  const q = (document.getElementById("swSearchInput").value || "").toLowerCase().trim();
  const items = allBatches.filter((b) =>
    (activeCategory === "All" || b.mainCategory === activeCategory) &&
    (!q || (b.title + " " + b.categoryName + " " + b.facultyName).toLowerCase().includes(q)));
  let html = '<div class="sw-chips">' + cats.map((c) =>
    '<button type="button" class="sw-chip' + (c === activeCategory ? " on" : "") + '" data-cat="' + esc(c) + '">' + esc(c) + "</button>").join("") + "</div>";
  html += '<p class="sw-count">' + items.length + " batches</p>";
  html += items.length ? '<div class="sw-grid">' + items.map(batchCard).join("") + "</div>"
    : '<p class="sw-msg">No batches match — search ya category badal kar dekho.</p>';
  view.innerHTML = html;
  view.querySelectorAll("[data-cat]").forEach((chip) => chip.addEventListener("click", () => {
    activeCategory = chip.getAttribute("data-cat");
    renderHome();
  }));
  paintStats({ batches: String(allBatches.length), cats: String(cats.length - 1) });
}

async function showHome() {
  if (!allBatches.length) {
    view.innerHTML = skeleton(8);
    let data;
    try {
      data = await api("/api/selectionway?view=batches");
    } catch (e) {
      data = await api("/api/selectionway?view=batches");
    }
    allBatches = data.items || [];
  }
  renderHome();
}

let batchTopics = [];
let batchIdNow = "";

async function showBatch(batchId) {
  batchIdNow = batchId;
  setCrumb('<a href="#/">← All batches</a>');
  view.innerHTML = skeleton(6) + '<p class="sw-msg">Batch load ho raha hai — bade batches (1000+ classes) me kuch seconds lag sakte hain…</p>';
  let data;
  try {
    data = await api("/api/selectionway?view=classes&id=" + encodeURIComponent(batchId));
  } catch (e) {
    cache.delete("/api/selectionway?view=classes&id=" + encodeURIComponent(batchId));
    data = await api("/api/selectionway?view=classes&id=" + encodeURIComponent(batchId));
  }
  batchTopics = data.topics || [];
  const c = data.course || {};
  paintStats({ classes: String(data.totalClasses || 0), notes: String(data.totalNotes || 0) });
  let html = '<div class="sw-batch-head">' +
    (c.bannerWide || c.banner ? '<img src="' + esc(c.bannerWide || c.banner) + '" alt="" />' : "") +
    "<div><h2>" + esc(c.title || "Batch") + "</h2>" +
    (c.shortDescription ? "<p>" + esc(c.shortDescription) + "</p>" : "") +
    '<div class="sw-meta">' +
    (c.mainCategory ? "<span>" + esc(c.mainCategory) + "</span>" : "") +
    "<span>" + (data.totalClasses || 0) + " classes</span><span>" + (data.totalNotes || 0) + " notes</span>" +
    (c.validity ? "<span>" + esc(c.validity) + "</span>" : "") + "</div>" +
    (c.facultyName ? '<p class="sw-faculty">👨‍🏫 ' + esc(c.facultyName) + "</p>" : "") +
    ((c.highlights && c.highlights.length) ? '<div class="sw-meta sw-highlights">' + c.highlights.slice(0, 6).map((h) => "<span>✓ " + esc(h) + "</span>").join("") + "</div>" : "") +
    "</div></div>";
  html += '<div class="sw-toolbar"><input id="swClassFilter" type="search" placeholder="Filter lectures in this batch…" aria-label="Filter lectures" /></div><div id="swTopics">';
  html += topicsHtml("");
  html += "</div>";
  view.innerHTML = html;
  const filter = document.getElementById("swClassFilter");
  let timer = null;
  filter.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      document.getElementById("swTopics").innerHTML = topicsHtml(filter.value.toLowerCase().trim());
      bindTopics();
    }, 200);
  });
  bindTopics();
  diag("✅ Batch loaded: " + (data.totalClasses || 0) + " classes, " + (data.totalNotes || 0) + " notes — topic kholo.");
}

/* Topics render as headers first; a topic's lecture rows are only
   built when it is opened (or when a search forces matches open) —
   a 1,300-class batch must not build 1,300 DOM rows up front. */
function topicsHtml(q) {
  let html = "";
  batchTopics.forEach((t, i) => {
    const classes = (t.classes || []).filter((c) => !q || (c.title + " " + c.teacherName + " " + c.sectionName).toLowerCase().includes(q));
    if (!classes.length) return;
    html += '<div class="sw-topic"><button type="button" class="sw-topic-head" data-topic="' + i + '">' +
      '<span>' + esc(t.topicName) + '</span><span class="sw-count">' + classes.length + ' lectures ▾</span></button>' +
      '<div class="sw-topic-body" data-body="' + i + '"' + (q ? "" : " hidden") + ">" + (q ? classesHtml(classes) : "") + "</div></div>";
  });
  return html || '<p class="sw-msg">No lectures match.</p>';
}

function classesHtml(classes) {
  let html = "";
  for (const c of classes) {
    const dur = c.duration ? Math.round(c.duration / 60) + " min" : "";
    const bits = [c.sectionName, c.teacherName, dur, c.pdfCount ? "📄 " + c.pdfCount : ""].filter(Boolean).join(" · ");
    html += '<div class="sw-class"><div><h4>' + esc(c.title) + "</h4><p>" + esc(bits) + "</p></div>" +
      (c.hasVideo ? '<button type="button" class="sw-watch" data-watch="' + esc(c.id) + '">▶ Watch</button>' : '<span class="sw-novideo">No video</span>') + "</div>";
  }
  return html;
}

function bindTopics() {
  view.querySelectorAll("[data-topic]").forEach((head) => head.addEventListener("click", () => {
    const i = head.getAttribute("data-topic");
    const body = view.querySelector('[data-body="' + i + '"]');
    if (!body) return;
    const open = body.hidden;
    body.hidden = !open;
    if (open && !body.innerHTML) {
      const q = (document.getElementById("swClassFilter")?.value || "").toLowerCase().trim();
      const t = batchTopics[Number(i)];
      const classes = (t.classes || []).filter((c) => !q || (c.title + " " + c.teacherName + " " + c.sectionName).toLowerCase().includes(q));
      body.innerHTML = classesHtml(classes);
      bindWatch();
    }
  }));
  bindWatch();
}

function bindWatch() {
  view.querySelectorAll("[data-watch]").forEach((btn) => {
    if (btn.dataset.bound) return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => openPlayer(batchIdNow, btn.getAttribute("data-watch")));
  });
}

function stopPlayer() {
  try { video.pause(); } catch { /* noop */ }
  stopEngine();
  stopStallWatch();
  playSources = [];
  sourceIndex = -1;
}

/* Tear down only the streaming engine (HLS instance / element src),
   keeping the player sheet, position and source list intact — a
   source switch must feel like a gear change, not a restart. */
function stopEngine() {
  if (hls) { try { hls.destroy(); } catch { /* noop */ } hls = null; }
  video.removeAttribute("src");
  try { video.load(); } catch { /* noop */ }
}

const proxied = (u) => "/api/selectionway?view=proxy&url=" + encodeURIComponent(u);
const isHlsUrl = (u) => /\.m3u8($|\?)/i.test(String(u || "").split("#")[0]);

/* ---- immortal playback ------------------------------------------------
   The old player attached HLS, called play() before the manifest
   existed, and on a fatal error simply wrote a line into the diag
   strip: the lecture "nahi chalta tha" and the student had to know
   to change Source by hand. This engine instead treats every source
   as one rung of a ladder — Auto HLS, then each MP4 quality — and
   climbs down it on its own: network error → reload, media error →
   recover, fatal → next source, stall → next source. A source that
   plays clears the ladder; the student presses Watch once. */
let playSources = [];
let sourceIndex = -1;
let currentClassId = "";
let resumePos = 0;
let hlsNetRetries = 0;
let hlsMediaRetries = 0;
let stallWatch = null;
let lastPlayhead = -1;
let lastSaveAt = 0;

function playerStatus(msg) {
  const el = document.getElementById("swPlayerStatus");
  if (el) el.textContent = msg || "";
}

function tryPlay() {
  const p = video.play();
  if (p && p.catch) p.catch(() => { /* autoplay policy: the native controls still offer play */ });
}

function applyResume() {
  if (resumePos > 5 && video.duration && Math.abs(video.currentTime - resumePos) > 2) {
    try { video.currentTime = resumePos; } catch { /* too early */ }
  }
}

function startStallWatch() {
  stopStallWatch();
  lastPlayhead = video.currentTime || 0;
  stallWatch = setInterval(() => {
    if (player.hidden || video.paused || video.ended) { lastPlayhead = video.currentTime || 0; return; }
    const now = video.currentTime || 0;
    if (Math.abs(now - lastPlayhead) < 0.05 && video.readyState < 3) {
      stopStallWatch();
      diag("⚠️ Stream atak gaya — agla source try kar raha hu…");
      switchSource(sourceIndex + 1, "Stream atak gaya");
      return;
    }
    lastPlayhead = now;
  }, 6000);
}
function stopStallWatch() { if (stallWatch) { clearInterval(stallWatch); stallWatch = null; } }

function switchSource(i, why) {
  if (!playSources.length) { playerStatus("Is lecture ka koi playable source nahi hai."); return; }
  if (i >= playSources.length) {
    sourceIndex = playSources.length - 1;
    playerStatus("Saare sources try kar liye — net slow ho sakta hai. Thodi der baad play dabao, ya Source badal kar dekho.");
    diag("⚠️ Saare sources fail — connection check karke play dabao.");
    return;
  }
  sourceIndex = i;
  if (sourceSel) sourceSel.value = String(i);
  const o = playSources[i];
  paintDownload(o);
  playerStatus((why ? why + " — " : "") + o.label + " chala raha hu…");
  attachSource(o);
}

function attachSource(o) {
  stopEngine();
  const url = proxied(o.url);
  if (isHlsUrl(o.url)) {
    const nativeHls = video.canPlayType && video.canPlayType("application/vnd.apple.mpegurl");
    if (HlsCtor && HlsCtor.isSupported()) {
      hlsNetRetries = 0;
      hlsMediaRetries = 0;
      hls = new HlsCtor({
        enableWorker: true,
        maxBufferLength: 120,
        maxMaxBufferLength: 600,
        fragLoadingMaxRetry: 6,
        fragLoadingTimeOut: 10000,
        manifestLoadingMaxRetry: 3,
        levelLoadingMaxRetry: 4,
        startLevel: -1,
      });
      hls.on(HlsCtor.Events.MANIFEST_PARSED, () => { applyResume(); tryPlay(); });
      hls.on(HlsCtor.Events.ERROR, (evt, data) => {
        if (!data || !data.fatal) return;
        const type = data.type;
        const Types = HlsCtor.ErrorTypes || {};
        if (type === Types.NETWORK_ERROR && hlsNetRetries < 2) {
          hlsNetRetries += 1;
          playerStatus("Network atka — wahi stream dobara jod raha hu (" + hlsNetRetries + "/2)…");
          try { hls.startLoad(); } catch { switchSource(sourceIndex + 1, "Stream jod nahi paya"); }
          return;
        }
        if (type === Types.MEDIA_ERROR && hlsMediaRetries < 2) {
          hlsMediaRetries += 1;
          playerStatus("Video pipeline atki — theek kar raha hu (" + hlsMediaRetries + "/2)…");
          try { hls.recoverMediaError(); } catch { switchSource(sourceIndex + 1, "Video pipeline theek nahi hui"); }
          return;
        }
        diag("⚠️ " + o.label + " fail (" + (data.details || type || "error") + ") — agla source…");
        switchSource(sourceIndex + 1, o.label + " nahi chala");
      });
      hls.attachMedia(video);
      hls.loadSource(url);
      return;
    }
    if (nativeHls) {
      video.src = url;
      video.addEventListener("canplay", function once() {
        video.removeEventListener("canplay", once);
        applyResume();
        tryPlay();
      });
      return;
    }
    switchSource(sourceIndex + 1, "HLS is browser mein nahi chalta");
    return;
  }
  video.src = url;
  video.addEventListener("canplay", function once() {
    video.removeEventListener("canplay", once);
    applyResume();
    tryPlay();
  });
}

/* The element itself failing (a dead MP4, a native-HLS refusal) is
   just another rung: move down the ladder instead of dying. HLS.js
   errors are handled in its own listener, so this only acts when no
   engine is attached. */
video.addEventListener("error", () => {
  if (player.hidden || hls || sourceIndex < 0) return;
  if (!video.getAttribute("src")) return;
  switchSource(sourceIndex + 1, "Ye source nahi chala");
});
video.addEventListener("waiting", () => { if (!player.hidden) playerStatus("Buffering…"); });
video.addEventListener("playing", () => {
  if (player.hidden) return;
  playerStatus("");
  diag("✅ Lecture chal raha hai — " + (playSources[sourceIndex] ? playSources[sourceIndex].label : ""));
  startStallWatch();
});
video.addEventListener("timeupdate", () => {
  if (!currentClassId) return;
  const now = Date.now();
  if (now - lastSaveAt < 5000) return;
  lastSaveAt = now;
  try {
    if (video.duration && video.currentTime > 5 && video.currentTime < video.duration - 10) {
      localStorage.setItem("swpos:" + currentClassId, String(Math.floor(video.currentTime)));
    }
  } catch { /* private mode */ }
});
video.addEventListener("ended", () => {
  if (currentClassId) { try { localStorage.removeItem("swpos:" + currentClassId); } catch { /* noop */ } }
  const nx = adjacentClass(1);
  if (nx) { playerStatus("Lecture khatm — agla lecture chala raha hu…"); openPlayer(batchIdNow, nx); }
});

function flatVideoClasses() {
  const out = [];
  for (const t of batchTopics) for (const c of t.classes || []) if (c.hasVideo) out.push(c.id);
  return out;
}
function adjacentClass(step) {
  const flat = flatVideoClasses();
  const at = flat.indexOf(currentClassId);
  if (at < 0) return "";
  return flat[at + step] || "";
}
function paintNav() {
  const prev = document.getElementById("swPrevBtn");
  const next = document.getElementById("swNextBtn");
  if (prev) prev.disabled = !adjacentClass(-1);
  if (next) next.disabled = !adjacentClass(1);
}

async function openPlayer(batchId, classId) {
  player.hidden = false;
  currentClassId = classId;
  document.getElementById("swPlayerTitle").textContent = "Loading…";
  document.getElementById("swPlayerMeta").textContent = "";
  document.getElementById("swPdfs").innerHTML = "";
  playerStatus("Lecture load ho raha hai…");
  paintNav();
  let data;
  try {
    data = await api("/api/selectionway?view=play&id=" + encodeURIComponent(batchId) + "&class=" + encodeURIComponent(classId));
  } catch (e) {
    /* One silent retry with a cold cache: a failed play lookup used
       to strand the sheet on "Loading…" forever. */
    cache.delete("/api/selectionway?view=play&id=" + encodeURIComponent(batchId) + "&class=" + encodeURIComponent(classId));
    try {
      data = await api("/api/selectionway?view=play&id=" + encodeURIComponent(batchId) + "&class=" + encodeURIComponent(classId));
    } catch (e2) {
      playerStatus("Lecture load nahi hua — connection check karke Retry dabao.");
      document.getElementById("swPlayerTitle").textContent = "Load fail ho gaya";
      diag("⚠️ Play API fail: " + (e2.message || e2));
      return;
    }
  }
  currentPlay = data;
  document.getElementById("swPlayerTitle").textContent = data.title || "Lecture";
  document.getElementById("swPlayerMeta").textContent = [data.topicName, data.teacherName].filter(Boolean).join(" · ");
  try { resumePos = Number(localStorage.getItem("swpos:" + classId) || 0) || 0; } catch { resumePos = 0; }

  const opts = [];
  const canHls = (HlsCtor && HlsCtor.isSupported()) || (video.canPlayType && video.canPlayType("application/vnd.apple.mpegurl"));
  if (data.classLink && (canHls || !isHlsUrl(data.classLink))) {
    opts.push({ label: isHlsUrl(data.classLink) ? "Auto (HLS)" : "Stream", url: data.classLink });
  }
  for (const r of data.recordings || []) opts.push({ label: "MP4 " + (r.quality || ""), url: r.url });
  playSources = opts;
  sourceSel.innerHTML = opts.map((o, i) => '<option value="' + i + '">' + esc(o.label) + "</option>").join("");
  sourceSel.onchange = () => switchSource(Number(sourceSel.value), "Source badla");
  if (!opts.length) {
    playerStatus("Is lecture ka koi playable source nahi mila — thodi der baad phir try karo.");
    diag("⚠️ Is lecture ka koi playable source nahi mila");
    return;
  }
  diag("✅ Lecture ready — " + opts.length + " sources, pehla khud chalega" + (resumePos > 5 ? ", wahi se resume jahan chhoda tha" : ""));
  switchSource(0, resumePos > 5 ? "Resume kar raha hu" : "");
  document.getElementById("swPdfs").innerHTML = (data.pdfs || []).map((p) =>
    '<a class="sw-pdf" href="' + esc(p.url) + '" target="_blank" rel="noopener">📄 ' + esc(p.name) + "</a>").join("");
  paintNav();
}

function paintDownload(o) {
  const dl = document.getElementById("swDownload");
  if (o && /\.mp4($|\?)/i.test(o.url)) { dl.href = proxied(o.url); dl.hidden = false; } else { dl.hidden = true; }
}

function closePlayer() {
  stopPlayer();
  stopStallWatch();
  player.hidden = true;
  currentPlay = null;
  currentClassId = "";
  playerStatus("");
}

document.getElementById("swPlayerClose").addEventListener("click", closePlayer);
document.getElementById("swPrevBtn").addEventListener("click", () => { const id = adjacentClass(-1); if (id) openPlayer(batchIdNow, id); });
document.getElementById("swNextBtn").addEventListener("click", () => { const id = adjacentClass(1); if (id) openPlayer(batchIdNow, id); });
document.getElementById("swBackBtn").addEventListener("click", () => { video.currentTime = Math.max(0, (video.currentTime || 0) - 10); });
document.getElementById("swFwdBtn").addEventListener("click", () => { video.currentTime = (video.currentTime || 0) + 10; });
player.addEventListener("click", (e) => { if (e.target === player) closePlayer(); });
document.getElementById("swSpeed").addEventListener("change", (e) => { video.playbackRate = Number(e.target.value) || 1; });
document.getElementById("swPip").addEventListener("click", () => { if (video.requestPictureInPicture) video.requestPictureInPicture().catch(() => {}); });
document.getElementById("swFs").addEventListener("click", () => {
  const box = player.querySelector(".sw-player-box");
  if (box && box.requestFullscreen) box.requestFullscreen().catch(() => {});
});
document.addEventListener("keydown", (e) => {
  if (player.hidden) return;
  if (e.key === "Escape") closePlayer();
  if (e.key === " ") { e.preventDefault(); video.paused ? video.play().catch(() => {}) : video.pause(); }
  if (e.key === "ArrowRight") video.currentTime += 10;
  if (e.key === "ArrowLeft") video.currentTime -= 10;
});

let searchTimer = null;
document.getElementById("swSearchInput").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { if (!location.hash || location.hash === "#/") renderHome(); }, 250);
});
document.getElementById("swSearch").addEventListener("submit", (e) => {
  e.preventDefault();
  if (location.hash && location.hash !== "#/") location.hash = "#/";
  else renderHome();
});

function route() {
  const m = location.hash.match(/^#\/batch\/(.+)$/);
  const run = m ? showBatch(decodeURIComponent(m[1])) : showHome();
  run.catch((e) => {
    view.innerHTML = '<p class="sw-msg">Something went wrong: ' + esc(e.message) + ' <button type="button" class="sw-retry">Retry</button></p>';
    const retry = view.querySelector(".sw-retry");
    if (retry) retry.addEventListener("click", route);
  });
}
window.addEventListener("hashchange", route);
route();
