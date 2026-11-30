/* =========================================================================
   ArsVibe — WAVE NINE: IGNITION (home hero only)
   -------------------------------------------------------------------------
   Mechanics · fluid dynamics · robotics · space technology, as garnish:
   - a BMW-style burnout synthesized live with WebAudio (engine rev with
     limiter bounce + tyre screech + exhaust crackle) — no audio file,
     nothing to download, works offline;
   - a tachometer + telemetry strip (velocity / boost / orbit altitude)
     driven by the same RPM timeline as the sound;
   - a fluid smoke canvas: buoyant particles riding a curl-ish flow
     field behind the hero (fluid mechanics, cartoon edition);
   - gears + an orbit ring with a satellite (mechanics / space).

   Sound honesty: browsers refuse loud audio before the first real
   interaction, so the blast is armed on load and fires on the first
   pointer/key touch anywhere — or instantly from the IGNITION button.
   The choice is remembered (localStorage) and the button toggles it.

   Gating, like every wave before: reduced-motion readers get the
   button and no motion spectacle; the lite perf tier skips the canvas;
   everything is wrapped so a failure here can never hurt the page.
   ========================================================================= */

(() => {
  try {
    const btn = document.getElementById("fx9Ignite");
    const needle = document.getElementById("fx9Needle");
    if (!btn || !needle) return; // not the home hero — politely absent

    const $ = (id) => document.getElementById(id);
    const rpmEl = $("fx9Rpm"), velEl = $("fx9Vel"), boostEl = $("fx9Boost"),
      altEl = $("fx9Alt"), modeEl = $("fx9Mode"), labelEl = $("fx9IgniteLabel");

    const reduceMotion =
      typeof matchMedia === "function" &&
      matchMedia("(prefers-reduced-motion: reduce)").matches;
    const lite = document.documentElement.dataset.perf === "lite";

    /* ---------------- persisted sound choice ---------------- */
    const MUTE_KEY = "arsvibe.ignition.muted";
    let muted = false;
    try { muted = localStorage.getItem(MUTE_KEY) === "1"; } catch { muted = false; }
    const paintBtn = () => {
      btn.setAttribute("aria-pressed", muted ? "true" : "false");
      btn.classList.toggle("is-muted", muted);
      if (labelEl) labelEl.textContent = muted ? "IGNITION · Sound Off" : "IGNITION · Burnout Sound";
    };
    paintBtn();

    /* ---------------- the RPM timeline ----------------
       One curve drives the needle, the numbers AND the engine note, so
       eyes and ears always agree. t in seconds, returns rpm 0..7200. */
    const rpmAt = (t) => {
      if (t < 0.45) return 900 + t * 900;                       // idle blip
      if (t < 1.05) return 1300 + (t - 0.45) * 9500;            // launch rev
      if (t < 2.55) {                                           // limiter bounce
        const p = (t - 1.05) / 1.5;
        return 6900 - Math.abs(Math.sin(p * Math.PI * 5)) * 950 - p * 500;
      }
      if (t < 3.1) return 6400 - (t - 2.55) * 2600;             // lift-off
      return Math.max(950, 5000 - (t - 3.1) * 9000);            // settle
    };

    /* ---------------- gauge + telemetry ---------------- */
    let burnStart = -1;
    const setGauge = (rpm, t) => {
      const deg = -118 + Math.min(1, rpm / 7200) * 236;
      needle.setAttribute("transform", `rotate(${deg.toFixed(1)} 60 66)`);
      if (rpmEl) rpmEl.textContent = (rpm / 1000).toFixed(1);
      if (velEl) velEl.textContent = String(Math.round(Math.max(0, (rpm - 900)) * 0.046));
      if (boostEl) boostEl.textContent = (Math.max(0, (rpm - 1200)) / 3400).toFixed(1);
      if (altEl) altEl.textContent = String(408 + Math.round(Math.max(0, rpm - 900) * 0.011));
      if (modeEl) modeEl.textContent = burnStart >= 0 ? (t < 1.05 ? "LAUNCH" : t < 2.55 ? "BURNOUT" : "TRACTION") : "STANDBY";
    };
    setGauge(900, 0);

    /* ---------------- fluid smoke canvas ----------------
       Buoyant particles advected through a cheap curl field:
       angle = sin(x·a + t)·π + cos(y·b − t)·π — good enough to swirl
       like tyre smoke in a crosswind. Burnout mode supercharges the
       emitter; idle mode keeps a lazy wisp so the hero feels alive. */
    let smokeBoost = 0;
    const canvas = $("fx9Smoke");
    if (canvas && !reduceMotion && !lite) {
      const ctx = canvas.getContext("2d");
      const hero = canvas.parentElement;
      let W = 0, H = 0, parts = [], raf = 0, running = false, last = 0;
      const resize = () => {
        const r = hero.getBoundingClientRect();
        W = canvas.width = Math.max(320, Math.floor(r.width));
        H = canvas.height = Math.max(260, Math.floor(r.height));
      };
      resize();
      addEventListener("resize", resize, { passive: true });
      const spawn = (burst) => ({
        x: W * (0.5 + (Math.random() - 0.5) * (burst ? 0.34 : 0.1)),
        y: H - 8 - Math.random() * 26,
        vx: (Math.random() - 0.5) * (burst ? 2.6 : 0.5),
        vy: -(0.6 + Math.random() * (burst ? 2.2 : 0.9)),
        r: (burst ? 10 : 6) + Math.random() * 20,
        a: burst ? 0.32 : 0.16,
        life: 0, max: 140 + Math.random() * 130,
        hue: 28 + Math.random() * 18,
      });
      const step = (now) => {
        if (!running) return;
        raf = requestAnimationFrame(step);
        const t = now / 1000;
        if (now - last < 33) return; // ~30fps is plenty for smoke
        last = now;
        ctx.clearRect(0, 0, W, H);
        const want = smokeBoost > 0.05 ? 110 : 34;
        while (parts.length < want) parts.push(spawn(smokeBoost > 0.05));
        parts = parts.filter((p) => p.life < p.max && p.y > -60);
        for (const p of parts) {
          p.life++;
          const ang = Math.sin(p.x * 0.006 + t * 0.7) * 1.9 + Math.cos(p.y * 0.008 - t * 0.5) * 1.9;
          p.vx += Math.cos(ang) * 0.055 + smokeBoost * Math.sin(t * 9 + p.y * 0.02) * 0.05;
          p.vy += Math.sin(ang) * 0.03 - 0.028; // buoyancy wins, smoke rises
          p.vx *= 0.985; p.vy *= 0.99;
          p.x += p.vx * (1 + smokeBoost); p.y += p.vy * (1 + smokeBoost * 0.6);
          p.r += 0.55 + smokeBoost * 0.8;
          const fade = Math.sin(Math.min(1, p.life / p.max) * Math.PI);
          const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r);
          g.addColorStop(0, `hsla(${p.hue}, 24%, 62%, ${(p.a * fade).toFixed(3)})`);
          g.addColorStop(1, "hsla(30, 20%, 60%, 0)");
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 6.2832); ctx.fill();
        }
        smokeBoost = Math.max(0, smokeBoost - 0.006);
      };
      const io = new IntersectionObserver((es) => {
        for (const e of es) {
          if (e.isIntersecting && !document.hidden) { if (!running) { running = true; raf = requestAnimationFrame(step); } }
          else { running = false; cancelAnimationFrame(raf); }
        }
      }, { threshold: 0.05 });
      io.observe(hero);
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) { running = false; cancelAnimationFrame(raf); }
      });
    }

    /* ---------------- the burnout synth ----------------
       Engine: two detuned saws + a square sub through a lowpass, pitch
       glued to the RPM timeline. Tyres: band-passed noise whose centre
       sweeps up as the wheels spin. Exhaust: crackle bursts on lift.
       A compressor keeps it LOUD without tearing the waveform. */
    let actx = null, burning = false;
    const playBurnout = () => {
      if (muted || burning) return;
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        actx = actx || new AC();
        if (actx.state === "suspended") actx.resume();
        burning = true;
        burnStart = performance.now();
        smokeBoost = 1.6;
        // Wave ten: the same instant gets the full film treatment —
        // sparks, flames, shockwave, camera shake, letterbox bars.
        try { if (window.ArsVFX) window.ArsVFX.burst(1); } catch { /* VFX is optional */ }
        const t0 = actx.currentTime + 0.03;
        const DUR = 3.6;

        const master = actx.createGain(); master.gain.value = 0.92;
        const comp = actx.createDynamicsCompressor();
        comp.threshold.value = -14; comp.ratio.value = 8; comp.attack.value = 0.004; comp.release.value = 0.18;
        master.connect(comp); comp.connect(actx.destination);

        // engine block
        const engGain = actx.createGain(); engGain.gain.value = 0.5;
        const lp = actx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 2.5;
        lp.frequency.setValueAtTime(500, t0);
        const o1 = actx.createOscillator(); o1.type = "sawtooth";
        const o2 = actx.createOscillator(); o2.type = "sawtooth"; o2.detune.value = 14;
        const sub = actx.createOscillator(); sub.type = "square";
        const subGain = actx.createGain(); subGain.gain.value = 0.5;
        o1.connect(lp); o2.connect(lp); sub.connect(subGain); subGain.connect(lp);
        lp.connect(engGain); engGain.connect(master);
        for (let s = 0; s <= DUR * 12; s++) {
          const tt = s / 12, hz = 28 + rpmAt(tt) * 0.021;
          o1.frequency.setValueAtTime(hz, t0 + tt);
          o2.frequency.setValueAtTime(hz * 1.5, t0 + tt);
          sub.frequency.setValueAtTime(hz / 2, t0 + tt);
          lp.frequency.setValueAtTime(320 + rpmAt(tt) * 0.62, t0 + tt);
        }
        engGain.gain.setValueAtTime(0.5, t0);
        engGain.gain.setValueAtTime(0.55, t0 + 2.55);
        engGain.gain.exponentialRampToValueAtTime(0.001, t0 + DUR);
        o1.start(t0); o2.start(t0); sub.start(t0);
        o1.stop(t0 + DUR); o2.stop(t0 + DUR); sub.stop(t0 + DUR);

        // tyre screech
        const nlen = Math.floor(actx.sampleRate * DUR);
        const nbuf = actx.createBuffer(1, nlen, actx.sampleRate);
        const nd = nbuf.getChannelData(0);
        for (let i = 0; i < nlen; i++) nd[i] = Math.random() * 2 - 1;
        const noise = actx.createBufferSource(); noise.buffer = nbuf;
        const bp = actx.createBiquadFilter(); bp.type = "bandpass"; bp.Q.value = 7;
        bp.frequency.setValueAtTime(620, t0);
        bp.frequency.exponentialRampToValueAtTime(2500, t0 + 1.1);
        bp.frequency.setValueAtTime(2500, t0 + 2.5);
        bp.frequency.exponentialRampToValueAtTime(700, t0 + DUR);
        const nGain = actx.createGain();
        nGain.gain.setValueAtTime(0.0001, t0);
        nGain.gain.exponentialRampToValueAtTime(0.34, t0 + 0.65);
        nGain.gain.setValueAtTime(0.34, t0 + 2.5);
        nGain.gain.exponentialRampToValueAtTime(0.001, t0 + DUR);
        noise.connect(bp); bp.connect(nGain); nGain.connect(master);
        noise.start(t0); noise.stop(t0 + DUR);

        // exhaust crackle on lift-off
        for (let i = 0; i < 7; i++) {
          const ct = t0 + 3.12 + i * 0.055 + Math.random() * 0.02;
          const c = actx.createBufferSource(); c.buffer = nbuf;
          const cg = actx.createGain();
          cg.gain.setValueAtTime(0.4 - i * 0.045, ct);
          cg.gain.exponentialRampToValueAtTime(0.001, ct + 0.07);
          const hp = actx.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 900;
          c.connect(hp); hp.connect(cg); cg.connect(master);
          c.start(ct, Math.random() * 2); c.stop(ct + 0.09);
        }

        // gauge chase, frame-synced with the sound
        const chase = () => {
          const t = (performance.now() - burnStart) / 1000;
          if (t <= DUR) { setGauge(rpmAt(t), t); requestAnimationFrame(chase); }
          else { burnStart = -1; burning = false; setGauge(900, 0); }
        };
        requestAnimationFrame(chase);
      } catch { burning = false; burnStart = -1; }
    };

    /* ---------------- arming: first touch = full blast ---------------- */
    let armed = !muted;
    const firstTouch = () => {
      if (!armed) return;
      armed = false;
      playBurnout();
    };
    for (const ev of ["pointerdown", "keydown", "touchstart"]) {
      addEventListener(ev, firstTouch, { passive: true });
    }

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (burning) return;
      muted = !muted;
      try { localStorage.setItem(MUTE_KEY, muted ? "1" : "0"); } catch { /* private mode */ }
      paintBtn();
      armed = !muted;
      if (!muted) playBurnout(); // explicit press = instant blast
    });

    // A silent showroom rev on load, so the cockpit feels alive even
    // before the first touch (needle + telemetry only, no sound).
    if (!reduceMotion) {
      const t0 = performance.now();
      const show = () => {
        const t = (performance.now() - t0) / 1000;
        if (burnStart >= 0) return;
        if (t <= 2.2) { setGauge(900 + Math.sin(Math.min(1, t / 2.2) * Math.PI) * 2600, 99); requestAnimationFrame(show); }
        else setGauge(900, 0);
      };
      requestAnimationFrame(show);
    }
  } catch { /* IGNITION is garnish — the page must never notice it fail */ }
})();
