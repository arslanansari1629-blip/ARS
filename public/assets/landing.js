/* Home landing (NextHope-style): the page is complete without this
   module — cards are anchors, counts have printed fallbacks, the
   tickers are CSS. Everything here is garnish: live counts from the
   real catalogues and the All / Live chip filter. Any failure is
   silent by design; the printed numbers stay honest enough. */

const $ = (s) => document.querySelector(s);
const fmtK = (n) =>
  n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, "")}k+` : String(n);

/* ---- chip filter ---- */
(() => {
  const grid = $("#platformsGrid");
  if (!grid) return;
  const chips = [...document.querySelectorAll("[data-pfilter]")];
  const cards = [...grid.querySelectorAll(".platform-card")];
  const countEl = $("#platformCount");
  const paintCount = () => {
    const n = cards.filter((c) => !c.classList.contains("hide")).length;
    if (countEl) countEl.textContent = String(n);
  };
  chips.forEach((chip) => {
    chip.addEventListener("click", () => {
      chips.forEach((c) => c.classList.toggle("on", c === chip));
      const f = chip.dataset.pfilter;
      cards.forEach((card) => {
        card.classList.toggle("hide", f !== "all" && card.dataset.status !== f);
      });
      paintCount();
    });
  });
})();

/* ---- continue watching (on-device history) ---- */
(() => {
  const section = $("#continueSection");
  const row = $("#continueRow");
  if (!section || !row) return;
  let lectures = [];
  try {
    lectures = (JSON.parse(localStorage.getItem("arsvibe.library") || "{}") || {}).lectures || [];
  } catch {
    lectures = [];
  }
  if (!Array.isArray(lectures) || !lectures.length) return;
  const esc = (v) =>
    String(v || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const durOf = (v) => {
    const parts = String(v || "").split(":").map(Number);
    if (parts.some((n) => !Number.isFinite(n))) return 0;
    return parts.reduce((a, n) => a * 60 + n, 0);
  };
  row.innerHTML = lectures
    .slice(0, 12)
    .map((l) => {
      const pos = Number(localStorage.getItem(`pos:${l.id}`) || 0);
      const dur = durOf(l.duration);
      const pct = dur > 0 && pos > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0;
      const href =
        `/watch.html?batch=${encodeURIComponent(l.batch || "")}` +
        `&subject=${encodeURIComponent(l.subject || "")}` +
        `&id=${encodeURIComponent(l.id || "")}` +
        `&title=${encodeURIComponent(l.title || "Lecture")}`;
      return `<a class="continue-card" href="${href}">
        <span class="continue-thumb"${l.thumbnail ? ` style="background-image:url('${esc(l.thumbnail)}')"` : ""}>
          <span class="continue-play">▶</span>
          ${pct ? `<span class="continue-bar"><i style="width:${pct}%"></i></span>` : ""}
        </span>
        <span class="continue-meta"><strong>${esc(l.title || "Lecture")}</strong>
        <span>${pct ? `${pct}% watched · resume` : "Resume lecture"}</span></span></a>`;
    })
    .join("");
  section.hidden = false;
})();

/* ---- live counts ---- */
(() => {
  const get = (url) =>
    fetch(url, { headers: { Accept: "application/json" } }).then((r) => r.json()).catch(() => null);
  get("/api/batches?facets=1").then((d) => {
    const total = d?.prices?.total || d?.total || 0;
    if (!(total > 0)) return;
    const card = $("#platformPwCount");
    if (card) card.textContent = fmtK(total);
    const stat = $("#nhStatPw");
    if (stat) stat.textContent = total.toLocaleString("en-IN");
    const proof = $("#nhLiveCount");
    if (proof) proof.textContent = total.toLocaleString("en-IN");
  });
  get("/api/nexttopper?view=batches").then((d) => {
    const total = d?.total || (Array.isArray(d?.items) ? d.items.length : 0);
    if (!(total > 0)) return;
    const card = $("#platformNtCount");
    if (card) card.textContent = String(total);
  });
  get("/api/allen?view=batches").then((d) => {
    const total = d?.total || (Array.isArray(d?.items) ? d.items.length : 0);
    if (!(total > 0)) return;
    const card = $("#platformAllenCount");
    if (card) card.textContent = String(total);
    const stat = $("#nhStatAllen");
    if (stat) stat.textContent = String(total);
  });
})();

/* ---- Selection Way live count (it graduated from Coming Soon) ---- */
(() => {
  fetch("/api/selectionway?view=batches", { headers: { Accept: "application/json" } })
    .then((r) => r.json())
    .then((d) => {
      const total = d?.total || (Array.isArray(d?.items) ? d.items.length : 0);
      if (!(total > 0)) return;
      const el = document.querySelector("#platformSwCount");
      if (el) el.textContent = String(total);
    })
    .catch(() => { /* the printed fallback stays */ });
})();
