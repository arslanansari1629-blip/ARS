/* Lecture page — resolves the PW stream, drives the pro player, persists progress */

import {
  api,
  mountChrome,
  esc,
  qs,
  toast,
  fmtDate,
  getPrefs,
  setPref,
  setPageMeta,
  setStructuredData,
  clamp,
  ORIGIN,
} from "./app.js";
import { trackLecture } from "./library.js";
import { award } from "./progress.js";
import { loadLecture, loadContents, loadKhazana } from "./data.js";
import { upstream as upstreamJson } from "./client-api.js";
import { ProPlayer, fmtTime, folderOf } from "./player.js";

mountChrome("batches");

/**
 * The window this module booted in. The outage retry below is scheduled on a
 * plain timer; if the page has been replaced since (a navigation the module
 * cannot hear about), the retry must stand down rather than fire requests
 * from a page that no longer exists.
 */
const pageWindow = typeof window !== "undefined" ? window : null;

const batchId = qs("batch");
const subjectSlug = qs("subject");
const lectureId = qs("id");
const titleParam = qs("title");
const posterParam = qs("poster");
const subjectIdParam = qs("subjectId");
const topicIdParam = qs("topicId");

/**
 * Khazana lectures arrive by a different road.
 *
 * A Khazana archive is a *program*, so `?batch=` is the program id and the
 * schedule route (`/Schedule?BatchId=…`) answers nothing for it. The topic and
 * chapter travel in the query instead, and `/api/batch?khazana=contents` is what
 * returns them — the same endpoint the chapter list used to draw the row the
 * reader clicked. Nothing else about this page changes: the stream resolver,
 * the player and the notes viewer are the ones already used everywhere.
 */
const programId = qs("program");
const archiveMode = programId ? "1" : "";

/**
 * His method, adopted: play a lecture straight from its PW CDN address.
 *
 * Other PW players (vidcloud, aryavidya) are just `play.php?video_url=<…>`
 * — a page that takes the CloudFront `master.mpd` and plays it. The watch
 * page now accepts the same door: `?video_url=` (or `?url=`) with any PW
 * CDN address resolves through `/api/stream?url=` exactly like a Khazana
 * link, no batch/subject/id needed. The resolver still decides what is
 * playable (DRM and foreign hosts get their honest explanations).
 */
const directVideoUrl = (() => {
  const u = qs("video_url") || qs("url") || "";
  return /^https?:\/\//i.test(u) ? u : "";
})();
const topicSlug = qs("topic");
const chapterSlug = qs("chapter");
/**
 * Archive links carry the subject *slug*, because the topics and contents calls
 * are slug-addressed; the chapter page carries the chapter slug the same way.
 */
const khazanaSubject = programId ? subjectSlug : "";

const $ = (id) => document.getElementById(id);

const video = $("video");
const embed = $("embed");
const stage = $("playerStage");
const root = $("playerRoot");
const surface = $("playerSurface");
const veil = $("playerVeil");
const veilText = $("veilText");
const veilBuffer = $("veilBuffer");
const stoppedPane = $("playerStopped");
const stoppedTitle = $("stoppedTitle");
const bigPlayBtn = $("bigPlayBtn");
const gestureFlash = $("gestureFlash");
const scrubberTrack = document.querySelector("#scrubber .scrubber-track");

const overlay = $("overlay");
const overlayTitle = $("overlayTitle");
const overlayText = $("overlayText");
const overlayNote = $("overlayNote");
const overlayActions = $("overlayActions");
const spinner = $("spinner");

const titleEl = $("lectureTitle");
const metaEl = $("lectureMeta");
const docsEl = $("docs");
const docCount = $("docCount");
const crumbs = $("crumbs");
const aboutText = $("aboutText");
const positionLabel = $("positionLabel");
const queueNav = $("queueNav");

const playBtn = $("playBtn");
const prevBtn = $("prevBtn");
const nextBtn = $("nextBtn");
const pipBtn = $("pipBtn");
const fullscreenBtn = $("fullscreenBtn");
const skipBackBtn = $("skipBackBtn");
const skipFwdBtn = $("skipFwdBtn");
const muteBtn = $("muteBtn");
const volumeSlider = $("volume");
const nowState = $("nowState");
const nowTitle = $("nowTitle");
const nowProgress = $("nowProgress");
const nowPosition = $("nowPosition");
const nowDuration = $("nowDuration");
const nowPlay = $("nowPlay");
const nowBack = $("nowBack");
const nowFwd = $("nowFwd");
const qualitySelect = $("quality");
const statsBtn = $("statsBtn");
const settingsBtn = $("settingsBtn");
const playerMenu = $("playerMenu");
const menuSpeed = $("menuSpeed");
const statsPane = $("playerStats");
const healthChip = $("streamHealth");

const scrubber = $("scrubber");
const scrubberTip = $("scrubberTip");
const playedBar = $("playedBar");
const bufferedBar = $("bufferedBar");
const scrubberKnob = $("scrubberKnob");

const positionKey = `pos:${lectureId}`;
/** Where this lecture sits in its chapter, so "next" means the next class. */
let queue = { ids: [], titles: [], index: -1 };
/** Stream resolution attempts; each one bypasses the resolver's cache. */
let attempt = 0;
let currentPlan = null;
/** The CloudFront URL of a Khazana lecture, read once from the contents call. */
let knownVideoUrl = "";
/** Every row of the archive topic this lecture belongs to. */
let archiveItems = [];
let archiveLectures = [];
let pro = null;
let durations = { elapsed: true };
let statsVisible = false;

/* --------------------- instant start: warm engine -----------------------
 * The player used to meet its HLS engine only after the stream
 * resolved: resolve (seconds) -> download+parse hls.js -> manifest
 * -> first frame. The engine now warms at page boot, in parallel
 * with the resolve, so a ready plan meets a ready engine and the
 * first frame is one manifest away. Same-origin copy only (the
 * service worker pre-caches it), and purely best-effort. */
try {
  if (!window.Hls && !document.querySelector('script[data-engine="hls"]')) {
    const sc = document.createElement("script");
    sc.src = "/assets/vendor/hls.min.js";
    sc.async = true;
    sc.dataset.engine = "hls";
    document.head.appendChild(sc);
  }
} catch { /* the player still loads its engine the old way */ }

/* ------------------------------ page chrome ------------------------------ */

if (titleParam) {
  titleEl.textContent = titleParam;
  document.title = `${titleParam} — ArsVibe PW`;
}
crumbs.innerHTML = `<a href="/">Home</a> <span>/</span>
  <a href="/batch.html?id=${encodeURIComponent(batchId)}">Batch</a> <span>/</span>
  <a href="/subject.html?batch=${encodeURIComponent(batchId)}&subject=${encodeURIComponent(subjectSlug)}">Subject</a> <span>/</span>
  <span class="truncate">${esc(titleParam || "Lecture")}</span>`;

function checkUrl() {
  return `/api/check?batch=${encodeURIComponent(batchId)}&subject=${encodeURIComponent(
    subjectSlug
  )}&id=${encodeURIComponent(lectureId)}`;
}

/** The useful fallback is always available, even when the stream cannot be signed. */
function notesHref() {
  // Older watch links already carry the chapter id as `topicId`; newer ones
  // carry `chapter` + `chapterName`. Accept both so a resume/library link does
  // not turn the notes fallback into a chapter URL with empty fields.
  const chapter = qs("chapter") || qs("topicId") || "";
  const chapterName = qs("chapterName") || qs("name") || "";
  return `/chapter.html?batch=${encodeURIComponent(qs("batch") || "")}&subject=${encodeURIComponent(
    qs("subject") || ""
  )}&chapter=${encodeURIComponent(chapter)}&name=${encodeURIComponent(chapterName)}#notes`;
}
function notesLink(primary = false) {
  return `<a class="btn btn-${primary ? "primary" : "ghost"}" href="${notesHref()}">Open the notes &amp; DPPs for this chapter</a>`;
}

let overlayKind = "";
function showMessage(title, text, error = false, actions = "") {
  overlayKind = error ? "error" : "info";
  overlay.style.display = "grid";
  overlayTitle.textContent = title;
  overlayText.textContent = text;
  // An error is the answer; a running clock under it would only confuse.
  stopWaiting();
  spinner.style.display = "none";
  overlayActions.innerHTML = actions;
  overlay.style.background = error
    ? "radial-gradient(circle at 50% 40%, rgba(255,93,115,.18), rgba(5,6,12,.96))"
    : "radial-gradient(circle at 50% 40%, rgba(108,92,231,.28), rgba(5,6,12,.94))";
}

/**
 * Say what the wait is actually for, and how long it has been.
 *
 * "Preparing your lecture…" for eight seconds is indistinguishable from a page
 * that has hung, and the honest answer — the server is asking three mirrors for
 * a signature — is more reassuring than a spinner on its own. The elapsed count
 * is also the only thing that tells a student whether to keep waiting or reload,
 * so it is written in a live region rather than silently.
 *
 * Started once per load (not per message) so the number never resets to zero
 * while the student is looking at it.
 */
let waitingSince = 0;
let waitingTick = 0;

function noteFor(elapsed) {
  if (elapsed < 1200) return "Asking Physics Wallah for a signed link…";
  if (elapsed < 4000) return `Getting a signed link · ${Math.round(elapsed / 1000)}s`;
  if (elapsed < 9000) return `Some sources are slow to answer · ${Math.round(elapsed / 1000)}s`;
  return `Still trying — some sources are slow · ${Math.round(elapsed / 1000)}s`;
}

function startWaiting() {
  if (!overlayNote || waitingTick) return;
  waitingSince = Date.now();
  clearInterval(waitingTick);
  waitingTick = setInterval(() => {
    if (!waitingSince) return;
    overlayNote.hidden = false;
    overlayNote.textContent = noteFor(Date.now() - waitingSince);
  }, 1000);
  // A number in a browser; a handle under Node, where a stray interval would keep
  // a test process alive. The optional call is a no-op for the number.
  waitingTick.unref?.();
}

function stopWaiting() {
  if (waitingTick) clearInterval(waitingTick);
  waitingTick = 0;
  waitingSince = 0;
  if (overlayNote) {
    overlayNote.hidden = true;
    overlayNote.textContent = "";
  }
}

function showLoading(title, text) {
  overlayKind = "loading";
  overlay.style.display = "grid";
  overlayTitle.textContent = title;
  overlayText.textContent = text;
  spinner.style.display = "block";
  overlayActions.innerHTML = "";
  startWaiting();
}

function hideOverlay() {
  overlay.style.display = "none";
  overlayKind = "";
  stopWaiting();
}

if (!batchId || !subjectSlug || !lectureId) {
  showMessage("Missing lecture", "Open a lecture from a chapter list.", true);
} else {
  boot();
}

/* ------------------------------- boot / data ------------------------------ */

/**
 * Read one Khazana lecture out of its topic, and keep the list for the queue.
 *
 * The contents call returns the whole topic — lectures and notes together — so
 * one request gives the title, the video URL, the attached PDFs *and* the order
 * of the surrounding lectures. That is why this page needs no second lookup.
 */
async function loadArchiveLecture() {
  const data = await loadKhazana(programId, "contents", {
    subject: khazanaSubject,
    chapter: chapterSlug,
    topic: topicSlug,
  });
  archiveItems = Array.isArray(data.items) ? data.items : [];
  archiveLectures = archiveItems.filter((i) => i.kind === "lecture");

  const l = archiveItems.find((i) => i.id === lectureId) || null;
  if (!l) return null;

  // The URL the stream resolver will sign.
  knownVideoUrl = l.videoUrl || "";

  return {
    lecture: {
      id: l.id,
      title: l.title || titleParam || "Lecture",
      description: "",
      thumbnail: l.thumbnail || "",
      duration: l.duration || "",
      topicInfo: "Khazana archive",
      tags: topicSlug ? [topicSlug] : [],
    },
    // PW marks some archive lectures as not purchased. The lecture is still
    // listed and still opens when the source serves the video; when it does not,
    // the player reports the source's own refusal rather than a guess.
    docs: archiveItems
      .filter((i) => i.kind === "note" && i.fileUrl)
      .map((i) => ({ name: i.fileName || "Notes", url: i.fileUrl, kind: "pdf" })),
  };
}

/**
 * Prev/next inside a Khazana topic.
 *
 * This is a *separate* function from `loadQueue` because the batch queue asks a
 * different endpoint with a different address shape. Reusing it would have meant
 * a branch inside it that reads the archive's parameters — the kind of coupling
 * that later looks like a bug.
 */
function loadArchiveQueue() {
  const ids = archiveLectures.map((l) => l.id).filter(Boolean);
  queue = { ids, titles: list.map((l) => l.title || ""), index: ids.indexOf(lectureId) };
  const hasPrev = queue.index > 0;
  const hasNext = queue.index >= 0 && queue.index < queue.ids.length - 1;
  if (prevBtn) prevBtn.style.display = hasPrev ? "" : "none";
  if (nextBtn) nextBtn.style.display = hasNext ? "" : "none";
  if (queueNav) {
    queueNav.innerHTML =
      queue.index >= 0
        ? `<span class="pill">${queue.index + 1} of ${queue.ids.length}</span>`
        : "";
  }
  return queue;
}

async function boot() {
  showLoading("Preparing your lecture…", "Fetching stream details from Physics Wallah.");

  // Start resolving the stream *before* the metadata call, and await it after.
  // The schedule endpoint can take several seconds on a cold function; making
  // the player wait for a title it does not need was most of the time to the
  // first frame.
  const stream = startStream().catch(() => {
    /* the player has already reported this; boot must not die with it */
  });

  let detail = null;
  try {
    detail = archiveMode ? await loadArchiveLecture() : await loadLecture(batchId, subjectSlug, lectureId);
  } catch {
    // Lecture metadata is optional — the schedule endpoint may rate-limit.
    detail = null;
  }

  if (detail && detail.lecture) {
    const l = detail.lecture;
    titleEl.textContent = l.title || titleParam || "Lecture";
    document.title = `${l.title} — ArsVibe PW`;
    setPageMeta({
      title: `${l.title} — ArsVibe PW`,
      description: clamp(
        l.description || l.topicInfo || `${l.title} — class notes and DPP for this Physics Wallah lecture.`
      ),
      canonical: `${ORIGIN}/lecture?id=${encodeURIComponent(l.id || qs("id") || "")}`,
      image: l.thumbnail || undefined,
    });
    setStructuredData({
      "@context": "https://schema.org",
      "@type": "VideoObject",
      name: l.title,
      description: clamp(
        l.description || l.topicInfo || `${l.title} — a Physics Wallah lecture with its class notes and DPP.`,
        300
      ),
      thumbnailUrl: l.thumbnail || undefined,
      uploadDate: l.date || undefined,
      duration: l.duration || undefined,
      url: `${ORIGIN}/lecture?id=${encodeURIComponent(l.id || qs("id") || "")}`,
      inLanguage: "en",
      isAccessibleForFree: true,
      publisher: { "@type": "Organization", name: "ArsVibe", url: ORIGIN },
    });
    metaEl.textContent = [l.date ? fmtDate(l.date) : "", l.duration, l.topicInfo]
      .filter(Boolean)
      .join(" · ");
    aboutText.textContent =
      l.description || l.topicInfo || "No description published for this lecture.";
    if (l.thumbnail) video.poster = l.thumbnail;
    trackLecture({
      id: lectureId,
      title: l.title || titleParam,
      batch: batchId,
      subject: subjectSlug,
      thumbnail: l.thumbnail || "",
      duration: l.duration || "",
      chapter: (l.tags && l.tags[0]) || titleParam || "",
    });
    renderDocs(detail.docs || []);
    if (archiveMode) loadArchiveQueue();
    else loadQueue((l.tags && l.tags[0]) || "");
  } else {
    metaEl.textContent = "Lecture details are loading from the chapter list.";
    docsEl.innerHTML = `<div class="attach-empty">No attachments could be loaded for this lecture.</div>`;
    docCount.textContent = "0";
  }

  // The player may already be running; this only waits for it to finish. The
  // `.catch` matters: a thrown stream error used to reject here and abandon the
  // rest of `boot`, leaving the page on "Loading lecture…" with no message.
  await stream;
}

/**
 * Attachments: one fixed grid per file (badge / name / actions), so a long
 * name truncates inside its track instead of widening the player column.
 * The kind is inferred from the file, because "PDF" on a video is a lie.
 */
function docIcon(name) {
  const ext = String((name || "").split(".").pop() || "").toLowerCase();
  return { png: "IMG", jpg: "IMG", jpeg: "IMG", zip: "ZIP", mp4: "VID" }[ext] || "PDF";
}

function renderDocs(docs) {
  if (!docs.length) {
    docsEl.innerHTML = `<div class="attach-empty">No notes or DPPs attached to this lecture.</div>`;
    docCount.textContent = "0";
    return;
  }
  docCount.textContent = `${docs.length} file${docs.length === 1 ? "" : "s"}`;
  docsEl.innerHTML = docs
    .map((d) => {
      const kind = docIcon(d.name);
      const viewer = `/viewer.html?url=${encodeURIComponent(d.url)}&name=${encodeURIComponent(d.name)}`;
      const meta = d.note || d.topic || "Document";
      return `
      <div class="attach-row">
        <span class="pdf${kind === "VID" ? " video" : ""}">${kind}</span>
        <span class="attach-text">
          <span class="attach-name" title="${esc(d.name)}">${esc(d.name)}</span>
          <span class="attach-meta" title="${esc(meta)}">${esc(meta)}</span>
        </span>
        <span class="attach-actions">
          <a class="btn btn-ghost" href="${viewer}" target="_blank" rel="noopener" title="Open in the reader" aria-label="Open ${esc(d.name)}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 4h6v6"/><path d="M20 4 10 14"/><path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/></svg>
          </a>
          <a class="btn btn-ghost" href="/api/media?url=${encodeURIComponent(d.url)}" download title="Download" aria-label="Download ${esc(d.name)}">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 4v11"/><path d="M7.5 11 12 15.5 16.5 11"/><path d="M4.5 19h15"/></svg>
          </a>
        </span>
      </div>`;
    })
    .join("");
}

/** Resolve a plan from the server, honouring the attempt counter. */
/**
 * Will asking again change the answer?
 *
 * The stream route answers `{ playable: false, reason }` for both a transient
 * failure and a permanent refusal, and the page used to treat them identically:
 * three silent retries (~5 s of spinner) and then the same message. A refusal
 * that names an account requirement or a missing catalogue entry is final —
 * the next request cannot succeed — so it must be shown immediately.
 */
function isNoVideo(reason, plan = null) {
  // `/api/stream` uses `kind: "none"` when the schedule has no video URL and
  // includes the lecture detail. The wording varies (document, upcoming live,
  // encoder pending), so the structured shape matters as well as the prose.
  if (plan && plan.kind === "none" && plan.lecture) return true;
  return /has not published a playable stream|has not published a recording|has not published a video|no released video|notes-only|document, not a video|upcoming or in-progress live class|live class has not started|class is live right now/i.test(
    String(reason || "")
  );
}
function isPermanent(reason, plan = null) {
  const text = String(reason || "");
  return (
    isNoVideo(text, plan) ||
    /needs a PW account|signed-in|signing service|refuses to mint|guest PW session|401|403|could not be found in the PW catalogue|no longer serves|DRM-protected|subscribed account/i.test(
      text
    )
  );
}

const streamApi = (path) => api(path, { timeoutMs: 30000 });

async function resolvePlan(n, level) {
  // A Khazana lecture has no schedule to look up: the contents call the chapter
  // list already made returns the CloudFront `master.mpd` directly, and
  // `/api/stream?url=` turns that into a signed HLS plan. Asking the schedule
  // route first would spend two refused upstream calls before reaching the same
  // place.
  const viaUrl = archiveMode ? knownVideoUrl : directVideoUrl;
  if (viaUrl) {
    let plan = await streamApi(`/api/stream?url=${encodeURIComponent(viaUrl)}`);
    if (
      plan &&
      !plan.playable &&
      !plan.retryAfter &&
      !plan.drm &&
      !isPermanent(plan.reason, plan) &&
      silent < SILENT_ATTEMPTS
    ) {
      // Signing is rate-limited now and then; one refresh is cheaper than an
      // error the reader cannot act on.
      silent += 1;
      plan = await streamApi(`/api/stream?url=${encodeURIComponent(viaUrl)}&attempt=${n || 1}&cb=${Date.now().toString(36)}`);
    }
    return plan;
  }

  // On a retry, name the folder we already know.
  //
  // The video folder is the only thing a plan is actually derived from, and the
  // page has had it since the first successful resolution. Without it, every
  // mid-lecture retry made the server re-read the schedule (two upstream calls,
  // 25-second timeouts) before it could look for a fresh signature — tens of
  // seconds of "Reconnecting…" for information already on screen.
  // A plan preloaded while the previous lecture was still playing (see
  // `warmNextLecture`): starting the next class should cost zero requests.
  // Only relay plans are cached — their URL is re-signed per segment request
  // by our own origin — and only for ten minutes.
  if (!n && !archiveMode) {
    try {
      const hit = JSON.parse(sessionStorage.getItem(`ars-next:${lectureId}`) || "null");
      if (hit && Date.now() - hit.t < 10 * 60 * 1000 && hit.plan && hit.plan.playable) return hit.plan;
    } catch {
      /* storage unavailable: resolve normally */
    }
  }

  // Instant replay: a plan resolved moments ago (a refresh, a
  // back-button return, an accidental reload) should not pay the
  // resolver again. Only plans whose address cannot rot are cached:
  // our relay (re-signed per segment) and the lane (signed for
  // hours) — ten minutes, session-scoped, playable plans only.
  if (!n && !archiveMode) {
    try {
      const hit = JSON.parse(sessionStorage.getItem(`ars-plan:${lectureId}`) || "null");
      if (hit && Date.now() - hit.t < 10 * 60 * 1000 && hit.plan && hit.plan.playable) return hit.plan;
    } catch { /* storage unavailable: resolve normally */ }
  }

  const knownFolder = currentPlan && currentPlan.url ? folderOf(currentPlan.url) : "";
  const fast = n && knownFolder ? `&folder=${encodeURIComponent(knownFolder)}` : "";
  // A recovery should resume at the quality the student was watching, not at
  // whatever a cold probe picks. `level` is a height ("720"), omitted when the
  // player has not attached a ladder yet.
  const wantLevel = n && level ? `&level=${encodeURIComponent(level)}` : "";
  // Name the lecture to the resolver, the way vidcloud's play.php
  // carries video_name + video_img: resolvers resolve named lectures
  // measurably more reliably than bare ids, and the page already
  // knows both from its own query.
  const named = `${titleParam ? `&title=${encodeURIComponent(titleParam)}` : ""}${posterParam ? `&poster=${encodeURIComponent(posterParam)}` : ""}`;
  // The resolver's full protocol also wants the lecture's subject/topic
  // ids (the hidden-field hints a first-party play page carries). The
  // watch URL only has them when the linking page knew them — forward
  // whatever arrived instead of guessing from the slug.
  const hinted = `${subjectIdParam ? `&subjectId=${encodeURIComponent(subjectIdParam)}` : ""}${topicIdParam ? `&topicId=${encodeURIComponent(topicIdParam)}` : ""}`;
  let plan = await streamApi(
    `/api/stream?batch=${encodeURIComponent(batchId)}&subject=${encodeURIComponent(
      subjectSlug
    )}&id=${encodeURIComponent(lectureId)}${named}${hinted}${fast}${wantLevel}${
      n ? `&attempt=${n}` : ""
    }${n ? `&cb=${Date.now().toString(36)}` : ""}`
  );

  // Server could not reach upstream: resolve the video URL in the browser.
  if (plan && plan.needsClientResolve) {
    const schedule = await upstreamJson(
      `/Schedule?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(
        subjectSlug
      )}&ContentId=${encodeURIComponent(lectureId)}`
    );
    const d = (schedule && schedule.data) || {};
    const rawUrl = (d.videoDetails && d.videoDetails.videoUrl) || d.url || "";
    if (!rawUrl) {
      return { playable: false, reason: "This class has no released video yet, or the streaming pipeline for it is not ready yet." };
    }
    plan = await streamApi(`/api/stream?url=${encodeURIComponent(rawUrl)}`);
  }
  return plan;
}

/**
 * How many times this page has healed itself without saying so.
 *
 * The first few seconds of a lecture load are the worst place to show an error:
 * a rate-limited signer or an expired signature fixes itself in one or two
 * seconds, and the student is still watching a spinner. Up to this many silent
 * attempts are made before anything is drawn, and the visible Retry buttons
 * remain the last resort rather than the first.
 */
let silent = 0;
const SILENT_ATTEMPTS = 3;
/** Bumped whenever a manual retry supersedes a scheduled outage retry. */
let outageGen = 0;

/** Short, widening pause between silent attempts. */
const pause = (n) => new Promise((r) => setTimeout(r, Math.min(4000, 700 * n)));

async function startStream() {
  showLoading("Preparing your lecture…", "Fetching stream details from Physics Wallah.");

  // One retry helper for every "try again" in this file. It bumps the attempt
  // (so the resolver bypasses its cache) and re-enters the bootstrap, which is
  // what these buttons always claimed to do and, on the first one, never did.
  const retry = (btnId) =>
    $(btnId)?.addEventListener("click", () => {
      attempt += 1;
      hideOverlay();
      startStream();
    });

  let plan = null;
  try {
    plan = await resolvePlan(attempt);
  } catch (err) {
    // An auth/DRM refusal will not change on a retry. Transient network errors
    // still get the bounded silent recovery; every final answer keeps the
    // chapter's notes one tap away.
    const accessError = err.status === 401 || err.status === 403 || isPermanent(err.message);
    if (!accessError && silent < SILENT_ATTEMPTS) {
      silent += 1;
      attempt += 1;
      showLoading("Connecting…", "Getting a fresh link for this lecture.");
      await pause(silent);
      return startStream();
    }
    showMessage(
      "Stream unavailable",
      err.message || "The stream service did not respond.",
      true,
      `${notesLink(true)}
       <button class="btn btn-ghost" id="retryStreamBtn">Try again</button>`
    );
    retry("retryStreamBtn");
    return;
  }

  // A refusal that names an access limit will answer exactly the same way next
  // time, so retrying it only delays the explanation by five seconds and then
  // fails anyway. Only *transient* answers are worth a silent retry.
  // A total signing outage wears the same refusal prose as a per-lecture
  // refusal, but it is not permanent: relays come back. The server marks it
  // `signerDown`, and while it lasts the page retries on its own instead of
  // parking the student on a message that expired minutes ago.
  const permanent = isPermanent(plan && plan.reason, plan) && !(plan && plan.signerDown);

  // A signing outage gets the explanation *now* — the notes link included —
  // and keeps retrying behind it. Parking the student on a spinner for the
  // whole outage hides the one thing that still works (the PDFs), and a
  // message with no retry strands them when the relays come back a minute
  // later. Eight background attempts at the server's delay is ~2 minutes;
  // after that the final message below takes over.
  // `preparing` is the backup lane still resolving this lecture for
  // the first time (an upstream job that can take minutes): it earns
  // a longer patience than a plain outage — 15 rounds at the server's
  // 8 s delay is ~2 minutes of live polling, after which the message
  // below takes over with its own retry.
  if (
    plan &&
    !plan.playable &&
    (plan.signerDown || plan.livePending || plan.preparing) &&
    silent < (plan.preparing ? 60 : 8)
  ) {
    silent += 1;
    attempt += 1;
    const gen = ++outageGen;
    showMessage(
      plan.livePending
        ? "Live class has not started yet"
        : plan.preparing
          ? "Preparing your lecture…"
          : "Signing service is down",
      `${plan.reason || "Physics Wallah's signing relays are not answering right now."}${plan.preparing && Number.isFinite(plan.progress) ? ` Preparation is ${Math.round(plan.progress)}% complete.` : ""} Retrying automatically in the background — the lecture starts on its own when it is ready.`,
      false,
      `<a class="btn btn-primary" href="/chapter.html?batch=${encodeURIComponent(
        qs("batch") || ""
      )}&subject=${encodeURIComponent(qs("subject") || "")}&chapter=${encodeURIComponent(
        qs("chapter") || ""
      )}&name=${encodeURIComponent(qs("chapterName") || "")}#notes">Open the notes &amp; DPPs for this chapter</a>
       <button class="btn btn-ghost" id="retryNowBtn">Retry now</button>`
    );
    $("retryNowBtn")?.addEventListener("click", () => {
      outageGen += 1;
      hideOverlay();
      startStream();
    });
    setTimeout(() => {
      if (gen !== outageGen) return;
      if (pageWindow && typeof window !== "undefined" && window !== pageWindow) return;
      startStream();
    }, (plan.retryAfter || 15) * 1000);
    return;
  }

  // Upstream signing is intermittently rate-limited; a short retry is cheaper
  // than showing the student an error they cannot act on.
  if (!permanent && plan && !plan.playable && !plan.drm && !plan.external && plan.retryAfter && silent < SILENT_ATTEMPTS) {
    silent += 1;
    attempt += 1;
    showLoading("Reconnecting…", "The stream service is catching up. Trying again.");
    await new Promise((r) => setTimeout(r, plan.retryAfter * 1000));
    return startStream();
  }

  if (!plan || !plan.playable || !plan.url) {
    if (plan && plan.drm) {
      // DRM is not a retryable failure and not a third-party host: the recording
      // is on PW's own CDN, encrypted, with a per-device licence. Offering
      // "Retry" or "Playback check" here would promise something that cannot
      // happen, so lead with the one thing that does work — the notes and DPPs.
      showMessage(
        "DRM-protected lecture",
        plan.reason ||
          "This lecture is DRM-protected, so it cannot be relayed through this site. It opens in the PW app with a subscription.",
        false,
        `<a class="btn btn-primary" href="/chapter.html?batch=${encodeURIComponent(
          qs("batch") || ""
        )}&subject=${encodeURIComponent(qs("subject") || "")}&chapter=${encodeURIComponent(
          qs("chapter") || ""
        )}&name=${encodeURIComponent(qs("chapterName") || "")}#notes">Open the notes &amp; DPPs for this chapter</a>
         ${
           plan.sourceUrl
             ? `<a class="btn btn-ghost" href="${plan.sourceUrl}" target="_blank" rel="noopener">Source stream address</a>`
             : ""
         }`
      );
      return;
    }
    if (plan && plan.external) {
      // The upstream declined to sign this video. Say so and offer Retry; the
      // site does not hand the reader off to a third-party host.
      showMessage(
        "This video is not available right now",
        plan.reason || "The source did not sign this lecture. Retry in a moment.",
        true,
        `<button class="btn btn-primary" id="retryExtBtn">Retry</button>
         <a class="btn btn-ghost" href="${checkUrl()}" target="_blank" rel="noopener">Playback check</a>
         ${notesLink(false)}`
      );
      retry("retryExtBtn");
      return;
    }
    if (!permanent && silent < SILENT_ATTEMPTS) {
      silent += 1;
      attempt += 1;
      showLoading("Connecting…", "Getting a fresh link for this lecture.");
      await pause(silent);
      return startStream();
    }
    const reason =
      (plan && plan.reason) || "PW has not published a playable stream for this lecture yet.";

    // Do not dead-end on a retry loop. When the reason is an access limit rather
    // than a transient failure, retrying is guaranteed to fail again, and the
    // thing the student actually came for — the class notes and the DPP — is one
    // tap away on the chapter page. Lead with that; keep Retry as the secondary
    // action for the transient cases.
    const noVideo = isNoVideo(reason, plan);
    const isAccessLimit = isPermanent(reason, plan) && !noVideo;
    const actions = isAccessLimit || noVideo
      ? `${notesLink(true)}
         <button class="btn btn-ghost" id="retryBtn">Try again anyway</button>`
      : `<a class="btn btn-primary" href="${checkUrl()}" target="_blank" rel="noopener">Run playback check</a>
         <button class="btn btn-ghost" id="retryBtn">Retry</button>
         ${notesLink(false)}`;

    showMessage(
      plan && plan.signerDown
        ? "Signing service is still down"
        : noVideo
          ? "This class has no video yet"
          : isAccessLimit
            ? "This lecture's stream was refused just now"
            : "This class has no video yet",
      reason,
      false,
      actions
    );
    retry("retryBtn");
    return;
  }

  currentPlan = plan;
  try {
    if (plan && plan.playable && String(plan.url || "").startsWith("/api/sign?")) {
      sessionStorage.setItem(`ars-plan:${lectureId}`, JSON.stringify({ t: Date.now(), plan }));
    }
  } catch { /* storage unavailable: the next visit resolves fresh */ }
  silent = 0;
  attachPlayer(plan);
}

/* -------------------------------- player --------------------------------- */

function createPlayer() {
  if (pro) return pro;
  pro = new ProPlayer({
    video,
    root,
    resolve: resolvePlan,
    prefs: { get: getPrefs, set: setPref },
    onState: renderState,
    onError: (title, text) => {
      // Not a dead end: the player is already re-resolving in the
      // background and the video resumes on its own when the stream
      // answers. Say that, and keep the manual button for the impatient.
      showMessage(
        title,
        `${text} Retrying automatically — the lecture will resume on its own.`,
        true,
        `<button class="btn btn-primary" id="retryStreamBtn2">Retry now</button>
         <a class="btn btn-ghost" href="${checkUrl()}" target="_blank" rel="noopener">Playback check</a>`
      );
      $("retryStreamBtn2")?.addEventListener("click", () => {
        hideOverlay();
        pro.retry({ reason: "manual" });
      });
    },
    onEnded: () => {
      // Auto-advance: a two-hour lecture that ends should offer the next
      // class, not a frozen last frame — as a countdown the student can
      // stop, not a jump cut. Ten seconds, with the next title on screen.
      if (queue.index >= 0 && queue.index < queue.ids.length - 1) {
        showUpNext((queue.titles && queue.titles[queue.index + 1]) || "Next lecture");
      } else {
        toast("Lecture finished");
      }
    },
  });
  window.__player = pro;
  return pro;
}

function attachPlayer(plan) {
  const player = createPlayer();
  player.attempt = attempt;

  if (plan.engine === "embed" || plan.kind === "youtube" || plan.kind === "vimeo") {
    if (embed) {
      embed.style.display = "";
      embed.src = plan.embed || "";
      video.style.display = "none";
    }
    hideOverlay();
    return;
  }

  if (embed && embed.style.display !== "none") {
    embed.src = "about:blank";
    embed.style.display = "none";
    video.style.display = "";
  }

  showLoading("Stream ready", "Starting playback…");

  // Show the picker from the plan immediately: the control should not sit empty
  // (or hidden) while the manifest is still being parsed.
  paintQuality((plan.renditions || []).map((h) => ({ height: Number(h) })), "auto");

  const saved = Number(localStorage.getItem(positionKey) || 0);

  player
    .load(plan, { autoplay: true })
    .then(() => {
      const resumeAt = () => {
        if (saved > 12) {
          player.seek(saved);
          chip(`From ${fmtTime(saved)} · start over`, () => {
            player.seek(0);
            localStorage.removeItem(positionKey);
            hideChip();
            player.play();
          });
        }
        video.removeEventListener("loadedmetadata", resumeAt);
      };
      if (video.readyState >= 1) resumeAt();
      else video.addEventListener("loadedmetadata", resumeAt);
      hideOverlay();
    })
    .catch((err) => {
      // A failed attach is retried by the player's own recovery loop;
      // the message only explains the wait, it is not the end of it.
      showMessage(
        "Playback hit a snag",
        `${err.message || "This browser could not start the player."} Retrying automatically — the lecture will resume on its own.`,
        true,
        `<button class="btn btn-primary" id="retryStreamBtn3">Retry now</button>`
      );
      $("retryStreamBtn3")?.addEventListener("click", () => {
        hideOverlay();
        player.retry({ reason: "manual" });
      });
    });
}

/* -------------------------------- rendering ------------------------------- */

function renderState(s) {
  if (s.playing && !s.error && overlayKind === "error") hideOverlay();
  const overlayOn = overlay && overlay.style.display !== "none";
  // transport buttons
  if (playBtn) {
    const playing = !s.paused && !s.ended;
    playBtn.querySelector(".i-play").style.display = playing ? "none" : "";
    playBtn.querySelector(".i-pause").style.display = playing ? "" : "none";
    playBtn.title = playing ? "Pause (k)" : "Play (k)";
  }

  // buffering veil: never under the loading/error overlay, which already says
  // more than "Buffering…" at that point.
  if (veil) {
    const show = Boolean(s.buffering) && !s.error && !overlayOn;
    veil.classList.toggle("on", show);
    if (show && s.note) veilText.textContent = s.note;
  }

  // stopped / paused pane — the "stopped and it will not play again" fix
  if (stoppedPane) {
    // Never cover a video that is actually playing: `stopped`/`error` describe
    // the last failure, and a stale one must not sit on top of a live stream.
    const running = !video.paused && !video.ended;
    const dim = Boolean(s.stopped || s.error);
    const showStopped = Boolean((dim || s.paused) && !running && !overlayOn);
    stoppedPane.hidden = !showStopped;
    // A plain pause shows only the glyph; a stop or an error dims and explains.
    stoppedPane.classList.toggle("paused", !dim);
    if (showStopped) {
      stoppedTitle.textContent = s.error ? s.errorTitle || "Playback error" : "Paused";
      stoppedPane.querySelector(".tiny").textContent = s.error
        ? s.error
        : `Paused at ${fmtTime(video.currentTime || 0)} — press play to continue`;
    }
  }

  // progress + time
  paintProgress();
  paintTime(s);
  paintBufferChip(s);
  warmNextLecture(s);

  // volume
  paintVolume(s);

  // quality list
  if (s.qualityLevels) paintQuality(s.qualityLevels, s.quality);

  // status chip: buffering / reconnecting / reconnected
  if (healthChip) {
    const text = s.error ? "" : s.note || (s.buffering ? "Buffering…" : "");
    if (text) {
      healthChip.textContent = text;
      healthChip.style.display = "";
    } else if (!chipHeld) {
      healthChip.style.display = "none";
    }
  }

  // the right column's transport
  paintNow(s);

  // stats
  paintStats(s);
}

function paintTime(s) {
  const cur = Number.isFinite(s.currentTime) ? s.currentTime : video.currentTime || 0;
  const dur = Number.isFinite(s.duration) && s.duration > 0 ? s.duration : video.duration || 0;
  if (positionLabel) {
    positionLabel.textContent = durations.elapsed
      ? `${fmtTime(cur)} / ${fmtTime(dur)}`
      : `-${fmtTime(Math.max(0, dur - cur))} / ${fmtTime(dur)}`;
  }
}

function paintVolume(s) {
  if (!muteBtn) return;
  const muted = s ? Boolean(s.muted) : video.muted;
  const wave = $("volWave");
  const cross = $("volMute");
  if (wave) wave.style.display = muted ? "none" : "";
  if (cross) cross.style.display = muted ? "" : "none";
  muteBtn.title = muted ? "Unmute (m)" : "Mute (m)";
  if (volumeSlider && document.activeElement !== volumeSlider) {
    volumeSlider.value = String(muted ? 0 : video.volume);
  }
  const readout = $("volumeReadout");
  if (readout) readout.textContent = muted ? "0" : String(Math.round(video.volume * 100));
}

function paintQuality(levels, current) {
  if (!qualitySelect) return;
  const heights = [...new Set((levels || []).map((l) => l.height).filter(Boolean))].sort(
    (a, b) => b - a
  );
  if (!heights.length) {
    qualitySelect.innerHTML = `<option value="-1">Auto</option>`;
    qualitySelect.dataset.empty = "1";
    return;
  }
  qualitySelect.dataset.empty = "";
  const selected = current === "auto" || current === undefined ? -1 : Number(current);
  qualitySelect.innerHTML =
    `<option value="-1">Auto</option>` +
    heights.map((h) => `<option value="${h}"${selected === h ? " selected" : ""}>${h}p</option>`).join("");
}

/** Buffered band + watched fill, from the range that contains the playhead. */
function paintProgress() {
  const dur = Number(video.duration);
  if (!Number.isFinite(dur) || dur <= 0) {
    if (playedBar) playedBar.style.width = "0%";
    if (bufferedBar) bufferedBar.style.width = "0%";
    return;
  }
  const pct = (t) => Math.min(100, Math.max(0, (t / dur) * 100));
  if (playedBar) playedBar.style.width = `${pct(video.currentTime)}%`;
  paintResumeMark();
  if (scrubberKnob) scrubberKnob.style.left = `${pct(video.currentTime)}%`;

  if (bufferedBar && video.buffered && video.buffered.length) {
    let end = 0;
    for (let i = 0; i < video.buffered.length; i += 1) {
      if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) >= video.currentTime) {
        end = video.buffered.end(i);
        break;
      }
      end = Math.max(end, video.buffered.end(i));
    }
    bufferedBar.style.width = `${pct(end)}%`;
    if (veilBuffer) veilBuffer.style.width = `${pct(end)}%`;
  }
  if (scrubber) {
    const dur = Number(video.duration) || 0;
    const now = Number(video.currentTime) || 0;
    scrubber.setAttribute("aria-valuenow", String(Math.round(pct(now))));
    // A percentage is meaningless read aloud ("Seventy-three"). The role is a
    // slider, so it carries the position as time, and the maximum is the part
    // of the lecture that is actually seekable.
    scrubber.setAttribute("aria-valuetext", `${fmtTime(now)} of ${fmtTime(dur)}`);
    if (dur > 0) scrubber.setAttribute("aria-valuemax", String(Math.round(dur)));
    scrubber.setAttribute("aria-valuenow", String(Math.round(dur > 0 ? now : 0)));
  }
}

function paintStats(s) {
  if (!statsVisible) return;
  const set = (id, value) => {
    const el = $(id);
    if (el) el.textContent = value;
  };
  set("statEngine", s.engine || pro?.engine || "—");
  set("statQuality", s.quality === "auto" ? "Auto" : s.quality ? `${s.quality}p` : "—");
  const ahead = bufferAhead();
  set("statBuffer", `${ahead.toFixed(1)}s`);
  set(
    "statBitrate",
    pro && pro.hls && pro.hls.currentLevel >= 0
      ? `${Math.round(((pro.hls.levels[pro.hls.currentLevel] || {}).bitrate || 0) / 1000)} kbps`
      : "—"
  );
  set("statStalls", String(pro ? pro.recovery : 0));
  set("statRetries", String(pro ? pro.attempt : 0));
  set(
    "statBandwidth",
    pro && pro.hls && pro.hls.bandwidthEstimate
      ? `${(pro.hls.bandwidthEstimate / 1000000).toFixed(1)} Mbps`
      : "—"
  );
  const q = video && video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
  set("statDropped", q ? `${q.droppedVideoFrames} / ${q.totalVideoFrames}` : "—");
}

function bufferAhead() {
  if (!video || !video.buffered || !video.buffered.length) return 0;
  for (let i = 0; i < video.buffered.length; i += 1) {
    if (video.buffered.start(i) <= video.currentTime && video.buffered.end(i) >= video.currentTime) {
      return Math.max(0, video.buffered.end(i) - video.currentTime);
    }
  }
  return 0;
}

/* ------------------------------ status chip ------------------------------- */

let chipHeld = false;
function chip(text, onClick) {
  if (!healthChip) return;
  healthChip.textContent = text;
  healthChip.style.display = "";
  healthChip.classList.add("chip-action");
  chipHeld = true;
  if (onClick) healthChip.onclick = onClick;
}
function hideChip() {
  if (!healthChip) return;
  healthChip.style.display = "none";
  healthChip.classList.remove("chip-action");
  healthChip.onclick = null;
  chipHeld = false;
}

/* -------------------------------- scrubbing ------------------------------- */

/** The rail, not the padded scrubber box: a click at the very edge must mean
 *  0 s or the end, not 2% off. */
function ratioFromPointer(clientX) {
  const rect = (scrubberTrack || scrubber).getBoundingClientRect();
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
}

function seekFromPointer(clientX) {
  const ratio = ratioFromPointer(clientX);
  const dur = Number(video.duration);
  if (!Number.isFinite(dur) || dur <= 0) return;
  video.currentTime = ratio * dur;
  if (scrubberTip) {
    scrubberTip.textContent = fmtTime(ratio * dur);
    scrubberTip.style.left = `${ratio * 100}%`;
    scrubberTip.classList.add("on");
  }
}

let scrubbing = false;
if (scrubber) {
  scrubber.addEventListener("pointerdown", (e) => {
    scrubbing = true;
    scrubber.setPointerCapture?.(e.pointerId);
    seekFromPointer(e.clientX);
  });
  scrubber.addEventListener("pointermove", (e) => {
    if (!scrubbing) {
      // Hover preview, measured off the same rail the seek uses so the number
      // under the cursor is the number a click would land on.
      const dur = Number(video.duration) || 0;
      if (scrubberTip && dur > 0) {
        const ratio = ratioFromPointer(e.clientX);
        scrubberTip.textContent = fmtTime(ratio * dur);
        scrubberTip.style.left = `${ratio * 100}%`;
        scrubberTip.classList.add("on");
      }
      return;
    }
    seekFromPointer(e.clientX);
  });
  const end = () => {
    scrubbing = false;
    if (scrubberTip) scrubberTip.classList.remove("on");
  };
  scrubber.addEventListener("pointerup", end);
  scrubber.addEventListener("pointercancel", end);
  scrubber.addEventListener("pointerleave", () => {
    if (!scrubbing && scrubberTip) scrubberTip.classList.remove("on");
  });
  /**
   * Full keyboard contract for a control that announces itself as a slider.
   *
   * It advertised `role="slider"` with `aria-valuemin/max/now` and then answered
   * two keys. A screen-reader user is told "slider, 0 to 100" and expects
   * Home/End/PageUp/PageDown to work; a one-minute nudge is also the only way to
   * land on a sentence in a two-hour lecture without fighting the mouse.
   */
  scrubber.addEventListener("keydown", (e) => {
    const dur = Number(video.duration) || 0;
    const keys = {
      ArrowRight: 10,
      ArrowLeft: -10,
      // A page is a tenth of the lecture, floored at a minute: on a 20-minute
      // class 10% is two minutes, and on a two-hour one it is twelve.
      PageUp: Math.max(60, dur * 0.1),
      PageDown: -Math.max(60, dur * 0.1),
    };
    if (e.key in keys) {
      e.preventDefault();
      seekBy(keys[e.key]);
      e.stopPropagation();
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      pro?.seek(0);
      flash("Start");
      e.stopPropagation();
    }
    if (e.key === "End" && dur > 0) {
      e.preventDefault();
      pro?.seek(Math.max(0, dur - 1));
      flash("End");
      e.stopPropagation();
    }
  });
}

/**
 * Now playing: the right column's own transport.
 *
 * It reads the same player state the tray does, so the two cannot disagree,
 * and it exists because on a wide screen the notes column is where the eye
 * lands first — it should say what is on and offer play before it offers PDFs.
 */
function paintNow(s = {}) {
  const cur = Number.isFinite(s.currentTime) ? s.currentTime : video.currentTime || 0;
  const dur = Number.isFinite(s.duration) && s.duration > 0 ? s.duration : video.duration || 0;

  if (nowTitle && nowTitle.dataset.static !== "1") {
    nowTitle.textContent = (titleEl.textContent || "Lecture").trim();
  }
  if (nowProgress) {
    nowProgress.style.width = dur > 0 ? `${Math.min(100, (cur / dur) * 100)}%` : "0%";
  }
  if (nowPosition) nowPosition.textContent = fmtTime(cur);
  if (nowDuration) nowDuration.textContent = fmtTime(dur);

  if (nowPlay) {
    const playing = !video.paused && !video.ended;
    nowPlay.textContent = playing ? "Pause" : "Play";
    nowPlay.disabled = !pro;
  }

  if (nowState) {
    const state = video.ended
      ? "finished"
      : s.buffering
        ? "buffering"
        : video.paused
          ? "paused"
          : "playing";
    nowState.textContent = state;
    nowState.className = `pill now-state now-state-${state}`;
  }
}

nowPlay?.addEventListener("click", () => {
  if (!pro) return;
  hideOverlay();
  pro.toggle();
});
nowBack?.addEventListener("click", () => seekBy(-10));
nowFwd?.addEventListener("click", () => seekBy(10));

/* ------------------------------ transport UI ------------------------------ */

/**
 * Where you left off, drawn on the rail.
 *
 * A two-hour lecture has no chapters in the stream, and inventing evenly
 * spaced ticks would be a lie about the content. What the player does know
 * exactly is the position it saved last time, so that is what the rail shows:
 * one hairline marker, which disappears once you have played past it.
 */
function paintResumeMark() {
  const track = scrubberTrack;
  if (!track) return;
  const dur = Number(video.duration);
  const saved = Number(localStorage.getItem(positionKey) || 0);
  const existing = track.querySelector(".scrubber-resume");
  if (!Number.isFinite(dur) || dur <= 0 || !saved || saved < 12 || saved >= dur - 5) {
    existing?.remove();
    return;
  }
  const mark = existing || document.createElement("i");
  mark.className = "scrubber-resume";
  mark.style.left = `${(saved / dur) * 100}%`;
  mark.title = `Last watched · ${fmtTime(saved)}`;
  mark.dataset.at = String(saved);
  if (!existing) track.appendChild(mark);
  // Once the marker is behind the playhead it has done its job.
  mark.hidden = video.currentTime > saved + 2;
}

function seekBy(delta) {
  const player = pro;
  if (!player) return;
  player.seekBy(delta);
  flash(`${delta > 0 ? "+" : "−"}${Math.abs(delta)}s`, delta > 0 ? "fwd" : "back");
}

function flash(text, dir = "") {
  if (!gestureFlash) return;
  gestureFlash.textContent = text;
  gestureFlash.dataset.dir = dir;
  gestureFlash.classList.remove("on");
  void gestureFlash.offsetWidth;
  gestureFlash.classList.add("on");
}

playBtn?.addEventListener("click", () => {
  if (!pro) return;
  if (pro._state && pro._state.error) return pro.retry({ reason: "manual" });
  pro.toggle();
  hideChip();
});

bigPlayBtn?.addEventListener("click", () => {
  if (!pro) return;
  hideOverlay();
  if (pro._state && pro._state.error) return pro.retry({ reason: "manual" });
  if (!pro._hasSource()) return pro.restart();
  pro.play();
});

skipBackBtn?.addEventListener("click", () => seekBy(-10));
skipFwdBtn?.addEventListener("click", () => seekBy(10));
prevBtn?.addEventListener("click", () => goToLecture(-1));
nextBtn?.addEventListener("click", () => goToLecture(1));

// Click the picture to play/pause, double-click to fullscreen. Deliberately not
// on the scrubbing rail or the bar, where a click means something else.
let clickTimer = null;
/**
 * The picture is a transport too.
 *
 * Left third = back 10 s, right third = forward 10 s, middle = play/pause, and
 * a double tap anywhere is fullscreen. The zone is decided from the pointer's
 * position inside the stage, and the feedback is drawn *at the tap*, so the
 * tap reads as one gesture instead of a button press somewhere else.
 */
function stageZone(clientX) {
  const rect = stage?.getBoundingClientRect();
  if (!rect || !rect.width) return "mid";
  const x = (clientX - rect.left) / rect.width;
  if (x < 0.3) return "back";
  if (x > 0.7) return "fwd";
  return "mid";
}

/** A short ring at the tap point, on the film, not over the controls. */
function ripple(clientX, clientY, dir) {
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  const ring = document.createElement("span");
  ring.className = `tap-ripple tap-ripple-${dir}`;
  ring.style.left = `${Math.round(clientX - rect.left)}px`;
  ring.style.top = `${Math.round(clientY - rect.top)}px`;
  // Two quick taps should show two rings, so these clean themselves up.
  ring.addEventListener("animationend", () => ring.remove());
  setTimeout(() => ring.remove(), 900);
  stage.appendChild(ring);
}

surface?.addEventListener("click", (e) => {
  // A hold-for-2x ends in a click; it was not a tap.
  if (holdFired) {
    holdFired = false;
    return;
  }
  // So does a brightness/volume swipe.
  if (gestureFired) {
    gestureFired = false;
    return;
  }
  // In the mini dock, a tap means "take me back to the big player".
  if (root?.classList.contains("is-mini")) {
    root.classList.remove("is-mini");
    root.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = null;
    toggleFullscreen();
    return;
  }
  const zone = stageZone(e.clientX);
  const dir = zone === "mid" ? "mid" : zone;
  clickTimer = setTimeout(() => {
    clickTimer = null;
    if (!pro) return;
    hideOverlay();
    if (zone === "back") return seekBy(-10), ripple(e.clientX, e.clientY, "back");
    if (zone === "fwd") return seekBy(10), ripple(e.clientX, e.clientY, "fwd");
    pro.toggle();
    ripple(e.clientX, e.clientY, "mid");
  }, 220);
});

positionLabel?.addEventListener("click", () => {
  durations.elapsed = !durations.elapsed;
  paintTime({ currentTime: video.currentTime, duration: video.duration });
});

muteBtn?.addEventListener("click", () => pro?.toggleMute());
volumeSlider?.addEventListener("input", () => pro?.setVolume(volumeSlider.value));

/* Speed lives in the settings menu (and on the `c` key): the bar used to
   carry a three-button stepper as well, which was pure clutter. */

function markSpeed(rate) {
  for (const group of [menuSpeed]) {
    group?.querySelectorAll("button[data-speed]").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.speed) === Number(rate));
    });
  }
}

qualitySelect?.addEventListener("change", () => {
  const value = qualitySelect.value;
  pro?.setQuality(value === "-1" ? "auto" : Number(value));
  toast(value === "-1" ? "Quality: Auto" : `Quality locked to ${value}p`);
});


/**
 * Playback settings popover.
 *
 * Speed and quality used to sit permanently in the bar, which made the bar a
 * wall of controls. They live here now; the bar keeps the transport that gets
 * used mid-lecture (play, skip, volume, fullscreen).
 */
function setMenu(open) {
  if (!playerMenu) return;
  playerMenu.hidden = !open;
  settingsBtn?.setAttribute("aria-expanded", open ? "true" : "false");
  settingsBtn?.classList.toggle("active", open);
  if (open) {
    // Reflect the live values every time it opens; the state may have changed
    // through a keyboard shortcut while it was closed.
    if (video) {
      menuSpeed?.querySelectorAll("button[data-speed]").forEach((b) => {
        b.classList.toggle("active", Number(b.dataset.speed) === Number(video.playbackRate));
      });
    }
  }
}

settingsBtn?.addEventListener("click", (e) => {
  e.stopPropagation();
  setMenu(playerMenu ? playerMenu.hidden : false);
});

playerMenu?.addEventListener("click", (e) => e.stopPropagation());
document.addEventListener("click", () => setMenu(false));

menuSpeed?.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-speed]");
  if (!btn) return;
  const rate = Number(btn.dataset.speed);
  // Before the engine exists (stream still resolving) the element itself
  // holds the rate, so a speed picked early is honoured when it attaches.
  if (pro) pro.setRate(rate);
  else if (video) video.playbackRate = rate;
  markSpeed(rate);
});

/** ±N seconds, from the popover's skip row. */
$("menuStats")?.addEventListener("click", () => {
  setMenu(false);
  toggleStats();
});

/**
 * "Save for offline" from the player.
 *
 * The downloads page is the place to *browse* a batch, but the moment someone
 * decides to keep a lecture is while watching it — sending them to another page
 * to re-find the same class would be the whole feature failing at its easiest
 * step. The plan is already resolved here, so the folder, quality and title all
 * come from what is on screen.
 */
$("menuSave")?.addEventListener("click", async () => {
  setMenu(false);
  if (!currentPlan || !currentPlan.playable) {
    toast("This lecture has no stream to save yet", "bad");
    return;
  }
  const folder = folderOf(currentPlan.url);
  if (!folder) {
    toast("This lecture cannot be saved for offline playback", "bad");
    return;
  }
  const label = $("menuSave");
  const title = (currentPlan.title || titleParam || nowTitle?.textContent || "Lecture").trim();
  label.textContent = "Preparing…";
  try {
    const info = await api(
      `/api/download?mode=list&folder=${encodeURIComponent(folder)}&quality=${encodeURIComponent(
        (currentPlan.renditions && currentPlan.renditions[0]) || currentPlan.quality || "720"
      )}`
    );
    if (!info.playable) {
      toast(info.error || "This lecture cannot be downloaded right now", "bad");
      label.textContent = "Save for offline";
      return;
    }
    const { downloadLecture } = await import("./downloader.js");
    toast(`Saving “${title}” — ${info.segments} parts. Keep this page open.`);
    label.textContent = "Saving…";
    const result = await downloadLecture({
      id: lectureId,
      folder,
      quality: info.quality,
      title,
      format: info.encrypted ? "plain" : "playlist",
      onProgress: (p) => {
        const pct = p.total ? Math.round((p.segments / p.total) * 100) : 0;
        label.textContent = `Saving ${pct}%`;
      },
    });
    label.textContent = result.ok ? "Saved for offline" : "Save for offline";
    toast(
      result.ok
        ? `“${title}” is saved — open it any time from Downloads`
        : "Saved part of this lecture — finish it on the Downloads page",
      result.ok ? "" : "bad"
    );
    // Offer the offline copy right where it was made. Sending someone to another
    // page to watch something they just saved reads as "it left the site"; this
    // shows it playing from the device instead.
    if (result.ok) {
      showSavedAction(title);
      setTimeout(() => (label.textContent = "Save for offline"), 4000);
    }
  } catch (err) {
    label.textContent = "Save for offline";
    toast(err.message || "The download failed", "bad");
  }
});


/**
 * Download this video — in its own tab, on the download page.
 *
 * The old flow downloaded inside the watch page, so leaving the page (or
 * one bad slice) killed the lecture and the student. Now the tap opens
 * /download.html in a new tab, where resolving, quality fallback,
 * progress, retries and saving all live on a page whose only job is to
 * finish. The player keeps playing here, undisturbed.
 */
$("menuDownload")?.addEventListener("click", () => {
  setMenu(false);
  if (!currentPlan || !currentPlan.playable) {
    toast("This lecture has no stream to download yet", "bad");
    return;
  }
  const title = (currentPlan.title || titleParam || nowTitle?.textContent || "Lecture").trim();
  const url =
    `/download.html?batch=${encodeURIComponent(batchId)}&subject=${encodeURIComponent(subjectSlug)}` +
    `&id=${encodeURIComponent(lectureId)}&title=${encodeURIComponent(title)}`;
  window.open(url, "_blank", "noopener");
  toast("Download opened in a new tab — it starts on its own");
});

/** A one-line offer to watch the copy that was just saved, next to the video. */
function showSavedAction(title) {
  const host = document.getElementById("offlineOffer");
  if (!host) return;
  host.hidden = false;
  host.innerHTML =
    `<span class="tiny">Saved on this device.</span>` +
    `<button class="btn btn-primary btn-sm" id="offlinePlay">Play offline copy</button>` +
    `<a class="btn btn-ghost btn-sm" href="/downloads.html">Downloads</a>`;
  document.getElementById("offlinePlay")?.addEventListener("click", async () => {
    const { playSaved } = await import("./offline-player.js");
    const ok = await playSaved(lectureId, { trigger: document.getElementById("offlinePlay") });
    if (!ok) toast("That lecture could not be opened from this device", "bad");
  });
}

/** Toggle the stream inspector. Reachable from the popover and the `i` key. */
function toggleStats(force) {
  statsVisible = typeof force === "boolean" ? force : !statsVisible;
  if (statsPane) statsPane.hidden = !statsVisible;
  statsBtn?.classList.toggle("active", statsVisible);
  settingsBtn?.classList.toggle("stats-on", statsVisible);
  setStatsTimer();
}

statsBtn?.addEventListener("click", () => toggleStats());

/**
 * Refresh the stats panel while it is open.
 *
 * Deliberately a *conditional* timer: an unconditional 1 s interval keeps the
 * page (and any headless run of this module) doing work forever, and a stats
 * readout is the only thing that needs a clock.
 */
let statsTimer = null;
function setStatsTimer() {
  clearInterval(statsTimer);
  statsTimer = null;
  if (statsVisible) {
    paintStats(pro ? pro._state || {} : {});
    statsTimer = setInterval(() => paintStats(pro ? pro._state || {} : {}), 1000);
  }
}

$("shortcutsBtn")?.addEventListener("click", () => {
  const sheet = $("shortcutSheet");
  if (sheet) sheet.hidden = false;
});
$("sheetClose")?.addEventListener("click", () => {
  const sheet = $("shortcutSheet");
  if (sheet) sheet.hidden = true;
});
$("shortcutSheet")?.addEventListener("click", (e) => {
  if (e.target.id === "shortcutSheet") e.target.hidden = true;
});

// Only offer picture-in-picture where the browser implements it.
if (pipBtn && document.pictureInPictureEnabled && video.requestPictureInPicture) {
  pipBtn.style.display = "";
  pipBtn.addEventListener("click", async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch {
      toast("Picture in picture is unavailable for this video");
    }
  });
}

async function toggleFullscreen() {
  // The whole player (stage + scrubber + every button), not the stage
  // alone: fullscreen used to take just the picture, and the transport
  // stayed behind on the page — "fit it to the screen and the buttons
  // are gone" was literally true.
  const target = root || stage || video;
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (target.requestFullscreen) await target.requestFullscreen();
    else throw new Error("no api");
  } catch {
    if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    else toast("Fullscreen is not available here");
  }
}
fullscreenBtn?.addEventListener("click", toggleFullscreen);

/**
 * Fullscreen: get out of the way.
 *
 * A lecture is watched, not stared at. When the player is fullscreen and the
 * pointer has been still for 2.6 s, the transport fades out; any movement,
 * tap, key or pause brings it back. Nothing is removed from the DOM, so
 * keyboard users keep every control, and the state is driven by one class.
 */
let idleTimer = null;

function wakeControls() {
  if (!root) return;
  root.classList.remove("controls-idle");
  root.classList.add("controls-awake");
  clearTimeout(idleTimer);
  if (!document.fullscreenElement) return;
  idleTimer = setTimeout(() => {
    // Never hide the bar while paused, buffering, or mid-settings: the user
    // is looking at it for a reason.
    const busy =
      video.paused ||
      !video.readyState ||
      (playerMenu && !playerMenu.hidden) ||
      document.activeElement?.closest?.(".player-bar, .player-menu");
    if (busy) return;
    root.classList.add("controls-idle");
  }, 2600);
}

for (const evt of ["pointermove", "pointerdown", "focusin", "keydown"]) {
  root?.addEventListener(evt, wakeControls, { passive: true });
}
document.addEventListener("fullscreenchange", () => {
  wakeControls();
  if (!document.fullscreenElement) {
    clearTimeout(idleTimer);
    root?.classList.remove("controls-idle");
  }
});
video?.addEventListener("pause", wakeControls);

/* ------------------------------- keyboard -------------------------------- */

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4, 5, 6];

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = (e.target && e.target.tagName) || "";
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable)) return;
  if (video.style.display === "none") return; // an embed owns the screen
  if (!pro) return;

  const key = e.key;
  const lower = typeof key === "string" ? key.toLowerCase() : "";

  // digits jump to a fraction of the lecture, as on every pro player
  if (/^[0-9]$/.test(key)) {
    const dur = Number(video.duration);
    if (Number.isFinite(dur) && dur > 0) {
      const ratio = Number(key) / 10;
      pro.seek(ratio * dur);
      flash(`${key}0%`);
      e.preventDefault();
    }
    return;
  }

  const actions = {
    " ": () => pro.toggle(),
    k: () => pro.toggle(),
    s: () => {
      pro.stop();
      hideChip();
      hideOverlay();
      flash("Stopped");
    },
    ArrowRight: () => seekBy(10),
    ArrowLeft: () => seekBy(-10),
    l: () => seekBy(10),
    j: () => seekBy(-10),
    ArrowUp: () => {
      pro.setVolume(Math.min(1, video.volume + 0.1));
      flash(`Volume ${Math.round(video.volume * 100)}%`);
    },
    ArrowDown: () => {
      pro.setVolume(Math.max(0, video.volume - 0.1));
      flash(`Volume ${Math.round(video.volume * 100)}%`);
    },
    m: () => {
      pro.toggleMute();
      flash(video.muted ? "Muted" : "Unmuted");
    },
    f: () => toggleFullscreen(),
    o: () => pipBtn && pipBtn.click(),
    c: () => {
      const i = SPEEDS.indexOf(Number(video.playbackRate));
      const next = SPEEDS[(i + 1) % SPEEDS.length] || 1;
      pro.setRate(next);
      markSpeed(next);
      flash(`${next}×`);
    },
    i: () => toggleStats(),
    ",": () => {
      video.pause();
      pro.seek(Math.max(0, (Number(video.currentTime) || 0) - 1 / 30));
      flash("−1 frame");
    },
    ".": () => {
      video.pause();
      pro.seek((Number(video.currentTime) || 0) + 1 / 30);
      flash("+1 frame");
    },
    r: () => {
      pro.seek(0);
      pro.play();
      flash("Restart");
    },
    n: () => goToLecture(1),
    p: () => goToLecture(-1),
  };

  const action = actions[key] || actions[lower];
  if (!action) return;
  // Space is the page's scroll key when nothing is focused; here it is play.
  e.preventDefault();
  action();
});

/* ---------------------------------- xp ----------------------------------- */

/*
 * Two awards from watching, both keyed on the lecture so neither can be farmed
 * by reloading:
 *
 *   · 20 minutes actually watched — the point where a student is studying
 *     rather than opening a tab to see whether it loads;
 *   · the lecture finished, which only counts within a minute of the real end
 *     (a scrub to the last second is not a class attended).
 *
 * XP comes from the player's own clock, so it is a record of what was watched,
 * not a claim the page makes about itself.
 */
let deepest = 0;
let paid20 = false;

function noteWatchTime() {
  const t = Number(video.currentTime) || 0;
  if (t > deepest) deepest = t;
  if (!paid20 && deepest >= 20 * 60) {
    paid20 = true;
    award("watch20", `watch20:${lectureId}`, { meta: { lecture: lectureId } });
  }
}

video.addEventListener("ended", () => {
  const dur = Number(video.duration) || 0;
  if (dur && Number(video.currentTime) >= dur - 60) {
    award("lecture", `lecture:${lectureId}`, { meta: { lecture: lectureId, batch: batchId } });
  }
});

/* ------------------------------- position -------------------------------- */

function savePositionNow() {
  if (Number.isFinite(video.currentTime) && video.currentTime > 5) {
    localStorage.setItem(positionKey, String(Math.floor(video.currentTime)));
  }
}
window.addEventListener("pagehide", savePositionNow);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") savePositionNow();
});
let lastSave = 0;
video.addEventListener("timeupdate", () => {
  noteWatchTime();
  const now = Date.now();
  if (now - lastSave > 4000) {
    lastSave = now;
    savePositionNow();
  }
});

/* --------------------------------- queue --------------------------------- */

async function loadQueue(chapter) {
  if (!chapter) return queue;
  try {
    const all = await loadContents(batchId, subjectSlug, chapter, "videos");
    const list = (all && all.items) || [];
    const ids = list.map((l) => l.id).filter(Boolean);
    queue = { ids, titles: list.map((l) => l.title || ""), index: ids.indexOf(lectureId) };
  } catch {
    queue = { ids: [], titles: [], index: -1 };
  }
  const hasPrev = queue.index > 0;
  const hasNext = queue.index >= 0 && queue.index < queue.ids.length - 1;
  if (prevBtn) prevBtn.style.display = hasPrev ? "" : "none";
  if (nextBtn) nextBtn.style.display = hasNext ? "" : "none";
  if (queueNav) {
    queueNav.innerHTML =
      queue.index >= 0
        ? `<span class="pill">${queue.index + 1} of ${queue.ids.length}</span>`
        : "";
  }
  return queue;
}

function goToLecture(offset) {
  const target = queue.index + offset;
  if (queue.index < 0 || target < 0 || target >= queue.ids.length) return;
  const url = new URL(window.location.href);
  url.searchParams.set("id", queue.ids[target]);
  url.searchParams.delete("title");
  window.location.assign(url.toString());
}


/* ------------------------- zero-buffer helpers --------------------------- */

const bufferChip = $("bufferChip");
const bufferAheadEl = $("bufferAhead");
const bufferQualityEl = $("bufferQuality");

/** Live read-ahead readout: seconds of lecture already downloaded. */
function paintBufferChip(s) {
  if (!bufferChip) return;
  const ahead = Math.max(0, (s.buffered || 0) - (s.currentTime || video.currentTime || 0));
  const show = Boolean(s.playing || s.buffering) && (s.engine === "hls" || s.engine === "dash" || s.engine === "native");
  bufferChip.hidden = !show;
  if (!show) return;
  if (bufferAheadEl) bufferAheadEl.textContent = `${Math.round(ahead)}s`;
  if (bufferQualityEl) {
    const levels = s.qualityLevels || [];
    const current = levels[s.currentLevel];
    bufferQualityEl.textContent = current && current.height ? `${current.height}p` : "Auto";
  }
}

/**
 * Preload the next lecture's plan while this one still has minutes to run.
 * The plan is stashed for `resolvePlan` to consume, so pressing Next (or the
 * Up-Next countdown finishing) starts playback with no resolve round trip —
 * the second half of zero-buffer: the join between lectures.
 */
let nextWarmed = false;
function warmNextLecture(s) {
  if (nextWarmed || archiveMode || !batchId || !subjectSlug) return;
  if (queue.index < 0 || queue.index >= queue.ids.length - 1) return;
  const duration = s.duration || video.duration || 0;
  const now = s.currentTime || video.currentTime || 0;
  if (!duration || !now) return;
  if (duration - now > 180 && now / duration < 0.5) return;
  nextWarmed = true;
  const nextId = queue.ids[queue.index + 1];
  api(
    `/api/stream?batch=${encodeURIComponent(batchId)}&subject=${encodeURIComponent(
      subjectSlug
    )}&id=${encodeURIComponent(nextId)}`
  )
    .then((plan) => {
      if (plan && plan.playable && /^\/api\/(sign|hls)/.test(plan.url || "")) {
        try {
          sessionStorage.setItem(`ars-next:${nextId}`, JSON.stringify({ t: Date.now(), plan }));
        } catch {
          /* private mode: the server-side plan cache still helps */
        }
      }
    })
    .catch(() => {
      /* warming is best-effort */
    });
}

/* ------------------------------ up next --------------------------------- */

let upNextTimer = null;
function hideUpNext() {
  if (upNextTimer) clearInterval(upNextTimer);
  upNextTimer = null;
  const box = $("upNext");
  if (box) box.hidden = true;
}

function showUpNext(title) {
  const box = $("upNext");
  if (!box) {
    goToLecture(1);
    return;
  }
  $("upNextTitle").textContent = title;
  const bar = $("upNextBar");
  box.hidden = false;
  let left = 10;
  if (bar) bar.style.width = "100%";
  hideUpNextTimerOnly();
  upNextTimer = setInterval(() => {
    left -= 1;
    if (bar) bar.style.width = `${Math.max(0, left * 10)}%`;
    if (left <= 0) {
      hideUpNext();
      goToLecture(1);
    }
  }, 1000);
}
function hideUpNextTimerOnly() {
  if (upNextTimer) clearInterval(upNextTimer);
  upNextTimer = null;
}
$("upNextNow")?.addEventListener("click", () => {
  hideUpNext();
  goToLecture(1);
});
$("upNextCancel")?.addEventListener("click", hideUpNext);
// Any fresh navigation intent closes the countdown first.
video?.addEventListener("play", hideUpNext);

/* --------------------------- hold for 2x -------------------------------- */
/*
 * Press-and-hold fast-forward: hold the picture for 400 ms and playback runs
 * at 2x until release, when the student's own rate comes back. The click a
 * hold ends with must not also toggle play, so the surface click handler
 * checks `holdFired` first.
 */
let holdFired = false;
let holdTimer = null;
let heldRate = null;
surface?.addEventListener("pointerdown", () => {
  holdFired = false;
  heldRate = null;
  if (!pro || video.paused || video.ended) return;
  holdTimer = setTimeout(() => {
    heldRate = Number(video.playbackRate) || 1;
    holdFired = true;
    pro.setRate(2);
    flash("2× ▸▸");
  }, 400);
});
const endHold = () => {
  if (holdTimer) clearTimeout(holdTimer);
  holdTimer = null;
  if (holdFired && heldRate != null && pro) {
    pro.setRate(heldRate);
    markSpeed(heldRate);
  }
  heldRate = null;
};
surface?.addEventListener("pointerup", endHold);
surface?.addEventListener("pointercancel", endHold);
surface?.addEventListener("pointerleave", endHold);

/* ------------------------- swipe gestures ------------------------------ */
/*
 * The two vertical swipes every phone player teaches: drag up/down on
 * the left half for brightness, on the right half for volume. A swipe
 * is a *vertical* drag (small horizontal drift), so it cannot be
 * confused with a tap, a double-tap or the hold-for-2x press — and it
 * cancels the hold the moment it declares itself, then swallows the
 * click its release would otherwise fire. Brightness is a CSS filter
 * on the video element: it costs nothing, needs no permission, and is
 * remembered across lectures on this device.
 */
let gestureFired = false;
let swipe = null;
let brightness = Number(localStorage.getItem("ars-brightness") || 1);
if (!Number.isFinite(brightness) || brightness <= 0) brightness = 1;
brightness = Math.min(1.4, Math.max(0.4, brightness));
if (brightness !== 1) video.style.filter = `brightness(${brightness})`;

surface?.addEventListener("pointerdown", (e) => {
  if (!pro || e.pointerType === "mouse") return;
  const rect = surface.getBoundingClientRect();
  swipe = {
    x: e.clientX,
    y: e.clientY,
    left: e.clientX - rect.left < rect.width / 2,
    vol: Number(video.volume) || 0,
    bri: brightness,
    mode: "",
  };
});
surface?.addEventListener("pointermove", (e) => {
  if (!swipe || !pro) return;
  const dy = swipe.y - e.clientY;
  const dx = Math.abs(e.clientX - swipe.x);
  if (!swipe.mode) {
    if (Math.abs(dy) < 24 || dx > 44) return;
    swipe.mode = swipe.left ? "brightness" : "volume";
    gestureFired = true;
    if (holdTimer) clearTimeout(holdTimer);
    holdFired = false;
  }
  if (swipe.mode === "volume") {
    const v = Math.min(1, Math.max(0, swipe.vol + dy / 160));
    pro.setVolume(v);
    if (volumeSlider) volumeSlider.value = String(v);
    flash(`Volume ${Math.round(v * 100)}%`);
  } else {
    brightness = Math.min(1.4, Math.max(0.4, swipe.bri + dy / 220));
    video.style.filter = brightness === 1 ? "" : `brightness(${brightness})`;
    flash(`Brightness ${Math.round(brightness * 100)}%`);
  }
});
const endSwipe = () => {
  if (swipe && swipe.mode === "brightness") {
    try {
      localStorage.setItem("ars-brightness", String(brightness));
    } catch {
      /* private mode: session-only brightness is fine */
    }
  }
  swipe = null;
};
surface?.addEventListener("pointerup", endSwipe);
surface?.addEventListener("pointercancel", endSwipe);

/* ---------------------------- sleep timer -------------------------------- */

let sleepTimer = null;
$("sleepSelect")?.addEventListener("change", (e) => {
  if (sleepTimer) clearTimeout(sleepTimer);
  sleepTimer = null;
  const minutes = Number(e.target.value) || 0;
  if (!minutes) {
    toast("Sleep timer off");
    return;
  }
  sleepTimer = setTimeout(() => {
    video.pause();
    toast("Sleep timer — playback paused");
  }, minutes * 60 * 1000);
  toast(`Sleep timer: pause in ${minutes} min`);
});

/* ----------------------------- screenshot -------------------------------- */

$("menuShot")?.addEventListener("click", () => {
  setMenu(false);
  try {
    if (!video.videoWidth) {
      toast("Nothing to capture yet", "bad");
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0);
    const a = document.createElement("a");
    a.href = canvas.toDataURL("image/png");
    a.download = `${(document.title || "lecture").replace(/[^a-z0-9]+/gi, "-").slice(0, 60)}-${Math.floor(video.currentTime)}s.png`;
    a.click();
    toast("Screenshot saved");
  } catch {
    toast("This stream does not allow screenshots", "bad");
  }
});

/* ----------------------------- mini player ------------------------------- */
/*
 * Keep the class in view while reading the notes below it: when the stage
 * scrolls mostly out of the viewport mid-playback, the whole player docks
 * to the corner (same element, same stream — nothing reloads). Clicking the
 * docked picture scrolls back to the full player.
 */
if (typeof IntersectionObserver === "function" && root && stage) {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const shouldDock =
          !entry.isIntersecting && !video.paused && !video.ended && video.style.display !== "none";
        root.classList.toggle("is-mini", shouldDock);
      }
    },
    { threshold: 0.2 }
  );
  observer.observe(stage);
  video.addEventListener("pause", () => root.classList.remove("is-mini"));
}

/* ------------------------------- bootstrapping --------------------------- */

video.playbackRate = Number(getPrefs().speed || 1);
markSpeed(video.playbackRate);
if (getPrefs().muted === true) video.muted = true;
paintVolume({ muted: video.muted });
video.addEventListener("volumechange", () => paintVolume());
video.addEventListener("timeupdate", () => {
  paintTime(pro?._state || {});
  paintNow(pro?._state || {});
});
for (const evt of ["play", "pause", "ended", "waiting", "playing", "canplay"]) {
  video.addEventListener(evt, () => paintNow(pro?._state || {}));
}
video.addEventListener("progress", paintProgress);
video.addEventListener("seeked", paintProgress);
video.addEventListener("loadedmetadata", paintProgress);

