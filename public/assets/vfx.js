/* =========================================================================
   ArsVibe — WAVE TEN: REAL VFX (home hero only)
   -------------------------------------------------------------------------
   Film-style visual effects, rendered the way game/film engines do it:
   - pre-rendered glow sprites (radial falloff baked once, blitted many)
   - additive blending ("lighter") so sparks and flames actually glow
   - motion trails: the frame fades with destination-out instead of a
     hard clear, so fast particles smear like long-exposure footage
   - real particle physics: gravity, air drag, floor bounce with
     restitution + friction, turbulence sway, flicker
   - a shockwave ring + camera shake + cinematic letterbox bars on the
     burnout, a pointer-tracked lens flare, animated film grain and a
     vignette — the full post-production stack, in one small module.

   Public hook: window.ArsVFX.burst() — ignition.js calls it when the
   burnout fires; if this module is absent, nothing misses it.

   Gated like every wave: lite tier / reduced-motion / hidden tab /
   offscreen hero all stand the engine down, DPR is capped, and the
   whole thing is wrapped so it can never hurt the page.
   ========================================================================= */

(() => {
  try {
    const canvas = document.getElementById("vfxCanvas");
    if (!canvas) return;
    const hero = canvas.parentElement;
    const reduceMotion =
      typeof matchMedia === "function" &&
      matchMedia("(prefers-reduced-motion: reduce)").matches;
    const lite = document.documentElement.dataset.perf === "lite";
    if (reduceMotion || lite) return;

    const ctx = canvas.getContext("2d");
    const DPR = Math.min(2, window.devicePixelRatio || 1);
    let W = 0, H = 0;

    /* ---------- pre-rendered sprites (the "texture atlas") ---------- */
    const makeSprite = (size, stops) => {
      const c = document.createElement("canvas");
      c.width = c.height = size;
      const g = c.getContext("2d");
      const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      for (const [o, col] of stops) grad.addColorStop(o, col);
      g.fillStyle = grad;
      g.fillRect(0, 0, size, size);
      return c;
    };
    const SPR = {
      glow: makeSprite(64, [[0, "rgba(255,240,210,1)"], [0.25, "rgba(255,190,90,0.85)"], [0.6, "rgba(255,120,40,0.28)"], [1, "rgba(255,90,20,0)"]]),
      flame: makeSprite(64, [[0, "rgba(255,250,225,1)"], [0.3, "rgba(255,205,80,0.9)"], [0.65, "rgba(240,110,30,0.45)"], [1, "rgba(200,50,10,0)"]]),
      ember: makeSprite(32, [[0, "rgba(255,230,180,1)"], [0.4, "rgba(255,160,60,0.7)"], [1, "rgba(255,120,30,0)"]]),
    };

    const resize = () => {
      const r = hero.getBoundingClientRect();
      W = Math.max(320, Math.floor(r.width));
      H = Math.max(260, Math.floor(r.height));
      canvas.width = Math.floor(W * DPR);
      canvas.height = Math.floor(H * DPR);
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    };
    resize();
    addEventListener("resize", resize, { passive: true });

    /* ----------------------- particle system ----------------------- */
    const GRAV = 980;           // px/s^2 — real gravity, screen scale
    let sparks = [], flames = [], embers = [], rings = [], debris = [];
    let shake = 0, running = false, raf = 0, lastTs = 0, emberClock = 0;

    const burst = (power = 1) => {
      const cx = W * 0.5, floor = H - 6;
      for (let i = 0; i < 110 * power; i++) {
        const a = -Math.PI / 2 + (Math.random() - 0.5) * 2.1;
        const sp = 240 + Math.random() * 720 * power;
        sparks.push({
          x: cx + (Math.random() - 0.5) * W * 0.3, y: floor,
          vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
          life: 0, max: 0.7 + Math.random() * 1.1,
          w: 1 + Math.random() * 2.2,
        });
      }
      for (let i = 0; i < 46 * power; i++) {
        flames.push({
          x: cx + (Math.random() - 0.5) * W * 0.22, y: floor + 4,
          vx: (Math.random() - 0.5) * 90, vy: -(60 + Math.random() * 190),
          r: 16 + Math.random() * 34, life: 0, max: 0.45 + Math.random() * 0.5,
        });
      }
      // Rubber debris: dark chunks torn off the tyres — they do NOT
      // glow, so they render in the source-over pass, not additive.
      for (let i = 0; i < 30 * power; i++) {
        const a = -Math.PI / 2 + (Math.random() - 0.5) * 2.4;
        const sp = 200 + Math.random() * 520;
        debris.push({
          x: cx + (Math.random() - 0.5) * W * 0.26, y: floor,
          vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
          r: 2 + Math.random() * 4.5, rot: Math.random() * 6.28,
          vr: (Math.random() - 0.5) * 0.4, life: 0, max: 0.9 + Math.random() * 1.2,
        });
      }
      rings.push({ x: cx, y: floor - 4, r: 8, life: 0, max: 0.8 });
      shake = Math.min(16, 10 * power);
      hero.classList.add("fx-burning");
      setTimeout(() => hero.classList.remove("fx-burning"), 3600);
    };
    window.ArsVFX = { burst };

    const step = (ts) => {
      if (!running) return;
      raf = requestAnimationFrame(step);
      const dt = Math.min(0.05, (ts - lastTs) / 1000 || 0.016);
      lastTs = ts;
      const t = ts / 1000;

      // motion trails: fade the last frame instead of clearing it
      ctx.globalCompositeOperation = "destination-out";
      ctx.fillStyle = "rgba(0,0,0,0.16)";
      ctx.fillRect(0, 0, W, H);
      ctx.globalCompositeOperation = "lighter";

      // debris pass (occluding, so before the additive light show)
      ctx.globalCompositeOperation = "source-over";
      const dfloor = H - 4;
      debris = debris.filter((p) => p.life < p.max);
      for (const p of debris) {
        p.life += dt;
        p.vy += GRAV * dt;
        p.x += p.vx * dt; p.y += p.vy * dt; p.rot += p.vr;
        if (p.y > dfloor && p.vy > 0) { p.y = dfloor; p.vy = -p.vy * 0.38; p.vx *= 0.65; p.vr *= 0.6; }
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.globalAlpha = Math.min(1, (1 - p.life / p.max) * 1.8) * 0.85;
        ctx.fillStyle = "#241a12";
        ctx.fillRect(-p.r, -p.r * 0.6, p.r * 2, p.r * 1.2);
        ctx.restore();
      }
      ctx.globalAlpha = 1;

      // camera shake decays like a real rig settling
      if (shake > 0.15) {
        const dx = (Math.random() - 0.5) * shake, dy = (Math.random() - 0.5) * shake;
        hero.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
        shake *= Math.pow(0.02, dt); // fast settle
      } else if (shake !== 0) {
        shake = 0;
        hero.style.transform = "";
      }

      // ambient embers — always a few, drifting up like heat off asphalt
      emberClock += dt;
      if (emberClock > 0.4 && embers.length < 26) {
        emberClock = 0;
        embers.push({
          x: Math.random() * W, y: H + 6,
          vx: (Math.random() - 0.5) * 14, vy: -(16 + Math.random() * 30),
          r: 5 + Math.random() * 9, life: 0, max: 5 + Math.random() * 4,
          ph: Math.random() * 6.28,
        });
      }
      embers = embers.filter((p) => p.life < p.max && p.y > -20);
      for (const p of embers) {
        p.life += dt;
        p.x += p.vx + Math.sin(t * 1.6 + p.ph) * 12 * dt * 3;
        p.y += p.vy * dt;
        const flick = 0.55 + 0.45 * Math.sin(t * 7 + p.ph * 3);
        ctx.globalAlpha = flick * Math.sin(Math.min(1, p.life / p.max) * Math.PI);
        ctx.drawImage(SPR.ember, p.x - p.r, p.y - p.r, p.r * 2, p.r * 2);
      }

      // flames: rise, expand, cool out
      flames = flames.filter((p) => p.life < p.max);
      for (const p of flames) {
        p.life += dt;
        p.vy -= 260 * dt; p.vx *= (1 - 1.6 * dt);
        p.x += p.vx * dt; p.y += p.vy * dt; p.r += 60 * dt;
        const k = 1 - p.life / p.max;
        ctx.globalAlpha = k * 0.85;
        ctx.drawImage(SPR.flame, p.x - p.r, p.y - p.r, p.r * 2, p.r * 2);
      }

      // sparks: streaks along velocity, gravity, floor bounce
      const floor = H - 4;
      sparks = sparks.filter((p) => p.life < p.max);
      for (const p of sparks) {
        p.life += dt;
        p.vy += GRAV * dt;
        const drag = 1 - 0.55 * dt;
        p.vx *= drag; p.vy *= drag;
        p.x += p.vx * dt; p.y += p.vy * dt;
        if (p.y > floor && p.vy > 0) {           // bounce: restitution + friction
          p.y = floor;
          p.vy = -p.vy * 0.42;
          p.vx *= 0.7;
          if (Math.abs(p.vy) < 40) p.vy = 0;
        }
        const k = 1 - p.life / p.max;
        ctx.globalAlpha = Math.min(1, k * 1.6);
        const len = Math.min(26, Math.hypot(p.vx, p.vy) * 0.03);
        const nx = len ? p.vx / (Math.hypot(p.vx, p.vy) || 1) : 0;
        const ny = len ? p.vy / (Math.hypot(p.vx, p.vy) || 1) : 0;
        ctx.strokeStyle = "rgba(255,205,110,0.95)";
        ctx.lineWidth = p.w;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - nx * len, p.y - ny * len);
        ctx.stroke();
        ctx.drawImage(SPR.glow, p.x - 7, p.y - 7, 14, 14);
      }

      // shockwave rings: fast birth, ease-out expansion, thin out
      rings = rings.filter((p) => p.life < p.max);
      for (const p of rings) {
        p.life += dt;
        const k = p.life / p.max;
        p.r = 8 + (1 - Math.pow(1 - k, 3)) * W * 0.42;
        ctx.globalAlpha = (1 - k) * 0.6;
        ctx.strokeStyle = "rgba(255,190,100,1)";
        ctx.lineWidth = 3 * (1 - k) + 0.5;
        ctx.beginPath();
        ctx.ellipse(p.x, p.y, p.r, p.r * 0.26, 0, 0, 6.2832);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    };

    const io = new IntersectionObserver((es) => {
      for (const e of es) {
        if (e.isIntersecting && !document.hidden) {
          if (!running) { running = true; lastTs = performance.now(); raf = requestAnimationFrame(step); }
        } else { running = false; cancelAnimationFrame(raf); }
      }
    }, { threshold: 0.04 });
    io.observe(hero);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) { running = false; cancelAnimationFrame(raf); }
    });

    /* ------------- lens flare that tracks the pointer ------------- */
    const flare = document.getElementById("vfxFlare");
    if (flare && matchMedia("(pointer: fine)").matches) {
      let rafF = 0;
      hero.addEventListener("pointermove", (e) => {
        if (rafF) return;
        rafF = requestAnimationFrame(() => {
          rafF = 0;
          const r = hero.getBoundingClientRect();
          flare.style.transform = `translate(${e.clientX - r.left - 190}px, ${e.clientY - r.top - 190}px)`;
          flare.style.opacity = "1";
        });
      }, { passive: true });
      hero.addEventListener("pointerleave", () => { flare.style.opacity = "0"; });
    }
  } catch { /* REAL VFX is garnish — the page must never notice it fail */ }
})();
