/* =========================================================================
   ArsVibe — UI enhancements (progressive)
   -------------------------------------------------------------------------
   Everything here is additive: if it fails, the page still works.
   - nav elevation on scroll
   - reveal-on-scroll for content blocks
   - ⌘K / Ctrl-K command palette that searches the batch catalogue
   ========================================================================= */

import { searchBatches } from "./data.js";
import { esc, debounce, getPrefs, setPref } from "./app.js";

const reduceMotion =
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ------------------------------- nav shadow ------------------------------- */

const nav = document.getElementById("nav");
if (nav) {
  const onScroll = () => nav.classList.toggle("scrolled", window.scrollY > 12);
  onScroll();
  window.addEventListener("scroll", onScroll, { passive: true });
}

/* --------------------------- reveal on scroll ----------------------------- */

if (!reduceMotion && typeof IntersectionObserver === "function") {
  const targets = document.querySelectorAll(
    ".section-head, .feature, .cta-banner, .hero-stats, .detail-grid, .card"
  );
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("revealed");
        io.unobserve(entry.target);
      }
    },
    { rootMargin: "0px 0px -8% 0px", threshold: 0.08 }
  );
  targets.forEach((el, i) => {
    // Stagger siblings so a grid cascades in instead of popping at once.
    el.style.setProperty("--reveal-delay", `${Math.min(i % 8, 8) * 40}ms`);
    el.classList.add("reveal");
    io.observe(el);
  });
}

/* --------------------- Ultra FX: spotlight, tilt, ripple --------------------- */
/*
 * Wave-two light effects. The CSS half (AURORA ULTRA FX in
 * arsvibe.css) paints a radial spotlight wherever --mx/--my point;
 * this half only moves those two numbers, adds a whisper of tilt to
 * the home platform cards, and drops a ripple where a button is
 * pressed. All of it is gated: fine pointers only, never on the lite
 * perf tier, never for reduced-motion readers — and every handler is
 * delegated, so lazily-rendered lists get the light for free.
 */
const fxTier = () => document.documentElement.dataset.perf || "ultra";
const fxFine =
  !reduceMotion &&
  typeof matchMedia === "function" &&
  matchMedia("(pointer: fine)").matches;

if (fxFine && typeof requestAnimationFrame === "function") {
  let spotEl = null;
  let spotEv = null;
  let spotTick = false;
  document.addEventListener(
    "pointermove",
    (e) => {
      const el = e.target && e.target.closest ? e.target.closest(".card, .batch-card, .list-row, .platform-card") : null;
      if (!el || fxTier() === "lite") return;
      spotEl = el;
      spotEv = e;
      if (spotTick) return;
      spotTick = true;
      requestAnimationFrame(() => {
        spotTick = false;
        if (!spotEl || !spotEv) return;
        const r = spotEl.getBoundingClientRect();
        spotEl.style.setProperty("--mx", `${(((spotEv.clientX - r.left) / Math.max(1, r.width)) * 100).toFixed(1)}%`);
        spotEl.style.setProperty("--my", `${(((spotEv.clientY - r.top) / Math.max(1, r.height)) * 100).toFixed(1)}%`);
      });
    },
    { passive: true }
  );

  // Tilt: a whisper, not a carnival ride — 4 degrees, platform cards only.
  document.addEventListener(
    "pointermove",
    (e) => {
      const el = e.target && e.target.closest ? e.target.closest(".platform-card") : null;
      if (!el || fxTier() !== "ultra") return;
      const r = el.getBoundingClientRect();
      const rx = (((e.clientY - r.top) / Math.max(1, r.height)) - 0.5) * -4;
      const ry = (((e.clientX - r.left) / Math.max(1, r.width)) - 0.5) * 4;
      el.style.transform = `translateY(-5px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`;
    },
    { passive: true }
  );
  document.addEventListener(
    "pointerout",
    (e) => {
      const el = e.target && e.target.closest ? e.target.closest(".platform-card") : null;
      if (el) el.style.transform = "";
    },
    { passive: true }
  );

  // Ripple where a button is pressed.
  document.addEventListener("pointerdown", (e) => {
    const btn = e.target && e.target.closest ? e.target.closest(".btn") : null;
    if (!btn || fxTier() === "lite") return;
    const r = btn.getBoundingClientRect();
    const d = Math.max(r.width, r.height);
    const dot = document.createElement("span");
    dot.className = "ripple";
    dot.style.width = dot.style.height = `${d}px`;
    dot.style.left = `${e.clientX - r.left - d / 2}px`;
    dot.style.top = `${e.clientY - r.top - d / 2}px`;
    btn.appendChild(dot);
    setTimeout(() => dot.remove(), 700);
  });
}

/* ------------------- Ultra FX wave three: the living cursor ------------------- */
/*
 * The CSS half (AURORA ULTRA FX — WAVE THREE in arsvibe.css) styles
 * three injected elements: an instant aurora dot, a springy trailing
 * ring (grows over interactive things, stamps OPEN over cards) and
 * a page-wide glow that breathes along behind the pointer. This
 * engine only lerps coordinates in one rAF loop. Gates: fine
 * pointer + no reduced-motion (fxFine), never the lite tier, sparks
 * and magnetism are ultra-tier only, and the loop idles the moment
 * the pointer leaves the window. If anything here throws, the
 * native cursor is untouched — html.ultra-cursor-on is added only
 * after every element exists.
 */
if (fxFine && fxTier() !== "lite" && typeof requestAnimationFrame === "function") {
  try {
    const dot = document.createElement("div");
    dot.className = "ultra-cursor-dot";
    dot.setAttribute("aria-hidden", "true");
    const ring = document.createElement("div");
    ring.className = "ultra-cursor-ring";
    ring.setAttribute("aria-hidden", "true");
    ring.innerHTML = "<span>OPEN</span>";
    const glow = document.createElement("div");
    glow.className = "ultra-cursor-glow";
    glow.setAttribute("aria-hidden", "true");
    document.body.append(dot, ring, glow);
    document.documentElement.classList.add("ultra-cursor-on", "ultra-cursor-off");

    let tx = innerWidth / 2, ty = innerHeight / 2;
    let dx = tx, dy = ty, rx = tx, ry = ty, gx = tx, gy = ty;
    let seen = false;
    let lastSpark = 0;
    const loop = () => {
      dx += (tx - dx) * 0.4; dy += (ty - dy) * 0.4;
      rx += (tx - rx) * 0.16; ry += (ty - ry) * 0.16;
      gx += (tx - gx) * 0.055; gy += (ty - gy) * 0.055;
      dot.style.transform = `translate3d(${dx}px, ${dy}px, 0) translate(-50%, -50%)`;
      ring.style.transform = `translate3d(${rx}px, ${ry}px, 0) translate(-50%, -50%)`;
      glow.style.transform = `translate3d(${gx}px, ${gy}px, 0)`;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);

    document.addEventListener("pointermove", (e) => {
      tx = e.clientX; ty = e.clientY;
      if (!seen) { seen = true; dx = rx = gx = tx; dy = ry = gy = ty; }
      document.documentElement.classList.remove("ultra-cursor-off");
      // Spark trail: ultra tier only, throttled, capped, self-cleaning.
      const now = performance.now();
      if (fxTier() === "ultra" && now - lastSpark > 50 && document.querySelectorAll(".ultra-spark").length < 16) {
        lastSpark = now;
        const s = document.createElement("span");
        s.className = "ultra-spark";
        s.style.left = `${tx}px`; s.style.top = `${ty}px`;
        const size = 3 + Math.random() * 3.5;
        s.style.width = s.style.height = `${size.toFixed(1)}px`;
        s.style.setProperty("--sx", `${(Math.random() * 36 - 18).toFixed(0)}px`);
        s.style.setProperty("--sy", `${(-14 - Math.random() * 22).toFixed(0)}px`);
        document.body.appendChild(s);
        setTimeout(() => s.remove(), 760);
      }
      // Magnetism: primary actions lean toward the pointer.
      const mag = e.target && e.target.closest ? e.target.closest(".btn-primary, .cmdk-trigger") : null;
      if (mag && fxTier() === "ultra") {
        const r = mag.getBoundingClientRect();
        const mx = (e.clientX - (r.left + r.width / 2)) * 0.22;
        const my = (e.clientY - (r.top + r.height / 2)) * 0.28;
        mag.style.transform = `translate(${mx.toFixed(1)}px, ${my.toFixed(1)}px)`;
        mag.dataset.magnet = "1";
      }
    }, { passive: true });

    document.addEventListener("pointerover", (e) => {
      if (!e.target || !e.target.closest) return;
      const view = e.target.closest(".batch-card, .platform-card");
      const inter = e.target.closest("a, button, [role='button'], input, select, textarea, label, summary, .tab, .platform-chip");
      ring.classList.toggle("is-view", !!view);
      ring.classList.toggle("is-hover", !view && !!inter);
    }, { passive: true });

    document.addEventListener("pointerout", (e) => {
      const mag = e.target && e.target.closest ? e.target.closest(".btn-primary, .cmdk-trigger") : null;
      if (mag && mag.dataset.magnet) { mag.style.transform = ""; delete mag.dataset.magnet; }
    }, { passive: true });

    document.addEventListener("pointerdown", () => { ring.classList.add("is-down"); dot.classList.add("is-down"); });
    document.addEventListener("pointerup", () => { ring.classList.remove("is-down"); dot.classList.remove("is-down"); });
    document.documentElement.addEventListener("mouseleave", () => document.documentElement.classList.add("ultra-cursor-off"));
    document.documentElement.addEventListener("mouseenter", () => document.documentElement.classList.remove("ultra-cursor-off"));
  } catch { /* the native cursor carries on, unharmed */ }
}

/* ------------------- Ultra FX wave four: choreography JS ------------------- */
/*
 * Count-up statistics, 3D batch-card tilt and hero mouse-parallax.
 * Count-ups run once when a stat scrolls into view and preserve the
 * authored formatting (prefix, commas, decimals, suffix — "14,000+"
 * stays "14,000+"). Tilt is a 3-degree whisper on the ultra tier,
 * matching the platform cards from wave two. Hero parallax only
 * moves two CSS variables on the home hero; the blobs and headline
 * consume them in home-landing.css. All gated by fxFine + tier.
 */
if (fxFine && typeof IntersectionObserver === "function") {
  const statEls = document.querySelectorAll(".nh-stats strong, .hero-stats strong, [data-count]");
  if (statEls.length) {
    const fmt = (v, dec, commas) =>
      commas
        ? v.toLocaleString("en-IN", { minimumFractionDigits: dec, maximumFractionDigits: dec })
        : v.toFixed(dec);
    const cio = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        cio.unobserve(entry.target);
        const el = entry.target;
        const m = String(el.textContent || "").trim().match(/^([^\d]*)([\d,]+(?:\.\d+)?)(.*)$/);
        if (!m) continue;
        const target = parseFloat(m[2].replace(/,/g, ""));
        if (!isFinite(target) || target <= 0) continue;
        const dec = (m[2].split(".")[1] || "").length;
        const commas = m[2].includes(",");
        const t0 = performance.now();
        const dur = 1300;
        const tick = (t) => {
          const k = Math.min(1, (t - t0) / dur);
          const eased = 1 - Math.pow(1 - k, 3);
          el.textContent = `${m[1]}${fmt(target * eased, dec, commas)}${m[3]}`;
          if (k < 1) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }
    }, { threshold: 0.4 });
    statEls.forEach((el) => cio.observe(el));
  }
}

if (fxFine && fxTier() === "ultra" && typeof requestAnimationFrame === "function") {
  // Batch-card tilt: same physics as the platform cards, half the drama.
  document.addEventListener("pointermove", (e) => {
    const el = e.target && e.target.closest ? e.target.closest(".batch-card") : null;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.width < 40) return;
    const rx = (((e.clientY - r.top) / Math.max(1, r.height)) - 0.5) * -3.2;
    const ry = (((e.clientX - r.left) / Math.max(1, r.width)) - 0.5) * 3.2;
    el.style.transform = `translateY(-4px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`;
  }, { passive: true });
  document.addEventListener("pointerout", (e) => {
    const el = e.target && e.target.closest ? e.target.closest(".batch-card") : null;
    if (el) el.style.transform = "";
  }, { passive: true });

  // Hero parallax: blobs drift against the pointer, headline with it.
  const hero = document.querySelector(".nh-hero");
  if (hero) {
    hero.addEventListener("pointermove", (e) => {
      const r = hero.getBoundingClientRect();
      const px = (((e.clientX - r.left) / Math.max(1, r.width)) - 0.5) * 26;
      const py = (((e.clientY - r.top) / Math.max(1, r.height)) - 0.5) * 18;
      hero.style.setProperty("--px", `${px.toFixed(1)}px`);
      hero.style.setProperty("--py", `${py.toFixed(1)}px`);
    }, { passive: true });
    hero.addEventListener("pointerleave", () => {
      hero.style.setProperty("--px", "0px");
      hero.style.setProperty("--py", "0px");
    });
  }
}

/* ------------------- Ultra FX wave five: atmosphere & spectacle ------------------- */
/*
 * A drifting particle field over the aurora (canvas, ~40 motes,
 * DPR-capped, one rAF loop the browser pauses with the tab),
 * starbursts on every click, a decode-scramble the first time a
 * plain headline scrolls into view (structured headlines with
 * child markup are never touched, and the final frame restores
 * the exact authored text), and the kinetic marquee under the
 * home hero. Particles and bursts are ultra-tier only; everything
 * sits behind fxFine like every wave before it.
 */
if (fxFine && fxTier() === "ultra" && typeof requestAnimationFrame === "function") {
  try {
    const canvas = document.createElement("canvas");
    canvas.className = "ultra-particles";
    canvas.setAttribute("aria-hidden", "true");
    document.body.appendChild(canvas);
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const COLORS = ["124,58,237", "228,87,46", "245,158,11", "217,38,50"];
      let W = 0, H = 0, motes = [];
      const seed = () => {
        const count = Math.min(42, Math.floor((W * H) / 45000));
        motes = Array.from({ length: count }, () => ({
          x: Math.random() * W,
          y: Math.random() * H,
          r: 0.6 + Math.random() * 1.7,
          vy: -(0.08 + Math.random() * 0.3),
          ph: Math.random() * Math.PI * 2,
          sp: 0.004 + Math.random() * 0.01,
          c: COLORS[Math.floor(Math.random() * COLORS.length)],
          a: 0.25 + Math.random() * 0.45,
        }));
      };
      const fit = () => {
        const dpr = Math.min(1.5, window.devicePixelRatio || 1);
        W = innerWidth; H = innerHeight;
        canvas.width = Math.floor(W * dpr); canvas.height = Math.floor(H * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        seed();
      };
      fit();
      window.addEventListener("resize", fit, { passive: true });
      const drift = () => {
        ctx.clearRect(0, 0, W, H);
        for (const m of motes) {
          m.ph += m.sp;
          m.y += m.vy;
          m.x += Math.sin(m.ph) * 0.22;
          if (m.y < -6) { m.y = H + 6; m.x = Math.random() * W; }
          const tw = 0.7 + Math.sin(m.ph * 2) * 0.3;
          ctx.beginPath();
          ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(${m.c}, ${(m.a * tw).toFixed(3)})`;
          ctx.fill();
        }
        requestAnimationFrame(drift);
      };
      requestAnimationFrame(drift);
    }
  } catch { /* still air is fine too */ }

  // Starburst wherever the pointer lands.
  document.addEventListener("pointerdown", (e) => {
    for (let i = 0; i < 7; i++) {
      const s = document.createElement("span");
      s.className = "ultra-burst";
      const ang = (Math.PI * 2 * i) / 7 + Math.random() * 0.5;
      const dist = 26 + Math.random() * 30;
      s.style.left = `${e.clientX}px`; s.style.top = `${e.clientY}px`;
      const size = 3 + Math.random() * 4;
      s.style.width = s.style.height = `${size.toFixed(1)}px`;
      s.style.setProperty("--bx", `${(Math.cos(ang) * dist).toFixed(0)}px`);
      s.style.setProperty("--by", `${(Math.sin(ang) * dist).toFixed(0)}px`);
      document.body.appendChild(s);
      setTimeout(() => s.remove(), 680);
    }
  });
}

if (fxFine && typeof IntersectionObserver === "function") {
  // Headline decode: glyphs resolve left-to-right into the real title.
  const GLYPHS = "!<>-_\\/[]{}=+*^?#%@";
  const heads = document.querySelectorAll("h1:not(.nh-title)");
  if (heads.length) {
    const hio = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        hio.unobserve(entry.target);
        const el = entry.target;
        if (el.children.length) continue;
        const original = (el.textContent || "").trim();
        if (original.length < 3 || original.length > 90 || el.dataset.fx5Done) continue;
        el.dataset.fx5Done = "1";
        el.classList.add("fx5-scrambling");
        let frame = 0;
        const timer = setInterval(() => {
          frame += 1;
          const solved = Math.floor(frame / 2);
          let out = original.slice(0, solved);
          for (let i = solved; i < original.length; i++) {
            out += original[i] === " " ? " " : GLYPHS[Math.floor(Math.random() * GLYPHS.length)];
          }
          el.textContent = out;
          if (solved >= original.length) {
            clearInterval(timer);
            el.textContent = original;
            el.classList.remove("fx5-scrambling");
          }
        }, 28);
      }
    }, { threshold: 0.35 });
    heads.forEach((el) => hio.observe(el));
  }

  // Kinetic marquee under the home hero (landing only, built once).
  const hero = document.querySelector(".nh-hero");
  if (hero && !document.querySelector(".ultra-marquee")) {
    const items = ["Physics Wallah", "14,592 batches unlocked", "Allen", "Next Toppers", "Vidyakul", "Selection Way", "Lectures · Notes · DPPs", "Free forever — ₹0", "No sign-up"];
    const group = items.map((t) => `<span><b>${t}</b></span><i>✦</i>`).join("");
    const strip = document.createElement("div");
    strip.className = "ultra-marquee";
    strip.setAttribute("aria-hidden", "true");
    strip.innerHTML = `<div class="ultra-marquee-track">${group}${group}</div>`;
    hero.after(strip);
  }
}

/* ------------------- Ultra FX wave six: Cursor Ultra Pro ------------------- */
/*
 * A physics layer over the wave-three cursor. Runs only if that
 * engine armed (html.ultra-cursor-on + the ring exists), then:
 * comet stretch — the dot elongates along its velocity vector;
 * a ten-link spring trail (ultra tier, DOM spans chasing the dot
 * link-to-link); element morphing — the ring leaves the pointer
 * and wraps the hovered control's real bounds, radius included,
 * stamps PLAY over the video player, and hides inside text
 * fields; plus the scroll-progress ring on the back-to-top
 * button. Its rAF loop registers after wave three's, so its
 * transform wins the frame; the dot and glow stay wave three's.
 */
if (fxFine && document.documentElement.classList.contains("ultra-cursor-on")) {
  try {
    const dot = document.querySelector(".ultra-cursor-dot");
    const ring = document.querySelector(".ultra-cursor-ring");
    const label = ring ? ring.querySelector("span") : null;
    if (dot && ring) {
      const ultra = fxTier() === "ultra";
      const links = [];
      if (ultra) {
        for (let i = 0; i < 10; i++) {
          const n = document.createElement("span");
          n.className = "ultra-cursor-trail";
          const size = 7 - i * 0.55;
          n.style.width = n.style.height = `${size.toFixed(1)}px`;
          n.style.opacity = `${(0.5 - i * 0.048).toFixed(2)}`;
          document.body.appendChild(n);
          links.push({ el: n, x: innerWidth / 2, y: innerHeight / 2 });
        }
      }
      let mx = innerWidth / 2, my = innerHeight / 2;
      let px = mx, py = my, gx2 = mx, gy2 = my;
      let angle = 0, morphEl = null;
      document.addEventListener("pointermove", (e) => { mx = e.clientX; my = e.clientY; }, { passive: true });
      document.addEventListener("pointerover", (e) => {
        if (!e.target || !e.target.closest) return;
        const field = e.target.closest("input, textarea, select, [contenteditable='true']");
        dot.classList.toggle("is-hidden", !!field);
        ring.classList.toggle("is-hidden", !!field);
        if (field) { morphEl = null; ring.classList.remove("is-morph", "is-play"); return; }
        const play = e.target.closest(".player-wrap");
        ring.classList.toggle("is-play", !!play);
        if (label) label.textContent = play ? "PLAY" : "OPEN";
        const m = play ? null : e.target.closest("button, .btn, .tab, .platform-chip, .icon-btn, .side-link, .cmdk-trigger, .accent-dot");
        morphEl = m || null;
        ring.classList.toggle("is-morph", !!morphEl);
        if (!morphEl) { ring.style.width = ""; ring.style.height = ""; ring.style.borderRadius = ""; }
      }, { passive: true });

      const loop6 = () => {
        const vx = mx - px, vy = my - py;
        const speed = Math.hypot(vx, vy);
        if (speed > 0.6) angle = Math.atan2(vy, vx);
        px += vx * 0.45; py += vy * 0.45;
        const stretch = Math.min(0.85, speed / 55);
        dot.style.transform = `translate3d(${px}px, ${py}px, 0) translate(-50%, -50%) rotate(${angle}rad) scaleX(${(1 + stretch).toFixed(2)}) scaleY(${(1 - stretch * 0.35).toFixed(2)})`;
        // Trail links chase link-to-link behind the dot.
        let tx2 = px, ty2 = py;
        for (const l of links) {
          l.x += (tx2 - l.x) * 0.42; l.y += (ty2 - l.y) * 0.42;
          l.el.style.transform = `translate3d(${l.x}px, ${l.y}px, 0) translate(-50%, -50%)`;
          tx2 = l.x; ty2 = l.y;
        }
        // Ring: morph centre when wrapped on a control, else the pointer.
        let cx = mx, cy = my, k = 0.2;
        if (morphEl && document.contains(morphEl)) {
          const r = morphEl.getBoundingClientRect();
          cx = r.left + r.width / 2; cy = r.top + r.height / 2; k = 0.32;
          ring.style.width = `${(r.width + 10).toFixed(0)}px`;
          ring.style.height = `${(r.height + 10).toFixed(0)}px`;
          ring.style.borderRadius = getComputedStyle(morphEl).borderRadius || "14px";
        }
        gx2 += (cx - gx2) * k; gy2 += (cy - gy2) * k;
        const ringStretch = !morphEl && !ring.classList.contains("is-view") && !ring.classList.contains("is-play")
          ? ` rotate(${angle}rad) scaleX(${(1 + stretch * 0.5).toFixed(2)}) scaleY(${(1 - stretch * 0.2).toFixed(2)})` : "";
        ring.style.transform = `translate3d(${gx2}px, ${gy2}px, 0) translate(-50%, -50%)${ringStretch}`;
        requestAnimationFrame(loop6);
      };
      requestAnimationFrame(loop6);
    }
  } catch { /* wave three's cursor carries on */ }

  // Scroll-progress ring on the back-to-top button. The button is
  // built later in this file, so it is looked up per scroll frame.
  let tick6 = false;
  window.addEventListener("scroll", () => {
    if (tick6) return;
    tick6 = true;
    requestAnimationFrame(() => {
      tick6 = false;
      const el = document.querySelector(".to-top");
      if (!el) return;
      const max = document.documentElement.scrollHeight - innerHeight;
      el.style.setProperty("--sp", max > 0 ? Math.min(1, scrollY / max).toFixed(3) : "0");
    });
  }, { passive: true });
}

/* ------------------- Ultra FX wave fourteen: CURSOR APEX ------------------- */
/*
 * The cursor grows from a pointer into an instrument:
 * - a comet ribbon on its own canvas: the pointer's recent path drawn
 *   as a tapering, additive stroke that smears out with the same
 *   destination-out fade the VFX engine uses (ultra tier only);
 * - context labels with judgement: PLAY over anything that leads to
 *   the player, READ over PDFs, SOLVE over DPPs, OPEN over cards,
 *   GO over primary actions — the ring reads the room so the reader
 *   does not have to;
 * - click bursts: a shock pulse + eight sparks with real directions;
 * - idle satellites: two motes that start orbiting the ring after
 *   2.2s of stillness, like a machine waiting politely;
 * - speed hue: the faster the hand, the hotter the ring burns
 *   (--ah slides the border/dot from ember to violet-white).
 * Runs only on top of a living wave-three cursor; every piece is
 * pooled/capped and the whole block is try-wrapped.
 */
if (fxFine && fxTier() !== "lite" && document.documentElement.classList.contains("ultra-cursor-on")) {
  try {
    const ring = document.querySelector(".ultra-cursor-ring");
    const dot = document.querySelector(".ultra-cursor-dot");
    const label = ring ? ring.querySelector("span") : null;
    if (ring && dot && label) {
      const ultra = fxTier() === "ultra";
      let mx = innerWidth / 2, my = innerHeight / 2, lastMove = performance.now();
      let px = mx, py = my;

      // Idle satellites, injected into the ring.
      for (const cls of ["apex-sat-a", "apex-sat-b"]) {
        const i = document.createElement("i");
        i.className = `apex-sat ${cls}`;
        i.setAttribute("aria-hidden", "true");
        ring.appendChild(i);
      }

      // Context labels: the ring reads the room.
      const labelFor = (t) => {
        if (!t || !t.closest) return "";
        const tagged = t.closest("[data-cursor]");
        if (tagged) return String(tagged.dataset.cursor || "").slice(0, 8).toUpperCase();
        if (t.closest(".player-wrap, a[href*='watch'], a[href*='lecture']")) return "PLAY";
        if (t.closest("a[href*='dpp'], a[href*='DPP']")) return "SOLVE";
        if (t.closest("a[href$='.pdf'], a[href*='.pdf?'], a[href*='/pdf']")) return "READ";
        if (t.closest(".platform-card, .batch-card, .nh-batch")) return "OPEN";
        if (t.closest(".btn-primary")) return "GO";
        return "";
      };
      document.addEventListener("pointerover", (e) => {
        const word = labelFor(e.target);
        ring.classList.toggle("is-apex", !!word);
        if (word) label.textContent = word;
        else if (!ring.classList.contains("is-play")) label.textContent = "OPEN";
      }, { passive: true });

      // Click bursts: pulse ring + spark fan, pooled by self-removal.
      document.addEventListener("pointerdown", (e) => {
        if (!ultra) return;
        const pulse = document.createElement("span");
        pulse.className = "apex-pulse";
        pulse.style.left = `${e.clientX}px`; pulse.style.top = `${e.clientY}px`;
        document.body.appendChild(pulse);
        setTimeout(() => pulse.remove(), 620);
        for (let i = 0; i < 8; i++) {
          const sp = document.createElement("span");
          sp.className = "apex-spark-p";
          const a = (i / 8) * Math.PI * 2 + Math.random() * 0.5;
          const d = 26 + Math.random() * 30;
          sp.style.left = `${e.clientX}px`; sp.style.top = `${e.clientY}px`;
          sp.style.setProperty("--dx", `${(Math.cos(a) * d).toFixed(0)}px`);
          sp.style.setProperty("--dy", `${(Math.sin(a) * d).toFixed(0)}px`);
          document.body.appendChild(sp);
          setTimeout(() => sp.remove(), 560);
        }
      }, { passive: true });

      // Magnetism for every real button, not just the primary ones.
      document.addEventListener("pointermove", (e) => {
        mx = e.clientX; my = e.clientY; lastMove = performance.now();
        ring.classList.remove("is-idle");
        if (!ultra || !e.target || !e.target.closest) return;
        const mag = e.target.closest(".btn, .platform-chip, .tab, .icon-btn");
        if (mag && !mag.dataset.magnet) {
          const r = mag.getBoundingClientRect();
          mag.style.transform = `translate(${((e.clientX - (r.left + r.width / 2)) * 0.14).toFixed(1)}px, ${((e.clientY - (r.top + r.height / 2)) * 0.18).toFixed(1)}px)`;
          mag.dataset.magnet = "1";
        }
      }, { passive: true });
      document.addEventListener("pointerout", (e) => {
        const mag = e.target && e.target.closest ? e.target.closest(".btn, .platform-chip, .tab, .icon-btn") : null;
        if (mag && mag.dataset.magnet) { mag.style.transform = ""; delete mag.dataset.magnet; }
      }, { passive: true });

      // Comet ribbon canvas + speed hue, one shared loop.
      const cv = document.createElement("canvas");
      cv.className = "apex-ribbon";
      cv.setAttribute("aria-hidden", "true");
      document.body.appendChild(cv);
      const cx2 = cv.getContext("2d");
      let W = 0, H = 0;
      const sizeCanvas = () => {
        W = cv.width = innerWidth; H = cv.height = innerHeight;
      };
      sizeCanvas();
      addEventListener("resize", sizeCanvas, { passive: true });
      const path = [];
      const loopA = () => {
        requestAnimationFrame(loopA);
        const vx = mx - px, vy = my - py;
        const speed = Math.hypot(vx, vy);
        px += vx * 0.5; py += vy * 0.5;
        // Speed hue: ember (24) at rest -> violet-white (275) at pace.
        const hue = Math.round(24 + Math.min(1, speed / 46) * 251);
        ring.style.setProperty("--ah", hue);
        dot.style.setProperty("--ah", hue);
        if (performance.now() - lastMove > 2200) ring.classList.add("is-idle");
        if (!ultra) return;
        path.push({ x: px, y: py });
        if (path.length > 22) path.shift();
        cx2.globalCompositeOperation = "destination-out";
        cx2.fillStyle = "rgba(0,0,0,0.22)";
        cx2.fillRect(0, 0, W, H);
        if (path.length > 2 && speed > 1.2) {
          cx2.globalCompositeOperation = "lighter";
          cx2.lineCap = "round"; cx2.lineJoin = "round";
          for (let i = 1; i < path.length; i++) {
            const k = i / path.length;
            cx2.strokeStyle = `hsla(${hue}, 95%, ${55 + k * 18}%, ${(k * 0.5).toFixed(2)})`;
            cx2.lineWidth = Math.max(0.4, k * (2.4 + Math.min(6, speed * 0.1)));
            cx2.beginPath();
            cx2.moveTo(path[i - 1].x, path[i - 1].y);
            cx2.lineTo(path[i].x, path[i].y);
            cx2.stroke();
          }
        }
        cx2.globalCompositeOperation = "source-over";
      };
      requestAnimationFrame(loopA);
    }
  } catch { /* waves three and six carry the cursor on */ }
}

/* ------------------- Ultra FX wave fifteen: CURSOR APEX II + UI life ------------------- */
/*
 * Second apex movement, still riding the wave-three engine:
 * - text beam: over prose the ring folds into a slim I-beam, the
 *   cursor admitting "this is for reading, not clicking";
 * - charge-on-hold: press and hold and the ring fills like a
 *   capacitor (--charge via a rAF ramp); release past 60% and the
 *   click burst goes mega;
 * - speed embers: fast hands shed falling embers off the pointer;
 * - scroll state: while the page scrolls the ring cinches down,
 *   and a double-click answers with twin pulses.
 * The UI half is pure CSS (wave fifteen in arsvibe.css): card sheen
 * sweeps, a nav that compacts as you scroll, and underlines that
 * grow instead of appearing. Gated exactly like wave fourteen.
 */
if (fxFine && fxTier() !== "lite" && document.documentElement.classList.contains("ultra-cursor-on")) {
  try {
    const ring = document.querySelector(".ultra-cursor-ring");
    if (ring) {
      const ultra = fxTier() === "ultra";
      const charge = document.createElement("i");
      charge.className = "apex-charge";
      charge.setAttribute("aria-hidden", "true");
      ring.appendChild(charge);

      // Text beam over prose, never over controls.
      document.addEventListener("pointerover", (e) => {
        if (!e.target || !e.target.closest) return;
        const inter = e.target.closest("a, button, [role='button'], input, select, textarea, label, summary, .tab, .platform-chip, .ultra-cursor-ring");
        const prose = !inter && e.target.closest("p, h1, h2, h3, h4, li, td, blockquote, .platform-tag, .dim");
        ring.classList.toggle("is-text", !!prose);
      }, { passive: true });

      // Charge-on-hold, with a mega release.
      let holdAt = 0, holdRaf = 0;
      const holdStep = () => {
        const k = Math.min(1, (performance.now() - holdAt) / 650);
        charge.style.transform = `scale(${k.toFixed(2)})`;
        ring.style.setProperty("--charge", k.toFixed(2));
        if (k < 1) holdRaf = requestAnimationFrame(holdStep);
      };
      document.addEventListener("pointerdown", (e) => {
        ring.classList.add("is-charging");
        holdAt = performance.now();
        cancelAnimationFrame(holdRaf);
        holdRaf = requestAnimationFrame(holdStep);
        ring.dataset.holdX = e.clientX; ring.dataset.holdY = e.clientY;
      });
      document.addEventListener("pointerup", () => {
        cancelAnimationFrame(holdRaf);
        const k = Number(ring.style.getPropertyValue("--charge") || 0);
        ring.classList.remove("is-charging");
        charge.style.transform = "scale(0)";
        ring.style.setProperty("--charge", "0");
        if (ultra && k > 0.6 && ring.dataset.holdX) {
          const pulse = document.createElement("span");
          pulse.className = "apex-pulse mega";
          pulse.style.left = `${ring.dataset.holdX}px`; pulse.style.top = `${ring.dataset.holdY}px`;
          document.body.appendChild(pulse);
          setTimeout(() => pulse.remove(), 800);
        }
      });

      // Speed embers + scroll cinch + twin pulses.
      let lx = 0, ly = 0, lastEmber = 0, scrollTimer = 0;
      document.addEventListener("pointermove", (e) => {
        const speed = Math.hypot(e.clientX - lx, e.clientY - ly);
        lx = e.clientX; ly = e.clientY;
        const now = performance.now();
        if (ultra && speed > 26 && now - lastEmber > 46 && document.querySelectorAll(".apex-ember").length < 14) {
          lastEmber = now;
          const em = document.createElement("span");
          em.className = "apex-ember";
          em.style.left = `${e.clientX}px`; em.style.top = `${e.clientY}px`;
          em.style.setProperty("--dx", `${(Math.random() * 30 - 15).toFixed(0)}px`);
          document.body.appendChild(em);
          setTimeout(() => em.remove(), 720);
        }
      }, { passive: true });
      addEventListener("scroll", () => {
        ring.classList.add("is-scrolling");
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => ring.classList.remove("is-scrolling"), 150);
      }, { passive: true });
      document.addEventListener("dblclick", (e) => {
        if (!ultra) return;
        for (let i = 0; i < 2; i++) {
          const pulse = document.createElement("span");
          pulse.className = "apex-pulse";
          pulse.style.left = `${e.clientX}px`; pulse.style.top = `${e.clientY}px`;
          pulse.style.animationDelay = `${i * 110}ms`;
          document.body.appendChild(pulse);
          setTimeout(() => pulse.remove(), 900);
        }
      });
    }
  } catch { /* waves three, six and fourteen carry the cursor on */ }
}

/* ------------------- Ultra FX wave seven: dock & depth ------------------- */
/*
 * The sidebar becomes a macOS-style dock: links swell and lean as
 * the pointer passes over the rail, easing back when it leaves —
 * distance falloff computed per link from the pointer's Y. Batch
 * thumbnails gain inner parallax: while wave four tilts the card
 * in 3D, the photograph inside drifts the opposite way on
 * --imgx/--imgy, so the card reads as a window with depth. Both
 * are ultra-tier, fine-pointer only, fully delegated.
 */
if (fxFine && fxTier() === "ultra") {
  document.addEventListener("pointermove", (e) => {
    const nav = e.target && e.target.closest ? e.target.closest(".side-nav") : null;
    if (nav) {
      nav.querySelectorAll(".side-link").forEach((link) => {
        const r = link.getBoundingClientRect();
        const d = Math.abs(e.clientY - (r.top + r.height / 2));
        const s = Math.max(0, 1 - d / 95);
        link.style.transform = `translateX(${(s * 4).toFixed(1)}px) scale(${(1 + s * 0.055).toFixed(3)})`;
      });
    }
    const card = e.target && e.target.closest ? e.target.closest(".batch-card") : null;
    if (card) {
      const r = card.getBoundingClientRect();
      if (r.width > 40) {
        card.style.setProperty("--imgx", `${(((e.clientX - r.left) / r.width - 0.5) * -11).toFixed(1)}px`);
        card.style.setProperty("--imgy", `${(((e.clientY - r.top) / Math.max(1, r.height) - 0.5) * -7).toFixed(1)}px`);
      }
    }
  }, { passive: true });
  document.addEventListener("pointerout", (e) => {
    const nav = e.target && e.target.closest ? e.target.closest(".side-nav") : null;
    if (nav && !(e.relatedTarget && nav.contains(e.relatedTarget))) {
      nav.querySelectorAll(".side-link").forEach((link) => { link.style.transform = ""; });
    }
    const card = e.target && e.target.closest ? e.target.closest(".batch-card") : null;
    if (card) { card.style.setProperty("--imgx", "0px"); card.style.setProperty("--imgy", "0px"); }
  }, { passive: true });
}

/* ------------------- Ultra FX wave eight: cinema & kinetic type ------------------- */
/*
 * Word-rise headlines: plain-text section titles are wrapped
 * word-by-word (authored words only, exact text preserved) and
 * rise out of overflow masks with a 55ms stagger when they first
 * reveal. Meteors streak the aurora on a loose 6–13s schedule —
 * ultra tier only, never while the tab is hidden, each one
 * self-cleaning. Floating glass chips join the home hero and ride
 * the wave-four parallax variables in the opposite phase. If the
 * perf tier is lite, this whole wave politely does not exist.
 */
if (!reduceMotion && typeof IntersectionObserver === "function" && fxTier() !== "lite") {
  const titles = document.querySelectorAll(".section-head h2");
  titles.forEach((h) => {
    if (h.children.length) return;
    const words = (h.textContent || "").trim().split(/\s+/).filter(Boolean);
    if (words.length < 2 || words.length > 14) return;
    h.textContent = "";
    words.forEach((w, i) => {
      const mask = document.createElement("span");
      mask.className = "fx8-word";
      const inner = document.createElement("span");
      inner.className = "fx8-word-in";
      inner.style.setProperty("--d", i);
      inner.textContent = w;
      mask.appendChild(inner);
      h.appendChild(mask);
      h.appendChild(document.createTextNode(" "));
    });
  });
  const wio = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("fx8-in");
      wio.unobserve(entry.target);
    }
  }, { threshold: 0.3 });
  titles.forEach((h) => { if (h.querySelector(".fx8-word")) wio.observe(h); });
}

if (fxFine && fxTier() === "ultra") {
  const meteor = () => {
    if (!document.hidden) {
      const m = document.createElement("span");
      m.className = "ultra-meteor";
      m.style.left = `${15 + Math.random() * 70}vw`;
      m.style.top = `${-4 + Math.random() * 20}vh`;
      document.body.appendChild(m);
      setTimeout(() => m.remove(), 1250);
    }
    setTimeout(meteor, 6000 + Math.random() * 7000);
  };
  setTimeout(meteor, 3500);

  // Floating glass chips on the home hero.
  const hero = document.querySelector(".nh-hero");
  if (hero && !hero.querySelector(".ultra-chip")) {
    [["₹0 · Free forever", 1], ["14,592 batches unlocked", 2], ["No sign-up · Ever", 3]].forEach(([text, n]) => {
      const chip = document.createElement("span");
      chip.className = `ultra-chip ultra-chip-${n}`;
      chip.setAttribute("aria-hidden", "true");
      chip.textContent = text;
      hero.appendChild(chip);
    });
  }
}

/* ----------------------------- command palette ---------------------------- */

/**
 * A search-first overlay: ⌘K anywhere, type three characters, open a batch.
 * This is the "advanced UI" that saves the most time — the site has 14k batches
 * and the header search only lives on the home page.
 */
function mountPalette() {
  if (document.getElementById("cmdk")) return;

  const root = document.createElement("div");
  root.id = "cmdk";
  root.className = "cmdk-backdrop";
  root.hidden = true;
  root.innerHTML = `
    <div class="cmdk" role="dialog" aria-modal="true" aria-label="Search batches">
      <div class="cmdk-input">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
        <input id="cmdkField" type="text" placeholder="Search 14,000+ batches…" autocomplete="off" spellcheck="false" />
        <kbd>esc</kbd>
      </div>
      <div class="cmdk-list" id="cmdkList" role="listbox" aria-label="Matching batches"></div>
      <p class="sr-only" id="cmdkStatus" role="status" aria-live="polite"></p>
      <div class="cmdk-foot">
        <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
        <span><kbd>↵</kbd> open</span>
        <span class="dim">Live catalogue search</span>
      </div>
    </div>`;
  document.body.appendChild(root);

  const field = root.querySelector("#cmdkField");
  const list = root.querySelector("#cmdkList");
  const status = root.querySelector("#cmdkStatus");
  let results = [];
  let active = 0;

  /* `aria-modal` is a promise: focus must be trapped inside the dialog while it
     is open, and handed back to whatever opened it when it closes. Without
     this, tabbing from the search field walks the page behind the overlay —
     visible to a keyboard user as a cursor moving over a blocked screen. */
  let returnFocus = null;

  const open = () => {
    returnFocus = document.activeElement;
    root.hidden = false;
    field.value = "";
    field.focus();
    paint([]);
  };

  const close = () => {
    if (root.hidden) return;
    root.hidden = true;
    const back = returnFocus;
    returnFocus = null;
    // Only return focus if the caller is still a real element on the page.
    if (back && typeof back.focus === "function" && document.contains(back)) back.focus();
  };

  // Keep Tab inside the dialog. The list is links, the foot is hints, so the
  // only reliably focusable stops are the field and the items.
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Tab" || root.hidden) return;
    const stops = [field, ...list.querySelectorAll(".cmdk-item")];
    if (!stops.length) return;
    const first = stops[0];
    const last = stops[stops.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  function paint(items) {
    results = items;
    active = 0;
    if (!items.length) {
      list.innerHTML = `<div class="cmdk-empty tiny dim">Keep typing to search the live catalogue…</div>`;
      if (status) status.textContent = "";
      return;
    }
    if (status) {
      status.textContent = `${items.length} batch${items.length === 1 ? "" : "es"} match`;
    }
    list.innerHTML = items
      .slice(0, 8)
      .map(
        (b, i) => `
        <a class="cmdk-item${i === 0 ? " on" : ""}" role="option" aria-selected="${i === 0}" href="/batch.html?id=${encodeURIComponent(b.id)}" data-i="${i}">
          ${b.image ? `<img src="${esc(b.image)}" alt="" loading="lazy" onerror="this.remove()" />` : `<span class="cmdk-ph"></span>`}
          <span class="grow truncate">${esc(b.name)}</span>
          <span class="pill">${esc(b.language || "PW")}</span>
        </a>`
      )
      .join("");
  }

  function highlight(next) {
    if (!results.length) return;
    active = (next + results.length) % results.length;
    list.querySelectorAll(".cmdk-item").forEach((el, i) => {
      el.classList.toggle("on", i === active);
      el.setAttribute("aria-selected", String(i === active));
    });
    list.querySelectorAll(".cmdk-item")[active]?.scrollIntoView({ block: "nearest" });
  }

  const run = debounce(async (term) => {
    if (!term || term.trim().length < 2) return paint([]);
    list.innerHTML = `<div class="cmdk-empty tiny dim">Searching…</div>`;
    try {
      const out = await searchBatches(term.trim());
      paint((out && out.batches) || []);
    } catch {
      list.innerHTML = `<div class="cmdk-empty tiny dim">Search failed — open the batches page instead.</div>`;
    }
  }, 220);

  field.addEventListener("input", () => run(field.value));
  field.addEventListener("keydown", (e) => {
    if (e.key === "Escape") return close();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      highlight(active + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      highlight(active - 1);
    } else if (e.key === "Enter") {
      const hit = results[active];
      if (hit) {
        e.preventDefault();
        window.location.assign(`/batch.html?id=${encodeURIComponent(hit.id)}`);
      }
    }
  });

  root.addEventListener("click", (e) => {
    if (e.target === root) close();
  });

  document.addEventListener("keydown", (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || "");
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (root.hidden) open();
      else close();
      return;
    }
    if (!root.hidden && e.key === "Escape") close();
    // "/" as a quick open, but never while typing in a field.
    if (e.key === "/" && !typing && root.hidden) {
      e.preventDefault();
      open();
    }
  });

  return { open, close };
}

mountPalette();

/* A visible affordance: the palette is useless if nobody knows it exists. */
if (nav) {
  const actions = nav.querySelector(".nav-actions");
  if (actions && !actions.querySelector(".cmdk-trigger")) {
    const btn = document.createElement("button");
    btn.className = "cmdk-trigger";
    btn.type = "button";
    btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg><span>Search</span><kbd>⌘K</kbd>`;
    btn.addEventListener("click", () => {
      const field = document.getElementById("cmdkField");
      const backdrop = document.getElementById("cmdk");
      if (!field || !backdrop) return;
      backdrop.hidden = false;
      field.focus();
    });
    actions.prepend(btn);
  }
}

/* ================= Round 2: accents, instruments, shortcuts ================= */

/* ---- accent picker: four auroras, one persisted choice ---- */
const ACCENTS = ["aurora", "ocean", "emerald", "sunset"];
function applyAccent(name) {
  const accent = ACCENTS.includes(name) ? name : "aurora";
  document.documentElement.dataset.accent = accent;
  document.querySelectorAll(".accent-dot").forEach((d) =>
    d.classList.toggle("active", d.dataset.accent === accent)
  );
}
applyAccent(getPrefs().accent || "aurora");
if (nav) {
  const actions = nav.querySelector(".nav-actions");
  if (actions && !actions.querySelector(".accent-picker")) {
    const picker = document.createElement("div");
    picker.className = "accent-picker";
    picker.setAttribute("role", "group");
    picker.setAttribute("aria-label", "Accent theme");
    picker.innerHTML = ACCENTS.map(
      (a) => `<button type="button" class="accent-dot" data-accent="${a}" title="${a[0].toUpperCase() + a.slice(1)} accent" aria-label="${a} accent"></button>`
    ).join("");
    picker.addEventListener("click", (e) => {
      const dot = e.target.closest("[data-accent]");
      if (!dot) return;
      setPref("accent", dot.dataset.accent);
      applyAccent(dot.dataset.accent);
    });
    actions.appendChild(picker);
  }
}

/* ---- reading progress hairline + back-to-top ---- */
const progressBar = document.createElement("div");
progressBar.className = "scroll-progress";
progressBar.setAttribute("aria-hidden", "true");
document.body.appendChild(progressBar);
const toTop = document.createElement("button");
toTop.className = "to-top";
toTop.type = "button";
toTop.setAttribute("aria-label", "Back to top");
toTop.innerHTML = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M12 19V5M5 12l7-7 7 7"/></svg>`;
document.body.appendChild(toTop);
toTop.addEventListener("click", () => window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" }));
let ticking = false;
window.addEventListener("scroll", () => {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(() => {
    const max = document.documentElement.scrollHeight - innerHeight;
    progressBar.style.width = `${max > 0 ? Math.min(100, (scrollY / max) * 100) : 0}%`;
    toTop.classList.toggle("show", scrollY > 700);
    ticking = false;
  });
}, { passive: true });

/* ---- keyboard shortcuts: ? for the map, g+key to travel ---- */
const SHORTCUTS = [
  ["⌘K / /", "Search the catalogue"],
  ["g then h", "Home"],
  ["g then b", "All batches"],
  ["g then f", "Favourites"],
  ["g then l", "My Library"],
  ["g then d", "Dashboard"],
  ["g then w", "Downloads"],
  ["?", "This shortcut map"],
  ["Esc", "Close dialogs"],
];
const GO = { h: "/", b: "/batches.html", f: "/favourites.html", l: "/library.html", d: "/dashboard.html", w: "/downloads.html" };
let kbdOverlay = null;
function closeShortcuts() { kbdOverlay?.remove(); kbdOverlay = null; }
function openShortcuts() {
  if (kbdOverlay) return closeShortcuts();
  kbdOverlay = document.createElement("div");
  kbdOverlay.className = "kbd-overlay";
  kbdOverlay.innerHTML = `<div class="card kbd-card" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts">
    <h3>Keyboard shortcuts</h3>
    ${SHORTCUTS.map(([k, label]) => `<div class="kbd-row"><span>${label}</span><span class="kbd-keys">${k.split(" / ").map((x) => `<kbd>${x}</kbd>`).join("")}</span></div>`).join("")}
    <p class="tiny dim" style="margin-top:12px">Press <kbd>Esc</kbd> or click anywhere to close.</p>
  </div>`;
  kbdOverlay.addEventListener("click", closeShortcuts);
  document.body.appendChild(kbdOverlay);
}
let gPending = false, gTimer = 0;
window.addEventListener("keydown", (e) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "") || document.activeElement?.isContentEditable;
  if (e.key === "Escape") closeShortcuts();
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === "?") { e.preventDefault(); openShortcuts(); return; }
  if (gPending && GO[e.key.toLowerCase()]) {
    gPending = false;
    clearTimeout(gTimer);
    window.location.href = GO[e.key.toLowerCase()];
    return;
  }
  if (e.key.toLowerCase() === "g") {
    gPending = true;
    clearTimeout(gTimer);
    gTimer = setTimeout(() => (gPending = false), 800);
  }
});

/* ---- focus timer: a small pomodoro that lives in the nav ---- */
(function focusTimer() {
  if (!nav) return;
  const actions = nav.querySelector(".nav-actions");
  if (!actions || actions.querySelector(".focus-chip")) return;
  const chip = document.createElement("button");
  chip.className = "focus-chip";
  chip.type = "button";
  chip.title = "Focus timer";
  chip.innerHTML = `⏱ <span data-focus-label>Focus</span>`;
  actions.appendChild(chip);

  const pop = document.createElement("div");
  pop.className = "focus-pop card";
  pop.hidden = true;
  pop.innerHTML = `
    <div class="focus-time" data-f-time>25:00</div>
    <div class="focus-presets">
      ${[15, 25, 50].map((m) => `<button type="button" class="goal-chip" data-f-preset="${m}">${m}m</button>`).join("")}
    </div>
    <div class="focus-actions">
      <button type="button" class="btn btn-primary btn-sm" data-f-toggle>Start</button>
      <button type="button" class="btn btn-ghost btn-sm" data-f-reset>Reset</button>
    </div>
    <p class="tiny dim" data-f-count></p>`;
  document.body.appendChild(pop);

  let total = 25 * 60, left = total, timer = null;
  const label = chip.querySelector("[data-focus-label]");
  const timeEl = pop.querySelector("[data-f-time]");
  const toggle = pop.querySelector("[data-f-toggle]");
  const countEl = pop.querySelector("[data-f-count]");
  const fmt = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  const todayCount = () => {
    try { return JSON.parse(localStorage.getItem("arsvibe.focus") || "{}"); } catch { return {}; }
  };
  const paint = () => {
    timeEl.textContent = fmt(left);
    label.textContent = timer ? fmt(left) : "Focus";
    const day = new Date().toISOString().slice(0, 10);
    countEl.textContent = `${todayCount()[day] || 0} focus session${(todayCount()[day] || 0) === 1 ? "" : "s"} today`;
  };
  const stop = () => { clearInterval(timer); timer = null; toggle.textContent = "Start"; paint(); };
  const done = () => {
    stop();
    left = total;
    const store = todayCount();
    const day = new Date().toISOString().slice(0, 10);
    store[day] = (store[day] || 0) + 1;
    try { localStorage.setItem("arsvibe.focus", JSON.stringify(store)); } catch { /* ignore */ }
    paint();
    import("./app.js").then(({ toast }) => toast("⏱ Focus session complete — nice work. Take a breath.")).catch(() => {});
  };
  toggle.addEventListener("click", () => {
    if (timer) return stop();
    toggle.textContent = "Pause";
    timer = setInterval(() => { left -= 1; if (left <= 0) done(); else paint(); }, 1000);
    paint();
  });
  pop.querySelector("[data-f-reset]").addEventListener("click", () => { stop(); left = total; paint(); });
  pop.querySelectorAll("[data-f-preset]").forEach((b) =>
    b.addEventListener("click", () => { stop(); total = Number(b.dataset.fPreset) * 60; left = total; paint(); })
  );
  chip.addEventListener("click", () => {
    pop.hidden = !pop.hidden;
    if (!pop.hidden) {
      const r = chip.getBoundingClientRect();
      pop.style.top = `${r.bottom + 10}px`;
      pop.style.right = `${Math.max(10, innerWidth - r.right)}px`;
    }
  });
  document.addEventListener("click", (e) => {
    if (!pop.hidden && !pop.contains(e.target) && e.target !== chip && !chip.contains(e.target)) pop.hidden = true;
  });
  paint();
})();

/* ---- hover prefetch: pages arrive before the click lands ---- */
(function hoverPrefetch() {
  const seen = new Set();
  document.addEventListener("pointerover", (e) => {
    const a = e.target.closest?.('a[href^="/"]');
    if (!a) return;
    const href = a.getAttribute("href");
    if (!href || href.startsWith("/api") || seen.has(href)) return;
    seen.add(href);
    const link = document.createElement("link");
    link.rel = "prefetch";
    link.href = href;
    document.head.appendChild(link);
  }, { passive: true });
})();
