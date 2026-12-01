import { cors, json, query, badRequest, methodNotAllowed, modeOf, relayUrl } from "../lib/http.mjs";
import { maintenanceGate } from "../lib/maintenance.mjs";
import hlsHandler from "../lib/hls.mjs";
import downloadHandler from "../lib/download-route.mjs";
import { resolveStream, parseFolder, fetchSchedule } from "../lib/api-data.mjs";
import { explainNoVideo } from "../lib/playback.mjs";
import { resolveViaEduHubPi, warmEduHubPiIndex, eduhubPlanUrl } from "../lib/eduhubpi.mjs";
import eduhubMediaHandler from "../lib/eduhub-media.mjs";
import { tokenState } from "../lib/pw-auth.mjs";

/**
 * Fallback lane: when our own signer ladder cannot sign a lecture
 * (the November 2026 relay outage — every signer 403s the only token
 * this site holds), ask the public EduHubPi API, which resolves PW
 * lectures on its own infrastructure and serves a CORS-open stream.
 * Returns a plan-shaped object, or null when the lane has nothing.
 */
async function eduhubpiPlan(batch, id, detail, subject, topicId = "") {
  const got = await resolveViaEduHubPi(id, batch, {
    title: (detail && detail.title) || "",
    poster: (detail && detail.thumbnail) || "",
    subjectId: /^[0-9a-f]{24}$/i.test(String(subject || "")) ? String(subject) : "",
    topicId: /^[0-9a-f]{24}$/i.test(String(topicId || "")) ? String(topicId) : "",
    // One request never waits on the lane longer than this. A cold
    // resolve there takes 15-55 s (sleeping free-tier host), and a
    // timeout is reported as "processing" — the player polls every
    // few seconds and starts the moment the job lands, while the
    // student sees a live Preparing state instead of a hung spinner.
    timeoutMs: 25000,
  }).catch(() => null);
  if (!got || got.drm) return null;
  if (got.broken) {
    return {
      playable: false,
      kind: "hls",
      url: "",
      upstreamBroken: true,
      retryAfter: 60,
      reason:
        "This lecture's video is unavailable on the upstream service right now (their own player gets the same answer). It is queued for an automatic recheck — try again in a little while; your notes and DPPs below still work.",
      ...(detail ? { lecture: detail } : {}),
    };
  }
  if (got.processing) {
    return {
      playable: false,
      kind: "hls",
      url: "",
      // Poll at the service's own cadence (`poll_ms`, 2 s) instead of a
      // flat 8 s: a job that lands at second 3 now starts at second 4.
      // Clamped so a stray tiny value cannot spin the player.
      retryAfter: got.pollMs ? Math.min(8, Math.max(2, Math.round(got.pollMs / 1000))) : 8,
      preparing: true,
      ...(Number.isFinite(got.progress) ? { progress: got.progress } : {}),
      reason:
        "This lecture's stream is being prepared on the backup signing service. This page keeps retrying on its own — playback starts automatically when it is ready.",
      ...(detail ? { lecture: detail } : {}),
    };
  }
  return {
    playable: true,
    kind: "hls",
    engine: "hls",
    // Advance proxy: media rides our own edge proxy carrying their raw
    // signed stream URL — not their free-tier proxy host, which sleeps
    // when idle and would carry every segment of the lecture.
    url: eduhubPlanUrl(got),
    renditions: [],
    reason: "",
    via: "eduhubpi",
    proxy: "ars-eduhub",
    ...(detail ? { lecture: detail } : {}),
  };
}

/**
 * Await the lane with a hard wait-box. The lane's own fetch may hold
 * for 25 s to register EduHubPi's job, but one /api/stream answer must
 * land in seconds: when the box expires the caller answers "preparing"
 * and the player polls — the next poll hits EduHubPi's by-then-warm
 * cache. Returns the LANE_WAITING sentinel on timeout.
 */
const LANE_WAITING = Symbol("lane-waiting");
async function awaitLane(promise, ms) {
  if (!promise) return null;
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(LANE_WAITING), ms)),
  ]);
}

/**
 * GET /api/stream?batch=&subject=&id=      → resolve a playable plan for a lecture
 * GET /api/stream?url=<signed video url>   → resolve from a known URL
 *
 * The response tells the player how to play:
 *   { playable, kind: "hls"|"dash"|"mp4", url, reason }
 * Cross-origin media is proxied through /api/sign (HLS) or /api/hls (DASH) so
 * CloudFront's missing CORS headers never reach the browser.
 *
 * Failure answers are always `success: true` with `playable: false` plus a
 * human-readable `reason` — a lecture without a published video is a normal
 * state, not a server error, and the page shows that reason verbatim.
 */

/**
 * The schedule record for a lecture, via the shared reader.
 *
 * This route used to fetch a hard-coded mirror URL itself, which meant the
 * player and every other page could disagree about the same lecture: the mirror
 * hands back a real `videoDetails.videoUrl` while the modern route leaves it
 * empty, and only one of them was being asked depending on which page you were on.
 */
async function readSchedule(batch, subject, id) {
  const res = await fetchSchedule(batch, subject, id);
  if (!res.ok) return { ok: false, rawUrl: "", detail: null, error: res.error };
  const l = res.lecture;
  return {
    ok: true,
    rawUrl: l.videoUrl,
    findKey: l.findKey || "",
    videoId: l.videoId || "",
    dRoomId: l.dRoomId || "",
    detail: {
      title: l.title,
      status: l.videoStatus,
      classStatus: l.classStatus || "",
      endTime: l.end || "",
      lectureType: l.urlType,
      drm: l.drm,
      isVideoLecture: l.isVideoLecture,
      hasNotes: res.docs.length > 0,
      thumbnail: l.thumbnail || "",
      startTime: l.date,
    },
  };
}

/**
 * A video folder is a bare UUID.
 *
 * Checked as a whole value rather than by looking for dots: the shortcut below
 * turns this string into an upstream request, so anything that is not exactly a
 * folder id — a path, a URL, an empty string — must not reach it.
 */
const FOLDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isFolderId(value) {
  return FOLDER_ID.test(String(value || ""));
}

/**
 * How long a plan may sit in the shared edge cache.
 *
 * Two kinds of plan exist. An HLS plan's URL is *our own relay path*
 * (`/api/sign?videoKey=…`) — no signature is embedded in it, because the
 * relay signs every playlist and segment as it is asked. That plan is the
 * same for every viewer and stays true for minutes, so caching it for 60 s
 * turns a popular lecture's resolution (a signer probe, ~1–3 s) into an
 * edge hit. Four minutes is safe: the URL embeds no signature (the relay
 * re-signs per segment) and retries always bypass with `attempt > 0`. A plan built from an already-signed CDN URL *does* embed its
 * signature, and a retry (`attempt > 0`) exists precisely because the last
 * plan died — neither may ever be served from a cache.
 */
function planCacheSeconds(plan, attempt) {
  if (!plan || !plan.playable) return 0;
  if (Number(attempt || 0) > 0) return 0;
  if (plan.kind === "hls" && String(plan.url || "").startsWith("/api/sign?")) return 240;
  return 0;
}

export default async function handler(req, res) {
  // `/api/hls` is rewritten onto this function (see vercel.json): the Hobby plan
  // allows twelve serverless functions per deployment and this project needs
  // thirteen routes. The HLS gateway keeps its own CORS and caching rules, so it
  // is mounted before this route's headers are written.
  const action = query(req).action;
  if (await maintenanceGate(req, res)) return;
  if (action === "hls") return hlsHandler(req, res);
  // The EduHubPi advance proxy rides this function for the same reason:
  // it keeps its own CORS/host rules, so it is dispatched before this
  // route writes anything.
  if (action === "eduhub-media") return eduhubMediaHandler(req, res);
  // `/api/download` is rewritten onto this function for the same reason: it is
  // one more route, and the plan allows twelve functions. It keeps its own CORS,
  // its own headers and its own attachment behaviour, so it is dispatched before
  // this route writes anything.
  if (action === "download") return downloadHandler(req, res);

  cors(res, req);
  if (req.method === "OPTIONS") return res.end();
  if (req.method !== "GET") return methodNotAllowed(res);

  const { url, folder, id, batch, subject, attempt, level, title, poster, subjectId, topicId } = query(req);
  const mode = modeOf(req);

  try {
    let rawUrl = url || "";
    let folderHint = folder || "";
    let detail = null;

    // A retry mid-lecture does not need the schedule.
    //
    // `&folder=` names the video folder the *first* resolution already found, and
    // that folder is what a plan is probed from. Re-reading the schedule on every
    // retry cost two upstream calls with 25-second timeouts apiece, so a student
    // who hit a dead signature ten minutes into a two-hour lecture waited on
    // Physics Wallah's schedule endpoint before the player even started looking
    // for a new signature — for information the page already had. The schedule is
    // still read when there is no folder, which is every first load.
    if (!rawUrl && isFolderId(folderHint)) {
      // `&level=` is the rendition the student was watching when playback broke.
      // A recovery should come back at that quality, not restart them at
      // whichever rung a cold probe would pick.
      const plan = await resolveStream({
        rawUrl: "",
        folder: folderHint,
        fresh: Number(attempt || 0) > 0,
        startLevel: level || "",
      });
      if (plan.playable) {
        return json(res, 200, { success: true, ...plan, resolvedFrom: "", fastPath: "folder" }, planCacheSeconds(plan, attempt));
      }
      // No rendition answered. The schedule may still know something we do not
      // (a re-encoded folder, a lecture that moved), so fall through to it.
    }

    let lanePromise = null;
    if (!rawUrl) {
      if (!batch || !subject || !id) {
        return badRequest(res, "Provide url, or batch + subject + id");
      }

      if (mode === "proxy") {
        // The browser fetches the schedule itself and re-calls this route with ?url=
        return json(res, 200, {
          success: true,
          playable: false,
          needsClientResolve: true,
          relay: relayUrl(
            `/api/pw/Schedule?BatchId=${encodeURIComponent(batch)}&SubjectId=${encodeURIComponent(
              subject
            )}&ContentId=${encodeURIComponent(id)}`
          ),
          hint: "Fetch the relay, read data.videoDetails.videoUrl, then call /api/stream?url=",
        });
      }

      // The backup lane starts NOW, in parallel — not after the
      // schedule. Its fetch runs while the schedule is read and the
      // signer ladder climbs, so whichever door opens first wins;
      // during the signer outage this turns a serial 55 s wait into
      // whichever of the two answers lands first. The promise is
      // awaited only at the points that already asked the lane.
      lanePromise = batch && id
        ? eduhubpiPlan(batch, id, title || poster ? { title: title || "", thumbnail: poster || "" } : null, subjectId || subject, topicId)
        : null;
      // Batch warm kick: their index pass pre-resolves the whole batch
      // into their cache, so the *next* lecture in this batch opens
      // instantly. Fire-and-forget and throttled per batch — it must
      // never delay this lecture's own resolve.
      if (batch) warmEduHubPiIndex(batch).catch(() => {});

      // Outage fast lane, asked *before* the schedule: the schedule
      // read costs seconds the player does not have, and the lane
      // needs only batch + id (the watch page loads titles and notes
      // on its own parallel call anyway). tokenState() reads the
      // cache without minting — asking resolveToken() here used to
      // spend a whole mint race (up to ~12 s cold) just to learn
      // what this line knows for free. An env-pinned real token
      // disables the lane-first order: our own ladder outranks it.
      if (batch && id && !(typeof process !== "undefined" && process.env && process.env.PW_TOKEN)) {
        const src = tokenState().source || "";
        if (src === "built-in fallback" || /\(stale\)$/.test(src)) {
          const lane = await awaitLane(lanePromise, 10000);
          if (lane === LANE_WAITING) {
            return json(res, 200, {
              success: true,
              playable: false,
              kind: "hls",
              url: "",
              retryAfter: 2,
              preparing: true,
              reason:
                "This lecture's stream is being prepared on the backup signing service. This page keeps retrying on its own — playback starts automatically when it is ready.",
              resolvedFrom: "",
            }, 0);
          }
          if (lane && lane.playable) {
            return json(res, 200, { success: true, ...lane, resolvedFrom: "" }, 60);
          }
          if (lane && lane.preparing) {
            return json(res, 200, { success: true, ...lane, resolvedFrom: "" }, 0);
          }
        }
      }

      const sched = await readSchedule(batch, subject, id);
      detail = sched.detail;
      rawUrl = sched.rawUrl;

      if (!rawUrl) {
        // Live-to-VOD hunt: the schedule knows the class happened and is
        // "Ready" but PW has not attached a CDN URL to it yet. In the
        // batches where the recording lands on the signer first, one of
        // these ids *is* the signer folder — probe them (the probe is
        // budget-capped and anchor-first) before telling a student the
        // lecture does not exist.
        const ended = !detail?.endTime || Date.parse(detail.endTime) < Date.now();
        const candidates = ended
          ? [sched.findKey, sched.videoId, sched.dRoomId].filter((v, i, a) => v && a.indexOf(v) === i)
          : [];
        for (const cand of candidates) {
          const hunted = await resolveStream({
            rawUrl: "",
            folder: cand,
            fresh: Number(attempt || 0) > 0,
            startLevel: level || "",
          }).catch(() => null);
          if (hunted && hunted.playable) {
            return json(
              res,
              200,
              { success: true, ...hunted, resolvedFrom: "", huntedFrom: cand, ...(detail ? { lecture: detail } : {}) },
              planCacheSeconds(hunted, attempt)
            );
          }
        }
      }

      if (!rawUrl) {
        let lane = await awaitLane(lanePromise || eduhubpiPlan(batch, id, detail, subjectId || subject, topicId), 8000);
        if (lane === LANE_WAITING) {
          return json(res, 200, {
            success: true,
            playable: false,
            kind: "hls",
            url: "",
            retryAfter: 2,
            preparing: true,
            reason:
              "This lecture's stream is being prepared on the backup signing service. This page keeps retrying on its own — playback starts automatically when it is ready.",
            resolvedFrom: "",
            ...(detail ? { lecture: detail } : {}),
          }, 0);
        }
        if (lane) {
          return json(res, 200, { success: true, ...lane, resolvedFrom: "" }, lane.playable ? 60 : 0);
        }
        return json(
          res,
          200,
          {
            success: true,
            playable: false,
            kind: "none",
            url: "",
            reason: explainNoVideo(detail),
            lecture: detail,
          },
          60
        );
      }
    }

    // `&attempt=N` (the player sends one on every retry) means "do not hand me
    // the plan you cached" — a cached plan points at the signer host that was
    // reachable a few minutes ago, which is exactly the one that just failed.
    //
    // ULTRA PROXY: our signer ladder and the backup lane now race,
    // first playable answer wins. The two methods the reference
    // players use — sign the CloudFront address yourself (vidcloud's
    // play.php) or ask a resolver that signs on its own side
    // (aryavidya's lane) — stop being a queue and become a race, so
    // a sleeping lane can no longer hold a working ladder hostage,
    // and a refused ladder no longer waits out a cold lane.
    const ownPromise = resolveStream({
      rawUrl,
      folder: folderHint || parseFolder(rawUrl),
      fresh: Number(attempt || 0) > 0,
      startLevel: level || "",
    });
    let plan = null;
    if (lanePromise) {
      const winner = await Promise.race([
        ownPromise.then((pl) => (pl && pl.playable ? { src: "own", plan: pl } : null)).catch(() => null),
        lanePromise.then((ln) => (ln && ln.playable ? { src: "lane", plan: ln } : null)).catch(() => null),
      ]);
      if (winner && winner.src === "lane") {
        return json(res, 200, { success: true, ...winner.plan, resolvedFrom: rawUrl, ultraProxy: "lane" }, 60);
      }
      if (winner) plan = winner.plan;
    }
    if (!plan) plan = await ownPromise;

    // A live plan is only real once the teacher is actually streaming:
    // the address exists in the schedule from the moment the class is
    // booked, but the playlist 404s until ingest starts. Probe it once
    // (one fetch) and answer "not started" — a state the page retries
    // on its own — instead of handing the player a dead manifest it
    // would report as an expired link.
    if (plan.playable && plan.live) {
      const started = await fetch(rawUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
        signal: AbortSignal.timeout(6000),
      }).catch(() => null);
      if (!started || !started.ok) {
        return json(res, 200, {
          success: true,
          playable: false,
          kind: "live",
          live: true,
          livePending: true,
          retryAfter: 20,
          url: "",
          reason:
            "This live class has not started streaming yet. This page checks again automatically — the lecture opens on its own when the teacher goes live.",
          resolvedFrom: rawUrl,
          ...(detail ? { lecture: detail } : {}),
        });
      }
      started.body?.cancel?.().catch?.(() => {});
    }

    // Our signer ladder could not sign this lecture: ask the backup
    // lane before answering. A "processing" answer does not replace
    // the plan — it only stretches the retry the player already makes.
    if (!plan.playable && batch && id && !plan.drm && plan.kind !== "drm") {
      let lane = await awaitLane(lanePromise || eduhubpiPlan(batch, id, detail, subjectId || subject, topicId), 8000);
      if (lane === LANE_WAITING) {
        plan.preparing = true;
        plan.retryAfter = 2;
        lane = null;
      }
      if (lane && lane.playable) {
        return json(res, 200, { success: true, ...lane, resolvedFrom: rawUrl }, 60);
      }
      if (lane && lane.preparing) {
        plan.retryAfter = lane.retryAfter || 8;
        plan.reason = lane.reason;
      }
      if (lane && lane.upstreamBroken) {
        plan.retryAfter = lane.retryAfter || 60;
        plan.reason = lane.reason;
      }
    }

    // The schedule succeeded but no rendition answered: upstream signing is
    // usually rate-limited for a few seconds, not permanently broken, so say
    // so and tell the player it may retry instead of dead-ending the lecture.
    if (!plan.playable && !plan.retryAfter) plan.retryAfter = 6;

    return json(
      res,
      200,
      {
        success: true,
        ...plan,
        resolvedFrom: rawUrl,
        ...(detail ? { lecture: detail } : {}),
      },
      planCacheSeconds(plan, attempt)
    );
  } catch (err) {
    return json(res, 200, {
      success: true,
      playable: false,
      kind: "unknown",
      url: "",
      reason:
        "The stream service could not be reached just now. Reload the page to try again — your notes and DPPs still work.",
      error: err?.message || "Stream resolution failed",
    });
  }
}
