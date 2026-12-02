/* =========================================================================
   ArsVibe — pro player engine
   -------------------------------------------------------------------------
   Owns the video element's transport, quality, buffering and recovery.

   Design rules, learned from the failures this replaces:

   1. One control surface. The bar you see is the only bar: no native
      `controls` attribute underneath it showing a second, differently-shaped
      timeline.

   2. A stream that was stopped must start again. Every path that can leave
      the element without a source (a stop, a swapped rendition, an hls.js
      media error) has an explicit way back, and a retry always re-resolves the
      stream through `/api/stream?attempt=N` so it never re-uses the dead plan.

   3. Buffering is a state, not an error. The player keeps a read-ahead buffer,
      pre-seeks a short distance ahead after every stall, and reports what it is
      doing in the toolbar instead of freezing a black frame.

   4. Nothing here depends on a CDN at runtime: hls.js and dash.js are served
      from this origin, with the CDN list kept only as a last resort.
   ========================================================================= */

import { note as noteFault } from "./telemetry.js";

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

export function fmtTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * A video element plus the engine attached to it.
 *
 * The caller supplies the DOM (so the markup can change without touching this
 * file) and two callbacks: `resolve` returns a fresh plan from the server, and
 * `onState` receives every state change so the toolbar can render it.
 */
export class ProPlayer {
  constructor({ video, root, resolve, onState, onError, onEnded, prefs }) {
    this.video = video;
    this.root = root || (video && video.parentElement) || null;
    this.resolve = resolve;
    this.onState = onState || (() => {});
    this.onError = onError || (() => {});
    this.onEnded = onEnded || (() => {});
    this.prefs = prefs || { get: () => ({}), set: () => {} };

    this.plan = null;
    this.hls = null;
    this.dash = null;
    this.native = false;
    this.engine = "";
    /** resolution attempts, sent to /api/stream so a retry bypasses its cache */
    this.attempt = 0;
    /** auto-recovery budget; refilled whenever playback is healthy again */
    this.recovery = 0;
    /** Immortal recovery: the pending background re-resolve timer and how
        many times it has fired. An error is a state the player passes
        through, never the place it stops — this timer is why. */
    this._reviveTimer = null;
    this._reviveCount = 0;
    this.lastProgressAt = 0;
    this.destroyed = false;

    /* --- playback health ------------------------------------------------
       The player recovers well from failures it can *see*. What it could not
       see was silence: a stream that reports `playing` and then emits no
       `timeupdate` for a minute, a tab that was backgrounded mid-lecture and
       came back to a wedged decoder, a page whose last report was never sent.
       These three fields are that sense.
       ------------------------------------------------------------------ */
    /** Wall clock of the last moment the playhead actually moved. */
    this.lastTickAt = 0;
    /** Playhead at the last heartbeat, to prove it moved rather than froze. */
    this.lastTickTime = 0;
    /** Playback faults diagnosed here that the browser never threw. */
    this._healthBeats = 0;
    /** The heartbeat interval, declared before its reader for the same reason
        every other field in this block is: a writer must never outrun its
        declaration. */
    this._heartbeat = null;

    /* --- SelfHeal v2 ------------------------------------------------------
       One healer, one ladder, one memory. The older defences (stall guard,
       heartbeat, network listener) each kept their own counter and their
       own idea of "too much"; a stream could be nudged forever by one and
       abandoned by another. This state belongs to a single escalation
       ladder: rungs climb until the playhead moves, the rung that cured
       is remembered, and a five-minute budget stops a heal storm. */
    /** Heals performed in the trailing window: {at, rung, source}. */
    this._heals = [];
    /** The rung that last cured a freeze; the next incident starts there. */
    this._healMemory = 0;
    /** Current incident's next rung (resets when playback is healthy). */
    this._healRung = 0;
    /** Wall clock before which another heal would be a loop, not a cure. */
    this._healCooldownUntil = 0;
    /** The rung awaiting proof (playhead movement) that it worked. */
    this._healPendingRung = 0;
    this._healVerifyAt = 0;
    this._healTimer = null;
    this._hwLastTime = 0;
    this._hwAhead = -1;
    this._hwStuck = 0;
    this._hwLastPreempt = 0;

    this._bindElement();
    this._bindNetwork();
    this._bindHealth();
    this._startHealWatchdog();
  }

  /* --------------------------- SelfHeal v2 ------------------------------- */

  /** Health as one number the UI can show: 100 is a stream that never blinks. */
  _healthScore() {
    const now = Date.now();
    const recent = this._heals.filter((h) => now - h.at < 300000).length;
    let score = 100 - recent * 9 - (this._hwStuck > 0 ? Math.min(25, this._hwStuck * 4) : 0);
    return Math.max(5, Math.min(100, score));
  }

  /** Publish the healer's state alongside the player's. */
  _healState(action = "") {
    this.state({
      healing: {
        action,
        rung: this._healRung,
        heals: this._heals.length,
        memory: this._healMemory,
        health: this._healthScore(),
      },
    });
  }

  /**
   * The one-second conscience. The heartbeat proves a freeze in a minute;
   * this proves it in four seconds — and sees the stall *coming*: a buffer
   * draining faster than it fills is healed before it is a freeze.
   */
  _startHealWatchdog() {
    if (typeof setInterval !== "function" || this._healTimer) return;
    this._hwLastTime = this.video ? this.video.currentTime : 0;
    this._healTimer = setInterval(() => {
      const v = this.video;
      if (this.destroyed || !v) return;
      if (v.paused || v.ended || v.seeking || !this.plan) {
        this._hwStuck = 0;
        this._hwLastTime = v.currentTime;
        this._hwAhead = -1;
        return;
      }
      const now = Date.now();
      const moved = v.currentTime - this._hwLastTime > 0.03;
      const ahead = Math.max(0, this._bufferedEnd() - v.currentTime);

      // A pending rung earns its memory only when the playhead proves it.
      if (moved && this._healPendingRung) {
        this._healMemory = this._healPendingRung;
        this._healPendingRung = 0;
        this._healRung = Math.max(0, this._healMemory - 1);
        this._healState("recovered");
      }

      if (moved) {
        this._hwStuck = 0;
        if (this._healRung > this._healMemory) this._healRung = this._healMemory;
      } else if (v.readyState < 3) {
        this._hwStuck += 1;
      }
      this._hwLastTime = v.currentTime;

      // Prediction: buffer velocity negative and the cushion thinner than
      // twelve seconds at the current rate — refill one level down now,
      // while a refill is still a choice instead of a rescue.
      const rate = Math.max(1, Number(v.playbackRate) || 1);
      if (this._hwAhead >= 0 && ahead < 12 * rate && this._hwAhead - ahead > rate * 0.75) {
        if (now - this._hwLastPreempt > 12000 && this.hls && this.hls.autoLevelEnabled && this.hls.currentLevel > 0) {
          this._hwLastPreempt = now;
          try {
            this.hls.nextLoadLevel = this.hls.currentLevel - 1;
            this.hls.startLoad();
            this._healState("preemptive refill");
          } catch { /* advisory */ }
        }
      }
      this._hwAhead = ahead;

      if (this._hwStuck >= 4) {
        this._hwStuck = 0;
        this._healNow("freeze");
      }
    }, 1000);
    if (this._healTimer && typeof this._healTimer.unref === "function") this._healTimer.unref();
  }

  /**
   * One heal, at the rung the incident has reached. Rungs:
   *   1 nudge the decoder · 2 refill one level down · 3 recover the media
   *   4 restart the engine · 5 re-resolve the plan · 6 fail over to the
   *   native element. A heal never fires inside the cooldown, and six
   *   heals in five minutes ends the ladder at the honest retry.
   */
  _healNow(source = "watchdog") {
    if (this.destroyed || !this.video) return false;
    const now = Date.now();
    this._heals = this._heals.filter((h) => now - h.at < 300000);
    if (now < this._healCooldownUntil) return false;
    if (this._heals.length >= 6) {
      this._healState("budget spent");
      this.retry({ reason: "The stream kept freezing." });
      return false;
    }
    const rung = Math.min(6, Math.max(this._healRung, this._healMemory) + (this._healPendingRung ? 1 : 0)) || 1;
    this._healRung = Math.min(6, rung + 0);
    this._healPendingRung = rung;
    this._healVerifyAt = now + 3500;
    this._healCooldownUntil = now + Math.min(20000, 2500 * rung);
    this._heals.push({ at: now, rung, source });
    this.recovery += 1;
    const v = this.video;
    const actions = {
      1: "nudging the decoder",
      2: "refilling at a lower rendition",
      3: "recovering the media pipeline",
      4: "restarting the stream engine",
      5: "re-resolving the stream",
      6: "failing over to the native player",
    };
    this.state({ buffering: true, note: `Self-healing: ${actions[rung]}…` });
    this._healState(actions[rung]);
    try {
      if (rung === 1) {
        if (Number.isFinite(v.duration) && v.currentTime < v.duration - 1) v.currentTime += 0.3;
        else v.currentTime = Math.max(0, v.currentTime - 0.2);
      } else if (rung === 2) {
        if (this.hls && this.hls.currentLevel > 0) this.hls.nextLoadLevel = this.hls.currentLevel - 1;
        if (this.hls) this.hls.startLoad();
        else if (Number.isFinite(v.duration)) v.currentTime += 0.5;
      } else if (rung === 3) {
        if (this.hls) this.hls.recoverMediaError();
        else { const t = v.currentTime; v.load(); v.currentTime = t; }
      } else if (rung === 4) {
        if (this.hls) {
          this.hls.stopLoad();
          setTimeout(() => { try { this.hls && this.hls.startLoad(); } catch { /* torn down */ } }, 300);
        } else if (this.dash) {
          const t = v.currentTime; this.dash.reset(); v.currentTime = t;
        } else {
          const t = v.currentTime; v.load(); v.currentTime = t;
        }
      } else if (rung === 5) {
        this._healPendingRung = 0;
        this.retry({ reason: "The stream froze." });
      } else {
        // Last resort: the element itself, on the same URL. A plan that
        // hls.js cannot hold is sometimes a plan Safari/Android play
        // natively without blinking; the position is restored on canplay.
        const t = v.currentTime;
        const url = this.plan && this.plan.url;
        if (!url) { this.retry({ reason: "The stream froze." }); return true; }
        this._teardownPlayers();
        const restore = () => { try { v.currentTime = t; } catch { /* too early */ } v.removeEventListener("canplay", restore); };
        v.addEventListener("canplay", restore);
        this._attachNative(this.plan, true);
      }
    } catch {
      // A rung that throws has still spent itself; the ladder climbs on
      // the next watchdog pass instead of dying with the exception.
      this._healPendingRung = rung;
    }
    return true;
  }

  /**
   * Recover by itself when the connection comes back.
   *
   * Everything else in this file recovers from a failure it can *see*: a 403, a
   * fatal engine error, a stall with the playhead moving. A dropped connection is
   * different — the element reports nothing useful, the retry budget spends
   * itself against a network that is not there, and the student is left on
   * "Reconnecting…" until they reload. The browser knows when this happens, so
   * the player asks rather than guessing.
   *
   * The rules keep it from becoming its own failure mode:
   *   · only if the stream is actually broken (an error, or no playback at all)
   *   · only once the page is visible again — a lecture paused in a background
   *     tab must not fire a request
   *   · at most twice, and only after a connection that was genuinely lost, so a
   *     flapping signal cannot turn into a retry loop against a rate-limited
   *     signer.
   */
  _bindNetwork() {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    this._networkRetries = 0;
    window.addEventListener("online", () => {
      if (this.destroyed || this._networkRetries >= 2) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const broken = Boolean(this._state && this._state.error);
      const silent = !this._state || !this._state.playing;
      if (!broken && !silent) return;
      this._networkRetries += 1;
      this.state({ note: "Back online — reconnecting…" });
      this.retry({ reason: "The connection dropped." });
    });
  }

  /* ------------------------------- state --------------------------------- */

  state(patch) {
    this._state = { ...(this._state || {}), ...patch };
    this.onState(this._state);
  }

  /* ----------------------------- element wiring --------------------------- */

  _bindElement() {
    const v = this.video;
    if (!v) return;

    v.addEventListener("loadedmetadata", () => {
      this.state({ duration: v.duration, ready: true });
      this._applyRelativeVolume();
    });

    // `waiting`/`playing` are the only reliable buffer signals across browsers:
    // `waiting` fires for a stall, `progress` for bytes arriving while paused.
    v.addEventListener("waiting", () => {
      this.state({ buffering: true });
      this._stallGuard();
    });
    v.addEventListener("playing", () => {
      this.recovery = 0;
      this._clearRevive();
      this.state({ buffering: false, playing: true, paused: false, error: "" });
      this._startHeartbeat();
    });
    v.addEventListener("play", () => this.state({ paused: false, ended: false }));
    v.addEventListener("pause", () => {
      // A stop is a deliberate action; the toolbar keeps offering Start.
      this.state({ paused: true, playing: false });
      this._stopHeartbeat();
      this._prewarm();
    });
    // `progress` fires while paused too: the read-ahead buffer keeps filling,
    // so the progress rail shows real range instead of a frozen bar.
    v.addEventListener("progress", () => this.state({ buffered: this._bufferedEnd() }));
    v.addEventListener("ended", () => {
      this.state({ ended: true, playing: false });
      this.onEnded();
    });
    v.addEventListener("seeking", () => this.state({ seeking: true }));
    v.addEventListener("seeked", () => this.state({ seeking: false }));
    v.addEventListener("timeupdate", () => {
      this.lastProgressAt = Date.now();
      this.state({ currentTime: v.currentTime, duration: v.duration });
    });
    v.addEventListener("ratechange", () => this.state({ rate: v.playbackRate }));
    // Real playback re-arms the preflight: whatever went wrong last time is
    // behind us, and the *next* failure deserves its own probe.
    v.addEventListener("playing", () => {
      this._probeFailed = false;
    });
    v.addEventListener("volumechange", () =>
      this.state({ volume: v.volume, muted: v.muted })
    );
    v.addEventListener("error", () => {
      // When hls.js/dash.js own the media element they report through their own
      // events; a spurious element error there must not replace the player.
      if (!this.native) return;
      const code = v.error ? v.error.code : 0;
      // A native failure is often just a dead signed URL, not an unsupported
      // file: re-resolve a couple of times before telling the student anything.
      if (this.attempt < 3) {
        this._report("segment", `native ${code}`);
        this.retry({ reason: "The stream link expired." });
        return;
      }
      this._fail("Playback error", whyElementFailed(code));
      this._scheduleRevive("native element error");
    });
  }

  /**
   * The player's own health check.
   *
   * Three failures are invisible to every other part of this file:
   *
   *   1. **A frozen playhead.** The element says it is playing, `waiting` never
   *      fires, and `timeupdate` simply stops. Nothing throws, so nothing
   *      recovers: the student watches a still frame until they reload. A
   *      heartbeat that compares the playhead with where it was a minute ago
   *      catches it, and the existing `retry()` fixes it.
   *   2. **A backgrounded tab that comes back broken.** Browsers throttle and
   *      sometimes abandon media in a hidden tab. On becoming visible again the
   *      player checks rather than assumes.
   *   3. **A fault the browser never throws.** A segment that fails to decode
   *      five times, a rendition list that is empty, a plan that resolves with no
   *      URL: all real bugs, none of them an exception. They go through
   *      `_diagnose`, which reports them the same way a thrown error would be.
   */
  _bindHealth() {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;

    document.addEventListener("visibilitychange", () => {
      if (this.destroyed || document.visibilityState !== "visible") return;
      // Coming back to a lecture that *was* playing: if the playhead has not
      // moved since it was hidden and the element is not paused, the decoder is
      // wedged. Do not wait for a `waiting` event that will never come.
      if (!this.video || this.video.paused || this.video.ended) return;
      if (this.video.readyState >= 3) return;
      this._diagnose("resume", "the tab was hidden and the stream did not come back");
    });
  }

  /**
   * Report a fault this player diagnosed but the browser did not raise.
   *
   * It goes into the same browser-side bucket a thrown exception would, so the
   * healer's `client.errors` symptom sees it — and it keeps the existing
   * `/api/repair` beacon, which is what un-sticks the poisoned plan locally.
   */
  _diagnose(kind, detail = "") {
    try {
      noteFault({
        kind: "player",
        message: `player: ${kind}`,
        source: "/assets/player.js",
        detail,
      });
      this._report(kind, detail);
    } catch {
      /* telemetry is never load-bearing */
    }
  }

  /**
   * Watchdog for a stall that never resolves.
   *
   * A segment request that hangs produces no error at all: `waiting` fires once
   * and then the element sits there forever. After a grace period, nudge the
   * pipeline instead of waiting for the student to guess.
   */
  _stallGuard() {
    clearTimeout(this._stalledFor);
    this._stalledFor = setTimeout(() => {
      if (this.destroyed || !this.video || this.video.paused) return;
      if (this.video.readyState >= 3) return;
      this.recovery += 1;
      if (this.recovery > 3) {
        this._report("stall", `${Math.round(this.video.currentTime)}s`);
        this.retry({ reason: "The stream stalled repeatedly." });
        return;
      }
      this.state({ buffering: true, note: "Re-buffering…" });
      // A short forward pre-seek un-sticks a decoder waiting on a lost segment;
      // for hls.js a fresh load of the current level is cheaper and safer.
      if (this.hls) {
        try {
          // Refill at a smaller rendition: a 240p fragment lands in a
          // fraction of the time and the picture resumes; ABR climbs back
          // once the buffer is healthy again. This is the zero-buffer trade:
          // a few seconds softer beats any seconds frozen.
          if (this.hls.currentLevel > 0) this.hls.nextLoadLevel = this.hls.currentLevel - 1;
          this.hls.startLoad();
        } catch {
          /* ignore */
        }
      } else {
        const t = this.video.currentTime;
        this.video.currentTime = t + 0.25;
      }
    }, 3000);
  }

  /**
   * A once-a-minute proof that the lecture is actually advancing.
   *
   * Deliberately cheap — one comparison a minute — and deliberately quiet: it
   * only speaks when the playhead is *exactly* where it was, because a stream
   * that is merely slow is not broken. One stuck minute gets a recovery attempt;
   * two in a row is reported, because a stream that stalls again after a fresh
   * plan is not a network problem, it is a bug worth seeing.
   */
  _startHeartbeat() {
    if (typeof setInterval !== "function") return;
    this._stopHeartbeat();
    this.lastTickAt = Date.now();
    this.lastTickTime = this.video ? this.video.currentTime : 0;
    this._healthBeats = 0;
    this._heartbeat = setInterval(() => {
      if (this.destroyed || !this.video) return this._stopHeartbeat();
      if (this.video.paused || this.video.ended) return;
      const now = Date.now();
      const moved = Math.abs(this.video.currentTime - this.lastTickTime) > 0.25;
      if (moved) {
        this.lastTickAt = now;
        this.lastTickTime = this.video.currentTime;
        this._healthBeats = 0;
        return;
      }
      // The playhead has not moved in a whole minute while the element claims to
      // be playing. Every other watchdog in this file listens for an event that
      // this failure never fires.
      this._healthBeats += 1;
      if (this._healthBeats === 1) {
        this.state({ buffering: true, note: "Still trying…" });
        this.retry({ reason: "The stream stopped advancing." });
        return;
      }
      // Two stuck minutes with a fresh plan in between is not a network blip.
      // Report it once and stop beating: an auto-recovery that loops is a retry
      // storm, and this file promises nothing retries forever. The next press of
      // play starts a new heartbeat, so the student is not stranded either.
      this._diagnose("frozen", `playhead stuck at ${Math.round(this.video.currentTime)}s`);
      this._stopHeartbeat();
    }, 60000);
    // A timer that keeps a Node test process alive is exactly the trap this
    // project hit before; unref where the runtime offers it.
    if (this._heartbeat && typeof this._heartbeat.unref === "function") this._heartbeat.unref();
  }

  _stopHeartbeat() {
    if (this._heartbeat) {
      clearInterval(this._heartbeat);
      this._heartbeat = null;
    }
  }

  /** End of the buffered range that contains the playhead. */
  _bufferedEnd() {
    const v = this.video;
    if (!v || !v.buffered || !v.buffered.length) return 0;
    for (let i = 0; i < v.buffered.length; i += 1) {
      if (v.buffered.start(i) <= v.currentTime && v.buffered.end(i) >= v.currentTime) {
        return v.buffered.end(i);
      }
    }
    return v.buffered.end(v.buffered.length - 1);
  }

  /**
   * Ask for a little more media around the pause point.
   *
   * A lecture is watched in bursts: pause, read a note, come back. Telling the
   * element to prefer `auto` preloading means the next play starts on local
   * bytes instead of re-buffering. It deliberately does *not* call `load()`:
   * that would throw away the current buffer, which is the opposite of what a
   * pause is for.
   */
  _prewarm() {
    if (!this.video) return;
    const want = this.video.currentTime + 20;
    const have = this._bufferedEnd();
    if (!Number.isFinite(want) || have >= want - 1) return;
    try {
      if (this.video.preload !== "auto") this.video.preload = "auto";
    } catch {
      /* an element may refuse; nothing else to do */
    }
    // hls.js owns fetching when it is attached: ask it to keep loading rather
    // than touching the element's source.
    if (this.hls) {
      try {
        this.hls.startLoad();
      } catch {
        /* ignore */
      }
    }
  }

  /* ------------------------------ plan attach ----------------------------- */

  /**
   * Attach a resolved plan. `autoplay` false is used by "Start over", where the
   * user asked for a specific position and not for a play command.
   */
  async load(plan, { autoplay = true } = {}) {
    if (!plan || !plan.url) throw new Error("No stream plan to load");
    this.plan = plan;
    this.state({ buffering: true, error: "", note: "Starting…" });

    if (plan.engine === "embed" || plan.kind === "youtube" || plan.kind === "vimeo") {
      this.state({ engine: "embed", embed: plan.embed || "" });
      return;
    }

    this._teardownPlayers();

    if (plan.kind === "dash") {
      await this._attachDash(plan, autoplay);
      return;
    }

    if (plan.kind === "hls") {
      await this._attachHls(plan, autoplay);
      return;
    }

    this._attachNative(plan, autoplay);
  }

  _attachNative(plan, autoplay) {
    this.native = true;
    this.engine = "native";
    this.video.src = plan.url;
    this.state({ engine: "native", qualityLevels: [] });
    if (autoplay) this.play();
  }

  async _attachHls(plan, autoplay) {
    // Probe the manifest before handing it to hls.js.
    //
    // hls.js reports an expired signature as a generic fatal `manifestLoadError`
    // after its own retry budget, which on a slow connection is half a minute of
    // black frame. One cheap request up front answers the same question in a
    // second, and — crucially — it lets the player re-resolve *before* the
    // student ever sees a frozen player. A timeout or a 403 here is not an error
    // to show; it is a signal to go and get a fresh link.
    // Our own synthesized master (`/api/sign?…key=master.m3u8`) is minted by
    // this origin from renditions that already answered a probe seconds ago:
    // fetching it back before `loadSource` proves nothing about the signed
    // rendition playlists behind it and costs a full round trip on the
    // critical path to the first frame. Only plans that point at an upstream
    // manifest directly (signed CDN URLs, DASH) earn the probe.
    const ownMaster = /^\/api\/sign\?/.test(plan.url || "") && /[?&]key=master\.m3u8/.test(plan.url);
    if (!this._probeFailed && !ownMaster) {
      const probe = await probeManifest(plan.url, 7000);
      if (!probe.ok) {
        // Remember that this cycle has already spent its re-resolve. The next
        // attach skips the probe and hands the URL to the engine anyway: a probe
        // can be wrong (a blocked preflight, a rate-limited burst) while the
        // media pipeline would have played, and a player that refuses to try is
        // exactly the "video never plays" bug this file exists to avoid. One
        // probe per failure cycle, never a probe loop.
        this._probeFailed = true;
        this._report(
          probe.status === 403 || probe.status === 401 ? "signature" : "manifest",
          probe.status || probe.error
        );
        return this.retry({
          reason: probe.status ? "The stream link expired." : "The stream did not answer.",
        });
      }
    }

    const Hls = await this._ensureHls();
    const canNative = Boolean(
      this.video.canPlayType && this.video.canPlayType("application/vnd.apple.mpegurl")
    );

    if (!Hls || !Hls.isSupported()) {
      // No MSE-HLS. Try the element itself either way: `canPlayType` is a hint,
      // not a promise, and a browser that *can* play this manifest should get
      // the chance. The native error path explains the failure if it cannot.
      this._attachNative(plan, autoplay);
      if (!canNative) {
        this.state({
          note: "This browser is playing the stream natively",
          engine: "native",
        });
      }
      return;
    }

    // Zero-Buffer mode (default on): hold minutes of lecture ahead of the
    // playhead and let ABR sacrifice quality the instant the buffer starves.
    // A stall needs the network to fail for the whole buffer; at three
    // minutes that is an outage, not a wobble.
    const zb = true; // Zero-Buffer Pro is always on — there is no off switch.
    // Zero-Buffer Pro sizing follows the screen (device.js has already
    // classified it): five minutes of lecture ahead of the playhead on
    // a big screen, three on a phone — a stall then needs a minutes-
    // long outage, not a wobble, while memory stays sane (150 MB cap,
    // not the quarter-gigabyte the old ten-minute target could hold).
    // The first fragment is still the smallest rendition, prefetched,
    // so the first frame lands as fast as the old configuration's did.
    let onPhone = false;
    try {
      onPhone = typeof document !== "undefined" && document.documentElement.dataset.device === "phone";
    } catch { /* tests and odd embeddings: assume a big screen */ }
    const hls = new Hls({
      // A lecture is watched in long stretches: keep a real read-ahead buffer so
      // an ordinary network wobble never reaches the screen.
      maxBufferLength: onPhone ? 180 : 300,
      maxMaxBufferLength: onPhone ? 360 : 600,
      maxBufferSize: (onPhone ? 80 : 150) * 1000 * 1000,
      backBufferLength: 60,
      // A fragment that fails to append is a decoder hiccup, not a death:
      // retry the append before any error is allowed to go fatal.
      appendErrorMaxRetry: 6,
      // When the buffer is starving, do not wait for the ideal fragment:
      // switch down fast and keep the picture moving.
      maxStarvationDelay: 4,
      maxLoadingDelay: 4,
      // Keep the fragment we just left so a skip back (the common case after an
      // accidental forward tap) is instant instead of a re-fetch.
      maxBufferHole: 0.5,
      highBufferWatchdogPeriod: 4,
      // After a seek into unbuffered media the player starts at the nearest
      // keyframe; jumping a small gap is far cheaper than re-fetching a
      // fragment, and it is what makes ±10 s feel instant on a long lecture.
      nudgeMaxRetry: 6,
      nudgeOffset: 0.2,
      // Do not tear the buffer down on a brief stall during a seek.
      testBandwidth: false,
      // A two-hour VOD: never let ABR downshift because of one slow fragment.
      abrEwmaFastVoD: 3,
      abrEwmaSlowVoD: 8,
      // Steady ABR: do not flip renditions every fragment (visible quality
      // pumping) and do not start at the top level on a slow line. The
      // default estimate is deliberately conservative: the first fragment
      // should be a small one that lands fast, and EWMA steps up within a
      // few fragments once real bandwidth is measured.
      // First frame above all: level 0 is the smallest rendition in the
      // ladder (our master lists lowest first), so the first fragment is a
      // few hundred KB that lands in well under a second even on 3G. ABR
      // climbs within a few fragments; a saved quality is applied on
      // MANIFEST_PARSED and overrides this before anything is visible.
      startLevel: 0,
      abrEwmaDefaultEstimate: 1500000,
      // Begin fetching the first fragment the moment the level playlist is
      // known instead of waiting for a buffer target check.
      startFragPrefetch: true,
      abrBandWidthFactor: 0.85,
      abrBandWidthUpFactor: 0.7,
      fragLoadingMaxRetry: 10,
      manifestLoadingMaxRetry: 6,
      levelLoadingMaxRetry: 6,
      // Retry gaps in hundreds of milliseconds: the signer answers in about
      // a second when it answers at all, so waiting seconds between fragment
      // retries only stretches a stall the student can already see.
      fragLoadingRetryDelay: 250,
      fragLoadingMaxRetryTimeout: 3000,
      manifestLoadingMaxRetryTimeout: 3000,
      levelLoadingMaxRetryTimeout: 3000,
      // Timeouts sized to the signer that actually answers: in the
      // current outage the direct doors refuse in milliseconds and the
      // surviving proxy lanes mint in 15-25 s, so an 8 s fragment
      // timeout declared every slow-but-alive segment "gone" and the
      // picture froze on a playable plan. A fragment now earns 20 s
      // (the retry budget still handles true deaths), playlists 20 s,
      // and our own locally-minted master only needs 10.
      fragLoadingTimeOut: 20000,
      manifestLoadingTimeOut: 10000,
      levelLoadingTimeOut: 20000,
      lowLatencyMode: false,
      enableWorker: true,
      // Start no higher than the first second of the lecture: fetching a few
      // fragments at 240p fills the buffer in a fraction of the time a 720p
      // start does, and ABR steps up within ~10 s. This is what makes the
      // first frame feel instant on a slow line.
      startPosition: -1,
      // Never pick a rendition the player surface cannot show: on a laptop a
      // 240p stream looks the same as 480p but buffers twice as fast.
      capLevelToPlayerSize: true,
      capLevelOnFPSDrop: true,
    });
    this.hls = hls;
    this.native = false;
    this.engine = "hls";

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      const levels = (hls.levels || []).map((l) => ({
        height: l.height || 0,
        bitrate: l.bitrate || 0,
        index: l.index ?? hls.levels.indexOf(l),
      }));
      this.state({ engine: "hls", qualityLevels: levels });
      this._applyNetworkCap(hls, levels);
      this._applySavedQuality(levels);
      if (autoplay) this.play();
    });

    hls.on(Hls.Events.LEVEL_SWITCHED, () => {
      this.state({ autoLevel: hls.autoLevelEnabled, currentLevel: hls.currentLevel });
    });

    // Proactive refill: do not wait for a stall to discover the buffer is
    // empty. When the read-ahead drops under ten seconds at anything above
    // the floor rendition, queue the next fragments one level down — they
    // arrive several times faster and ABR restores quality on its own.
    hls.on(Hls.Events.FRAG_BUFFERED, () => {
      if (!zb || this.destroyed) return;
      // Rate-aware: at 2x the playhead eats the buffer twice as fast, so
      // the starvation line and the refill cooldown both scale with the
      // rate. Ten seconds of media ahead is ten seconds at 1x but five
      // at 2x — waiting for the 1x line at 2x is how a fast lecture
      // stalls on a healthy network.
      const rate = Math.max(1, Number(this.video?.playbackRate) || 1);
      const now = Date.now();
      if (now - (this._lastRefill || 0) < Math.max(2000, 8000 / rate)) return;
      const ahead = this._bufferedEnd() - (this.video ? this.video.currentTime : 0);
      if (ahead > 0 && ahead < 10 * rate && hls.currentLevel > 0 && hls.autoLevelEnabled) {
        this._lastRefill = now;
        try {
          hls.nextLoadLevel = hls.currentLevel - 1;
        } catch {
          /* ignore */
        }
      }
    });

    // Speeding up is a buffer event, not just a rate event: the moment
    // the student asks for 1.5x or more, check the read-ahead once and,
    // if it cannot cover the new appetite, start refilling one level
    // down immediately instead of discovering it at the stall.
    this.video.addEventListener("ratechange", () => {
      if (!zb || this.destroyed) return;
      const rate = Number(this.video.playbackRate) || 1;
      if (rate < 1.5 || !hls.autoLevelEnabled || hls.currentLevel <= 0) return;
      const ahead = this._bufferedEnd() - (this.video.currentTime || 0);
      if (ahead > 0 && ahead < 30 * rate) {
        try {
          hls.nextLoadLevel = hls.currentLevel - 1;
          hls.startLoad();
        } catch {
          /* ignore */
        }
      }
    });

    hls.on(Hls.Events.ERROR, (_evt, data) => {
      if (!data || !data.fatal) return;
      const details = String(data.details || "");

      // A manifest/level failure means the signed playlist itself is dead
      // (expired signature, a signer that gave up). Re-requesting the same URL
      // cannot help — resolve a new plan from a different signer host.
      if (/manifest|level/i.test(details) || data.type === Hls.ErrorTypes.KEY_SYSTEM_ERROR) {
        this.retry({ reason: "The signed stream link expired." });
        return;
      }

      this.recovery += 1;
      if (this.recovery > 4) {
        this._report("segment", details || "recovery exhausted");
        this.retry({ reason: "The stream kept dropping." });
        return;
      }
      this.state({ buffering: true, note: "Recovering stream…" });
      try {
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        else hls.startLoad();
      } catch {
        this.retry({ reason: "The stream could not recover." });
      }
    });

    hls.loadSource(plan.url);
    hls.attachMedia(this.video);
    this.state({ engine: "hls" });
  }

  async _attachDash(plan, autoplay) {
    const dashjs = await this._ensureDash();
    if (!dashjs) {
      // A browser without MSE-DASH still deserves a native attempt.
      this._attachNative(plan, autoplay);
      return;
    }
    const player = dashjs.MediaPlayer().create();
    this.dash = player;
    this.native = false;
    this.engine = "dash";
    player.updateSettings({
      streaming: {
        abr: { autoSwitchBitrate: { video: true }, initialBitrate: { video: 800 } },
        buffer: {
          fastSwitchEnabled: true,
          stableBufferTime: 90,
          bufferTimeAtTopQuality: 150,
        },
      },
    });
    player.on("streamInitialized", () => {
      const list = (player.getBitrateInfoListFor && player.getBitrateInfoListFor("video")) || [];
      this.state({
        engine: "dash",
        qualityLevels: list.map((b, i) => ({ height: b.height || 0, bitrate: b.bitrate || 0, index: i })),
      });
      if (autoplay) this.play();
    });
    // DASH at 2x drains the buffer at twice the rate as well: retarget
    // the stable buffer whenever the rate crosses into fast territory.
    this.video.addEventListener("ratechange", () => {
      const rate = Math.max(1, Number(this.video.playbackRate) || 1);
      try {
        player.updateSettings({
          streaming: {
            buffer: {
              stableBufferTime: Math.min(240, 90 * rate),
              bufferTimeAtTopQuality: Math.min(300, 150 * rate),
            },
          },
        });
      } catch {
        /* settings are advisory */
      }
    });
    player.initialize(this.video, plan.url, false);
    this.state({ engine: "dash" });
  }

  /**
   * Cap the ladder to what this connection can actually carry.
   *
   * The Network Information API is the browser saying the quiet part out
   * loud: on a 2G-class link or with data-saver on, ABR's probe-and-climb
   * spends the first minute oscillating and re-buffering before it learns
   * what the browser already knew. Capping auto mode up front (480p on
   * slow links, 360p under data-saver) removes that learning period. An
   * explicit saved quality is a student's choice and still wins — it is
   * applied after this and pins the level.
   */
  _applyNetworkCap(hls, levels) {
    try {
      const conn = typeof navigator !== "undefined" ? navigator.connection : null;
      if (!conn || !Array.isArray(levels) || !levels.length) return;
      const type = String(conn.effectiveType || "");
      const cap = conn.saveData ? 360 : type === "2g" || type === "slow-2g" ? 360 : type === "3g" ? 480 : 0;
      if (!cap) return;
      let best = -1;
      levels.forEach((l, i) => {
        if ((l.height || 0) <= cap) best = i;
      });
      if (best >= 0 && best < levels.length - 1) {
        hls.maxAutoLevel = best;
        this._networkCap = cap;
        this.state({ networkCap: cap, note: `Connection-aware quality (up to ${cap}p)` });
      }
    } catch {
      /* the API is a hint; playback never depends on it */
    }
  }

  /* ------------------------------- libraries ------------------------------ */

  _script(src, timeoutMs = 7000) {
    return new Promise((resolve, reject) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const el = document.createElement("script");
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(arg);
      };
      const timer = setTimeout(() => {
        el.remove();
        done(reject, new Error(`Timed out loading ${src}`));
      }, timeoutMs);
      el.src = src;
      el.onload = () => done(resolve);
      el.onerror = () => done(reject, new Error(`Failed to load ${src}`));
      document.head.appendChild(el);
    });
  }

  /**
   * Load an engine library, with a bounded wait.
   *
   * Three sources at a seven-second timeout each meant up to twenty-one seconds
   * of spinner before the player gave up and attached the stream natively. On a
   * slow or filtered connection that is the whole "the video never starts"
   * experience, and it only got worse the more mirrors were added.
   *
   * The same-origin copy is the one we ship, so it is tried first and given a
   * short leash — if our own server cannot deliver a 400 KB file in two and a
   * half seconds, a CDN will not save the page. Mirrors then share one remaining
   * budget rather than each getting a fresh full timeout.
   */
  async _ensureLib(globalName, sources, { sameOriginMs = 2500, mirrorMs = 4000, budgetMs = 9000 } = {}) {
    if (window[globalName]) return window[globalName];
    const deadline = Date.now() + budgetMs;
    for (const src of sources) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const sameOrigin = String(src).startsWith("/");
      const timeout = Math.min(sameOrigin ? sameOriginMs : mirrorMs, remaining);
      try {
        await this._script(src, timeout);
        if (window[globalName]) return window[globalName];
      } catch {
        /* try the next mirror */
      }
    }
    return null;
  }

  _ensureHls() {
    // Same-origin copy first: a network that blocks CDNs must not break playback.
    return this._ensureLib("Hls", [
      "/assets/vendor/hls.min.js",
      "https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js",
      "https://unpkg.com/hls.js@1.5.17/dist/hls.min.js",
    ]);
  }

  _ensureDash() {
    return this._ensureLib("dashjs", [
      "/assets/vendor/dash.all.min.js",
      "https://cdn.jsdelivr.net/npm/dashjs@4.7.4/dist/dash.all.min.js",
    ]);
  }

  /* ------------------------------- transport ------------------------------ */

  /**
   * Call `play()` defensively.
   *
   * It can throw synchronously (older iOS webviews) or return nothing at all in
   * environments without a media pipeline, and `.catch` on that return value
   * used to take the whole player down with a TypeError.
   */
  _playElement() {
    try {
      const result = this.video.play();
      return result && typeof result.then === "function" ? result : Promise.resolve();
    } catch (err) {
      return Promise.reject(err);
    }
  }

  play() {
    if (!this.video || this.destroyed) return Promise.resolve();
    // Pressing play always clears the stopped state. Leaving it set kept the
    // "Paused — press start" pane on top of a video that was already playing,
    // which is what "it will not play again" looked like.
    this._stopped = false;
    this.state({ stopped: false, paused: false });
    // Starting again after a stop: the element may have been left with no
    // source at all (a stop, an engine swap, a failed retry). Recover it rather
    // than letting `play()` reject forever on an empty element.
    if (!this._hasSource()) return this.restart();
    return this._playElement().catch((err) => {
      if (err && err.name === "NotAllowedError") {
        // Autoplay policy: a muted start is better than a black frame.
        this.video.muted = true;
        this.state({ muted: true, note: "Autoplay was blocked — muted" });
        return this._playElement().catch(() => {});
      }
      if (err && err.name === "AbortError") return undefined;
      this.state({ paused: true, note: "" });
      return undefined;
    });
  }

  pause() {
    this.video?.pause();
  }

  toggle() {
    if (!this.video) return;
    if (this.video.paused) return this.play();
    this.pause();
    return Promise.resolve();
  }

  /**
   * "Stop" is a real stop: pause, drop the media pipeline and show a Start
   * affordance. It used to leave the element paused with a stale, expiring
   * signed URL attached, so pressing play again failed with no explanation.
   */
  stop() {
    if (!this.video) return;
    this.video.pause();
    this._stopped = true;
    this.state({ paused: true, playing: false, buffering: false, stopped: true, note: "" });
  }

  /** Is there a usable media source right now? */
  _hasSource() {
    if (!this.video) return false;
    if (this.hls || this.dash) return true;
    const src = this.video.currentSrc || this.video.getAttribute("src") || "";
    return Boolean(src) && src !== "about:blank";
  }

  /** Start a stopped player: reuse the source if it is alive, else re-resolve. */
  async restart() {
    this._stopped = false;
    if (this._hasSource()) {
      this.state({ stopped: false });
      return this.play();
    }
    return this.retry({ reason: "" });
  }

  /**
   * Seek to an absolute position.
   *
   * This is the hot path for the skip buttons and the arrow keys, so it is
   * deliberately cheap: no plan re-resolution, no overlay, no hls.js restart.
   * Seeking a *signed* HLS stream is not free — asking for a byte range far from
   * the buffered window forces the player to fetch a new fragment — so the seek
   * is coalesced: repeated taps land once, at the final position, instead of
   * queueing a fetch per tap.
   */
  seek(seconds) {
    if (!this.video) return;
    // A seek *is* the fix for a stall: clear the watchdog so it does not fire
    // mid-seek and issue a competing load.
    clearTimeout(this._stalledFor);
    this.recovery = Math.max(0, this.recovery - 1);
    const d = Number(this.video.duration);
    if (Number.isFinite(d) && d > 0) {
      this.video.currentTime = clamp(seconds, 0, d - 0.3);
      return;
    }
    // No duration yet (metadata still loading): remember it and apply on
    // `loadedmetadata` rather than dropping the intent on the floor.
    this._pendingSeek = Math.max(0, seconds);
    if (!this._pendingSeekBound) {
      this._pendingSeekBound = true;
      this.video.addEventListener(
        "loadedmetadata",
        () => {
          if (Number.isFinite(this._pendingSeek)) {
            this.video.currentTime = this._pendingSeek;
            this._pendingSeek = undefined;
          }
        },
        { once: true }
      );
    }
  }

  /**
   * Relative seek with a small cooldown.
   *
   * Without it, holding the arrow key issued dozens of seeks per second and each
   * one started a fragment fetch, which is exactly what made skipping feel like
   * lag. The cooldown is short enough to feel instant and long enough for the
   * next fragment to arrive.
   */
  seekBy(delta) {
    if (!this.video) return false;
    const now = Date.now();
    if (this._lastSeekAt && now - this._lastSeekAt < 120) return false;
    this._lastSeekAt = now;
    this.seek(this.video.currentTime + delta);
    return true;
  }

  /* -------------------------------- quality ------------------------------- */

  _applySavedQuality(levels) {
    const wanted = Number(this.prefs.get().quality);
    if (!wanted || wanted < 0) return;
    const match = (levels || []).find((l) => l.height === wanted);
    if (match) this.setQuality(match.height);
  }

  /**
   * The height the student is actually watching right now, or "".
   *
   * A retry asks for a fresh plan, and without this the new plan opens on
   * whichever rung a cold probe picks — so a student watching 720 who hit a dead
   * signature came back at 480, and had to sit through the step-up again. Auto
   * level means the ladder's *current* pick (`loadLevel`), not `currentLevel`,
   * which is -1 while ABR is in charge.
   */
  playingQuality() {
    const h = this.hls;
    if (!h || !Array.isArray(h.levels) || !h.levels.length) return "";
    const i = Number.isInteger(h.currentLevel) && h.currentLevel >= 0 ? h.currentLevel : h.loadLevel;
    const level = h.levels[i] || h.levels[h.loadLevel] || h.levels[0];
    return level && level.height ? String(level.height) : "";
  }

  /** A specific height, or "auto". Honest: it also reports what it did. */
  setQuality(height) {
    const auto = height === "auto" || Number(height) < 0;
    if (this.hls) {
      if (auto) {
        this.hls.currentLevel = -1;
        this.hls.nextLevel = -1;
      } else {
        let best = -1;
        let delta = Infinity;
        (this.hls.levels || []).forEach((l, i) => {
          const d = Math.abs((l.height || 0) - Number(height));
          if (d < delta) {
            delta = d;
            best = i;
          }
        });
        // Cap the level *and* pin it: setting currentLevel alone lets ABR pick
        // a different rendition on the next fragment.
        this.hls.autoLevelEnabled = false;
        this.hls.currentLevel = best;
        this.hls.nextLevel = best;
        this.hls.loadLevel = best;
      }
      this.prefs.set("quality", auto ? -1 : Number(height));
      this.state({ quality: auto ? "auto" : Number(height), autoLevel: auto });
      return;
    }

    if (this.dash && this.dash.getBitrateInfoListFor) {
      const list = this.dash.getBitrateInfoListFor("video") || [];
      if (auto) {
        this.dash.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: true } } } });
        this.prefs.set("quality", -1);
        this.state({ quality: "auto", autoLevel: true });
        return;
      }
      let best = -1;
      let delta = Infinity;
      list.forEach((b, i) => {
        const d = Math.abs((b.height || 0) - Number(height));
        if (d < delta) {
          delta = d;
          best = i;
        }
      });
      this.dash.updateSettings({ streaming: { abr: { autoSwitchBitrate: { video: false } } } });
      if (best >= 0) this.dash.setQualityFor("video", best, true);
      this.prefs.set("quality", Number(height));
      this.state({ quality: Number(height), autoLevel: false });
      return;
    }

    // Native playback has one rendition: say so instead of pretending.
    this.state({ quality: "native", note: "This stream has a single rendition" });
  }

  /* -------------------------------- volume -------------------------------- */

  _applyRelativeVolume() {
    const saved = Number(this.prefs.get().volume);
    if (Number.isFinite(saved) && saved >= 0 && saved <= 1) this.video.volume = saved;
    this.video.muted = this.prefs.get().muted === true;
  }

  setVolume(value) {
    if (!this.video) return;
    const v = clamp(Number(value), 0, 1);
    this.video.volume = v;
    this.video.muted = v === 0;
    this.prefs.set("volume", v);
    this.prefs.set("muted", this.video.muted);
    this.state({ volume: v, muted: this.video.muted });
  }

  toggleMute() {
    if (!this.video) return;
    this.video.muted = !this.video.muted;
    if (!this.video.muted && this.video.volume === 0) this.video.volume = 0.6;
    this.prefs.set("muted", this.video.muted);
    this.state({ muted: this.video.muted, volume: this.video.volume });
  }

  setRate(rate) {
    if (!this.video) return;
    this.video.playbackRate = Number(rate) || 1;
    this.prefs.set("speed", this.video.playbackRate);
    this.state({ rate: this.video.playbackRate });
  }

  /* ------------------------------- recovery ------------------------------- */

  /**
   * Tell the site that this stream is dead on *this* device.
   *
   * `sendBeacon` is used when available because the most important report — "the
   * manifest 403'd" — happens while the page is possibly being navigated away
   * from, and a normal fetch gets cancelled. It is fire-and-forget: a player must
   * never wait on telemetry, and a failed report must never block a retry.
   */
  _report(kind, extra = "") {
    try {
      const folder = (this.plan && (this.plan.folder || folderOf(this.plan.url))) || "";
      const q = `/api/repair?folder=${encodeURIComponent(folder)}&kind=${encodeURIComponent(kind)}${
        extra ? `&detail=${encodeURIComponent(String(extra).slice(0, 160))}` : ""
      }`;
      if (navigator && typeof navigator.sendBeacon === "function") {
        navigator.sendBeacon(q);
        return;
      }
      fetch(q, { method: "GET", keepalive: true, credentials: "omit" }).catch(() => {});
    } catch {
      /* telemetry is never load-bearing */
    }
  }

  /**
   * Re-resolve the stream and resume at the current position.
   *
   * This is the single path that fixes every failure mode: an expired
   * signature, a dead signer host, a stopped player with a stale URL, and a
   * media pipeline that hls.js could not recover. The position is carried over
   * so a retry never costs the student their place in a two-hour lecture.
   *
   * It is also where "the link fell" gets *cured* rather than reported: before
   * asking for a new plan the player tells the site this folder is dead on this
   * device, so the poisoned plan is dropped and the new attempt re-probes instead
   * of being handed the same URL again. Attempts are spaced with a widening
   * backoff, and after the first three the player stops asking for a new plan and
   * re-attaches the best one it already has — a stream that 403'd once usually
   * works again, and re-resolving forever turns one bad minute into a loop.
   */
  async retry({ reason = "", position = null } = {}) {
    if (this.destroyed) return;
    this._clearRevive();
    const at = Number.isFinite(position) ? position : (this.video ? this.video.currentTime : 0);
    this.attempt += 1;
    this.recovery = 0;
    this._stopped = false;
    this.state({
      buffering: true,
      error: "",
      note: "Reconnecting…",
      attempt: this.attempt,
      paused: false,
    });

    // A dead manifest is reported before the retry, so the retry has a chance of
    // being given a *different* plan.
    this._report("manifest", reason);

    const backoff = this._backoff(this.attempt);
    if (backoff > 0) {
      this.state({ note: "Reconnecting…" });
      await new Promise((r) => setTimeout(r, backoff));
      if (this.destroyed) return;
    }

    let plan = null;
    try {
      plan = await this.resolve(this.attempt, this.playingQuality());
    } catch (err) {
      // The resolver itself failed. If a previous plan exists it is still the
      // best thing we have, so fall back to it instead of dead-ending the page.
      if (this.plan && this.plan.url && this.attempt <= 4) {
        this.state({ note: "Using the last known stream…" });
        return this.load(this.plan, { autoplay: true });
      }
      this._fail("Stream unavailable", err.message || "The stream service did not respond.");
      this._scheduleRevive("resolver outage");
      return;
    }
    if (!plan || !plan.playable || !plan.url) {
      // Same reasoning: a resolver that reports "no plan" five times in a row is
      // unlikely to be wrong, but a cached good plan is still playable.
      if (this.plan && this.plan.url && this.attempt <= 4) {
        this.state({ note: "Using the last known stream…" });
        return this.load(this.plan, { autoplay: true });
      }
      this._fail(
        "This class has no video yet",
        (plan && plan.reason) || "The source has not published a playable stream for this lecture."
      );
      this._scheduleRevive("no playable plan yet");
      return;
    }

    try {
      await this.load(plan, { autoplay: true });
      // Resume where the student was. `loadedmetadata` may fire after this for
      // some engines, so the seek is repeated there once metadata exists.
      const resume = () => {
        if (at > 1) {
          try {
            this.video.currentTime = at;
          } catch {
            /* element not ready yet */
          }
        }
        this.video.removeEventListener("loadedmetadata", resume);
      };
      if (this.video.readyState >= 1) resume();
      else this.video.addEventListener("loadedmetadata", resume);
      this.state({ note: reason ? `Reconnected — ${reason}` : "" });
    } catch (err) {
      this._fail("Playback not supported", err.message || "The player could not start.");
      this._scheduleRevive("attach failed");
    }
  }

  /**
   * Gap before the next resolve attempt: 0 s, 2.4 s, 3.8 s, 6.1 s, then 9 s.
   *
   * A signer that is rate limiting us recovers in seconds, and hammering it is
   * what keeps it limited — so the first retry is instant (the common case is a
   * single expired signature, and making the student wait for it is a bug), and
   * only the later ones back off. Kept as a method so a test can flatten it.
   */
  _backoff(attempt) {
    if (attempt <= 1) return 0;
    return Math.min(9000, Math.round(1500 * Math.pow(1.6, attempt - 1)));
  }

  _fail(title, text) {
    this.state({ buffering: false, error: text, errorTitle: title, playing: false });
    this.onError(title, text);
  }

  /**
   * Immortal recovery — the "never error, never buffer forever" promise.
   *
   * Every dead end in this file used to stop at `_fail`: the student got
   * an error screen and a button, and a stream that came back thirty
   * seconds later played for nobody. Now `_fail` is only ever the
   * *announcement*; this timer is the continuation. It re-resolves the
   * plan on a widening clock (5 s, 10 s, 20 s, then every 30 s) for as
   * long as the page is open, and the moment the playhead moves the
   * `playing` handler clears it and resets the count. A student who
   * left the tab open through a signer outage finds the lecture playing
   * when they come back; a student watching sees "Reconnecting…" and
   * then the picture, never a corpse of a player.
   *
   * The guards keep it from becoming its own storm: one timer at a
   * time, never after destroy, never while already playing, and the
   * retry it fires bumps the attempt counter so each try asks the
   * resolver for a *different* signer host instead of the dead one.
   */
  _reviveDelay(count) {
    return Math.min(30000, 5000 * Math.pow(2, Math.max(0, count)));
  }

  _scheduleRevive(reason = "") {
    if (this.destroyed || this._reviveTimer) return;
    if (this.video && !this.video.paused && !this.video.ended && this.video.readyState >= 3) return;
    const delay = this._reviveDelay(this._reviveCount);
    this.state({ note: `Reconnecting automatically — next try in ${Math.round(delay / 1000)}s…` });
    this._reviveTimer = setTimeout(() => {
      this._reviveTimer = null;
      if (this.destroyed) return;
      this._reviveCount += 1;
      this.retry({ reason: reason || "automatic recovery" });
    }, delay);
    if (this._reviveTimer && typeof this._reviveTimer.unref === "function") this._reviveTimer.unref();
  }

  _clearRevive() {
    if (this._reviveTimer) {
      clearTimeout(this._reviveTimer);
      this._reviveTimer = null;
    }
    this._reviveCount = 0;
  }

  /* ------------------------------- teardown ------------------------------- */

  _teardownPlayers() {
    this.native = false;
    if (this.hls) {
      try {
        this.hls.destroy();
      } catch {
        /* ignore */
      }
      this.hls = null;
    }
    if (this.dash) {
      try {
        this.dash.reset();
      } catch {
        /* ignore */
      }
      this.dash = null;
    }
    if (this.video) {
      // Leaving the old source attached is what made a retry resume the *dead*
      // manifest; clear it before the next engine takes over.
      try {
        this.video.removeAttribute("src");
        this.video.load();
      } catch {
        /* ignore */
      }
    }
  }

  /** One-line health, for the admin panel and for tests. */
  health() {
    return {
      engine: this.engine,
      attempt: this.attempt,
      recovery: this.recovery,
      playing: Boolean(this.video && !this.video.paused && !this.video.ended),
      readyState: this.video ? this.video.readyState : 0,
      currentTime: this.video ? Math.round(this.video.currentTime || 0) : 0,
      stalledForMs: this.lastTickAt ? Date.now() - this.lastTickAt : 0,
      heartbeats: this._healthBeats,
      networkCap: this._networkCap || 0,
    };
  }

  destroy() {
    this._clearRevive();
    if (this._healTimer) {
      clearInterval(this._healTimer);
      this._healTimer = null;
    }
    this.destroyed = true;
    clearTimeout(this._stalledFor);
    this._stopHeartbeat();
    this._teardownPlayers();
  }
}

/** The video folder inside a relay URL, for the repair beacon. */
export function folderOf(url) {
  try {
    const u = new URL(String(url || ""), "http://x");
    return u.searchParams.get("videoKey") || u.searchParams.get("folder") || "";
  } catch {
    return "";
  }
}

/** Turn a MediaError code into a sentence a student can act on. */
export function whyElementFailed(code) {
  switch (code) {
    case 1:
      return "Loading the video was interrupted.";
    case 2:
      return "The network dropped while loading the video.";
    case 3:
      return "The video data is damaged — retry to fetch a fresh copy.";
    case 4:
      return "This video format cannot be decoded by this browser. Try Chrome or Safari, or open the source player.";
    default:
      return "This stream could not be opened.";
  }
}

/**
 * Quick-probe an HLS manifest before handing it to hls.js.
 *
 * A stalling first byte is the most common "spinner forever" cause: the signed
 * URL answers 200 but the body never arrives. Probing here means the player can
 * say "resolving a new link" instead of showing a black frame.
 */
export async function probeManifest(url, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: "no-store" });
    if (!res.ok) return { ok: false, status: res.status };
    const text = await res.text();
    return { ok: text.includes("#EXTM3U") || text.includes("<MPD"), status: res.status, bytes: text.length };
  } catch (err) {
    return { ok: false, status: 0, error: err && err.name === "AbortError" ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}
