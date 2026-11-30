/* =========================================================================
   ArsVibe — WAVE TWELVE: OPENING CREDITS (home only)
   -------------------------------------------------------------------------
   A Hollywood-studio opening in the classic style: a rapid flip-book
   montage of the universe's worlds (platform panels flipping like
   comic pages), a camera rush through them, and the ARSVIBE wordmark
   slamming in as polished metal with a shine sweep and a flare line.

   Studio etiquette, enforced here:
   - once per session (sessionStorage), never on repeat views;
   - skippable instantly — click anywhere, Esc, or the Skip button;
   - reduced-motion and lite-tier readers never see it at all;
   - scroll is locked only while it plays, and always restored;
   - if this module fails to load, a CSS failsafe still clears the
     overlay — the page underneath is complete without it.
   ========================================================================= */

(() => {
  const overlay = document.getElementById("arsOpening");
  if (!overlay) return;
  const kill = () => { try { overlay.remove(); } catch { overlay.style.display = "none"; } };

  try {
    const reduceMotion =
      typeof matchMedia === "function" &&
      matchMedia("(prefers-reduced-motion: reduce)").matches;
    const lite = document.documentElement.dataset.perf === "lite";
    let seen = false;
    try { seen = sessionStorage.getItem("arsvibe.opening.seen") === "1"; } catch { seen = false; }
    if (reduceMotion || lite || seen) { kill(); return; }

    const root = document.documentElement;
    const prevOverflow = root.style.overflow;
    root.style.overflow = "hidden";

    const timers = [];
    const later = (fn, ms) => timers.push(setTimeout(fn, ms));
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      try { sessionStorage.setItem("arsvibe.opening.seen", "1"); } catch { /* private mode */ }
      overlay.classList.add("out");
      root.style.overflow = prevOverflow;
      setTimeout(kill, 480);
    };

    // The choreography: flip-book montage → camera rush → the mark.
    requestAnimationFrame(() => overlay.classList.add("play"));
    later(() => overlay.classList.add("converge"), 1550);
    later(() => overlay.classList.add("reveal"), 2050);
    later(finish, 3950);

    overlay.addEventListener("click", finish);
    document.getElementById("arsSkip")?.addEventListener("click", (e) => { e.stopPropagation(); finish(); });
    addEventListener("keydown", (e) => { if (e.key === "Escape") finish(); });
  } catch {
    kill();
  }
})();
