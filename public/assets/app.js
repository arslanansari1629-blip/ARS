/* =========================================================================
   ArsVibe PW — shared client runtime
   - session ("Bypass Login" / Google-style sign in, stored locally)
   - API helpers with proxy fallback
   - toasts, avatar, nav toggle
   ========================================================================= */

export const SITE = {
  name: "ArsVibe",
  tag: "PW",
  title: "Physics Wallah — ArsVibe",
  // No links to third-party players or mirrors: the site plays everything it
  // lists. Recovery is Retry, never "go somewhere else".
  telegram: "https://t.me/ArsVibe_Main",
};

/**
 * localStorage keys, with a one-time migration from the previous brand.
 *
 * Renaming the site must not wipe anyone's saved session, preferences or
 * lecture library: the old key is read once, copied to the new name, and the
 * value is left in place so a rollback still finds it.
 */
function migrateKey(newKey, oldKey) {
  try {
    if (localStorage.getItem(newKey) === null) {
      const legacy = localStorage.getItem(oldKey);
      if (legacy !== null) localStorage.setItem(newKey, legacy);
    }
  } catch {
    /* private mode / storage disabled — nothing to migrate */
  }
  return newKey;
}

const SESSION_KEY = migrateKey("arsvibe.session", "eduvibe.session");
const RELAY = (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`;

/* --------------------------------- session -------------------------------- */

export function getSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw);
    if (!s || !s.name) return null;
    return s;
  } catch {
    return null;
  }
}

export function setSession(session) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  window.dispatchEvent(new CustomEvent("session:change", { detail: session }));
}

export function signInBypass() {
  const adjectives = ["Bright", "Swift", "Focus", "Sharp", "Bold", "Calm"];
  const nouns = ["Aspirant", "Learner", "Topper", "Scholar", "Achiever"];
  const name = `${adjectives[Math.floor(Math.random() * adjectives.length)]} ${
    nouns[Math.floor(Math.random() * nouns.length)]
  }`;
  setSession({
    name,
    email: "student@arsvibe.local",
    provider: "instant",
    joinedAt: Date.now(),
  });
  return getSession();
}

export function signInWithEmail(name, email) {
  setSession({
    name: name || (email || "").split("@")[0] || "Student",
    email: email || "student@arsvibe.local",
    provider: "google",
    joinedAt: Date.now(),
  });
  return getSession();
}

export function signOut() {
  localStorage.removeItem(SESSION_KEY);
  window.dispatchEvent(new CustomEvent("session:change", { detail: null }));
}

export function initials(name) {
  return (name || "S")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");
}

/* ------------------------------- local prefs ------------------------------ */

const PREFS_KEY = migrateKey("arsvibe.prefs", "eduvibe.prefs");
export function getPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") || {};
  } catch {
    return {};
  }
}
export function setPref(key, value) {
  const prefs = getPrefs();
  prefs[key] = value;
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
}

export function recentBatches() {
  return getPrefs().recent || [];
}
export function rememberBatch(batch) {
  if (!batch || !batch.id) return;
  const list = recentBatches().filter((b) => b.id !== batch.id);
  list.unshift({ id: batch.id, name: batch.name, image: batch.image || "" });
  setPref("recent", list.slice(0, 8));
}

/* ---------------------------------- fetch --------------------------------- */

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, { headers: { Accept: "application/json" }, ...opts });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok || !data || data.success === false) {
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

/**
 * API call with a browser-side fallback.
 *
 * If our serverless route cannot reach the upstream API (some networks block
 * it), it answers with `{ needsProxy: true, relay }`. In that case the browser
 * fetches the upstream JSON through the public CORS relay and normalises it
 * client-side, so the site keeps working with live data.
 */
export async function api(path, { proxyFallback = null } = {}) {
  const data = await fetchJson(path);
  if (data && data.needsProxy && proxyFallback) {
    return proxyFallback(data);
  }
  return data;
}

export async function relayJson(target) {
  const res = await fetch(RELAY(target));
  if (!res.ok) throw new Error(`Relay failed (${res.status})`);
  return res.json();
}

/* --------------------------------- toasts --------------------------------- */

let toastHost = null;
export function toast(message, kind = "") {
  if (typeof document === "undefined") return;
  if (!toastHost) {
    toastHost = document.createElement("div");
    toastHost.className = "toasts";
    document.body.appendChild(toastHost);
  }
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  toastHost.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(6px)";
    el.style.transition = "0.25s ease";
    setTimeout(() => el.remove(), 260);
  }, 3400);
}

/* --------------------------------- helpers -------------------------------- */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function esc(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function qs(name) {
  return new URLSearchParams(location.search).get(name) || "";
}

export function fmtDate(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

export function fmtRelative(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const diff = Date.now() - d.getTime();
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return fmtDate(value);
}

export function money(value) {
  if (value === null || value === undefined) return "";
  if (!value) return "FREE";
  return `₹${Number(value).toLocaleString("en-IN")}`;
}

export function debounce(fn, ms = 380) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

/* ------------------------------- nav / chrome ----------------------------- */

/**
 * Give a dynamic page the metadata its URL deserves.
 *
 * `batch.html?id=…` is one of fourteen thousand pages that all shipped the
 * generic site-wide og:title, which is what a link preview in a group chat
 * actually shows. This makes the preview — and the canonical URL — name the
 * batch, subject, chapter or lecture that is on screen.
 *
 * Everything is written through to the existing tags when present and created
 * when missing, so a page that ships good static defaults keeps them intact if
 * this never runs (a slow fetch, a blocked module).
 */
export function setPageMeta({ title, description, canonical, image } = {}) {
  const head = document.head;
  if (!head) return;

  if (title) document.title = title;

  const put = (selector, create, value) => {
    if (!value) return;
    let el = head.querySelector(selector);
    if (!el) {
      el = create();
      head.appendChild(el);
    }
    el.setAttribute(selector.startsWith("link") ? "href" : "content", value);
  };

  const meta = (key, value, attr = "property") =>
    put(`meta[${attr}="${key}"]`, () => {
      const el = document.createElement("meta");
      el.setAttribute(attr, key);
      return el;
    }, value);

  const link = (rel, value) =>
    put(`link[rel="${rel}"]`, () => {
      const el = document.createElement("link");
      el.setAttribute("rel", rel);
      return el;
    }, value);

  // `<meta name="description">` and `<meta property="og:*">` are different
  // attributes. Writing the description with `property=` leaves the real,
  // search-engine-facing tag stale while adding one nobody reads.
  if (description) {
    meta("description", description, "name");
    meta("og:description", description);
  }
  if (title) {
    meta("og:title", title);
    meta("twitter:title", title, "name");
  }
  if (image) {
    meta("og:image", image);
    meta("twitter:image", image, "name");
  }
  if (canonical) {
    link("canonical", canonical);
    meta("og:url", canonical);
  }
}

/** Trim a description to something a preview card will actually show. */
export function clamp(str, max = 160) {
  const text = String(str || "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return text.slice(0, max - 1).replace(/[\s,;:—-]+\S*$/, "") + "…";
}

/**
 * Publish a JSON-LD graph for the entity on screen.
 *
 * A batch page and a lecture page are the only two things here that a search
 * engine can usefully show as a result, so they get one block each. It is
 * rewritten in place rather than appended, so navigating between two batches
 * does not leave the first one's graph behind.
 */
export function setStructuredData(data) {
  const head = document.head;
  if (!head || !data) return;
  let el = head.querySelector('script[type="application/ld+json"][data-dynamic]');
  if (!el) {
    el = document.createElement("script");
    el.type = "application/ld+json";
    el.setAttribute("data-dynamic", "1");
    head.appendChild(el);
  }
  el.textContent = JSON.stringify(data);
}

export const ORIGIN = "https://arsvibe-pw-sepia.vercel.app";

export function mountChrome(activePage) {
  const nav = $("#nav");
  if (nav) {
    // The menu button is a disclosure, so it must say whether it is open and
    // close when the choice is made — otherwise a screen-reader user is told
    // "Menu" forever and a keyboard user walks into a panel that covers the page.
    const toggle = $("#navToggle");
    const links = $("#navLinks");
    if (toggle && links) {
      const setOpen = (open) => {
        links.classList.toggle("open", open);
        toggle.setAttribute("aria-expanded", String(open));
        toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
      };
      setOpen(links.classList.contains("open"));
      toggle.addEventListener("click", () => setOpen(!links.classList.contains("open")));
      links.addEventListener("click", (event) => {
        if (event.target.closest("a")) setOpen(false);
      });
      // Escape closes it, the same as every other disclosure on the web.
      document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && links.classList.contains("open")) {
          setOpen(false);
          toggle.focus();
        }
      });
    }
    $$("#navLinks a").forEach((a) => {
      if (a.dataset.page === activePage) {
        a.classList.add("active");
        // `aria-current` is what actually tells assistive tech "you are here";
        // the class only tells the eye.
        a.setAttribute("aria-current", "page");
      }
    });
  }
  renderSessionChip();
  window.addEventListener("session:change", renderSessionChip);
}


function renderSessionChip() {
  const host = $("#sessionChip");
  if (!host) return;
  const session = getSession();
  if (session) {
    host.innerHTML = `
      <a class="avatar" href="/dashboard.html" title="${esc(session.name)} — open dashboard">
        ${esc(initials(session.name))}
      </a>`;
  } else {
    host.innerHTML = `<a class="btn btn-ghost btn-sm" href="/login.html">Sign in</a>`;
  }
}

/** Redirect to the sign-in page when a page requires a session. */
export function requireSession(redirectBack = true) {
  const session = getSession();
  if (session) return session;
  const next = redirectBack ? encodeURIComponent(location.pathname + location.search) : "";
  location.href = `/login.html${next ? `?next=${next}` : ""}`;
  return null;
}

/** Thumbnail URL through our own relay for hosts without CORS/frame rules. */
export function imageUrl(url) {
  if (!url) return "";
  return url;
}

export function skeletonCards(count = 8) {
  return Array.from({ length: count })
    .map(() => `<div class="skeleton sk-card"></div>`)
    .join("");
}

export function emptyState(title, hint, action = "") {
  return `
    <div class="empty">
      <div class="icon">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>
        </svg>
      </div>
      <strong>${esc(title)}</strong>
      <span class="tiny">${esc(hint)}</span>
      ${action}
    </div>`;
}

/* ------------------------- Ctrl+K quick search ------------------------- */
/*
 * One search door for the whole site, modelled on the batch search our
 * reference sites put in their header — but wider: it jumps to pages
 * as well as batches, and it works from every screen because app.js is
 * the module every page already loads. Open with Ctrl/⌘+K (or "/"),
 * type, arrow keys, Enter. It asks the same catalogue API the batches
 * page uses; results are links, nothing is rendered that a click on
 * the batches page would not produce itself.
 */
(function quickSearch() {
  if (typeof document === "undefined") return;
  const PAGES = [
    { name: "Dashboard", hint: "overview · XP · streaks", url: "/dashboard.html" },
    { name: "All PW Batches", hint: "14,000+ batches", url: "/batches.html" },
    { name: "Allen", hint: "batches · lectures", url: "/allen.html" },
    { name: "Next Topper", hint: "batches · lectures", url: "/nexttopper.html" },
    { name: "Vidyakul", hint: "batches · lectures", url: "/vidyakul.html" },
    { name: "Selection Way", hint: "batches · lectures", url: "/selectionway.html" },
    { name: "Khazana Library", hint: "archived programs", url: "/library.html" },
    { name: "DPP Practice", hint: "quizzes · tests", url: "/dpp.html" },
    { name: "Downloads", hint: "saved lectures · offline", url: "/downloads.html" },
    { name: "Favourites", hint: "your saved items", url: "/favourites.html" },
    { name: "Live Classes", hint: "happening now", url: "/live.html" },
  ];
  let box = null;
  let input = null;
  let list = null;
  let items = [];
  let active = 0;
  let timer = null;
  let seq = 0;

  function build() {
    box = document.createElement("div");
    box.className = "qs-backdrop";
    box.hidden = true;
    box.innerHTML =
      '<div class="qs-box" role="dialog" aria-modal="true" aria-label="Quick search">' +
      '<input class="qs-input" type="search" placeholder="Search batches, pages…  (Ctrl+K)" autocomplete="off" />' +
      '<div class="qs-list" role="listbox"></div>' +
      '<div class="qs-foot">↑↓ navigate · ↵ open · esc close</div></div>';
    document.body.appendChild(box);
    input = box.querySelector(".qs-input");
    list = box.querySelector(".qs-list");
    box.addEventListener("click", (e) => {
      if (e.target === box) close();
    });
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(run, 220);
    });
    input.addEventListener("keydown", onKey);
    run();
  }

  function render(rows) {
    items = rows;
    active = 0;
    list.innerHTML = rows.length
      ? rows
          .map(
            (r, i) =>
              `<a class="qs-item${i === active ? " on" : ""}" role="option" href="${r.url}">` +
              `<strong>${r.name}</strong><span>${r.hint || ""}</span></a>`
          )
          .join("")
      : '<div class="qs-empty">No matches — try a batch name, e.g. “Arjuna JEE”.</div>';
  }

  async function run() {
    const q = (input.value || "").trim().toLowerCase();
    const mine = ++seq;
    const pages = PAGES.filter((p) => !q || p.name.toLowerCase().includes(q)).map((p) => ({ ...p }));
    if (!q) return render(pages);
    render(pages);
    try {
      const res = await fetch(`/api/batches?search=${encodeURIComponent(q)}`, {
        headers: { Accept: "application/json" },
      });
      const data = await res.json();
      if (mine !== seq) return;
      const batches = ((data && data.batches) || []).slice(0, 8).map((b) => ({
        name: b.name || b.title || "Batch",
        hint: "PW batch · open",
        url: `/batch.html?id=${encodeURIComponent(b._id || b.id || "")}`,
      }));
      render([...batches, ...pages]);
    } catch {
      /* the page links stay useful even when the catalogue is slow */
    }
  }

  function paint() {
    [...list.querySelectorAll(".qs-item")].forEach((el, i) =>
      el.classList.toggle("on", i === active)
    );
  }

  function onKey(e) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      active = Math.min(items.length - 1, active + 1);
      paint();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      active = Math.max(0, active - 1);
      paint();
    } else if (e.key === "Enter") {
      const it = items[active];
      if (it) location.href = it.url;
    }
  }

  function open() {
    if (!box) build();
    box.hidden = false;
    input.value = "";
    run();
    setTimeout(() => input.focus(), 0);
  }
  function close() {
    if (box) box.hidden = true;
  }

  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable);
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "k") {
      e.preventDefault();
      if (box && !box.hidden) close();
      else open();
      return;
    }
    if (e.key === "Escape" && box && !box.hidden) close();
    if (e.key === "/" && !typing && !(e.ctrlKey || e.metaKey || e.altKey)) {
      e.preventDefault();
      open();
    }
  });
})();
