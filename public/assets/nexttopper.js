/* Next Toppers platform page: catalogue → course folder tree →
   player, all from /api/nexttopper. The page is honest about the
   three upstream truths the drill-down can meet: a folder can be
   empty (say so, no retry loop), a leaf can be a PDF/test (say what
   it is), and a video can be VdoCipher-sealed (say that too). */

import { ntApiRequest, ntTimeoutSignal, ntPlayerUrl } from "./nt-api.js";

const $ = (s) => document.querySelector(s);
const api = async (qs) => {
  // Race the Vercel deployment and the main Worker. A login/SSO HTML page or
  // a dropped connection is rejected by the shared transport; valid empty or
  // locked JSON is still a useful answer and is returned to the UI.
  try {
    const { data } = await ntApiRequest(`/api/nexttopper?${qs}`, { timeoutMs: 8000, allowFailure: true });
    return data;
  } catch (err) {
    return { success: false, error: String(err?.message || err).slice(0, 160) };
  }
};

/** Folder listings have a second, challenge-free upstream. The primary
 * Nexthope path can reject every promise on the Worker even while the
 * Streamfiles mirror has the complete tree. Try that mirror before sending
 * the browser through its slower direct/CORS-relay fallback. */
const folderApi = async (qs) => {
  const primary = await api(qs);
  if (primary?.success || primary?.empty || /(?:^|&)source=/.test(qs)) return primary;
  const alternate = await api(`${qs}&source=streamfiles`);
  if (alternate?.success || alternate?.empty) return alternate;
  // Preserve the primary's direct URLs when they are the useful fallback.
  return primary?.needsDirect ? primary : alternate;
};

/* ---- browser-direct fallback -------------------------------------
   The Nexthope host sits behind a Cloudflare managed challenge that
   403s datacenter IPs (our Worker included) but lets real browsers
   straight through. When the server says `needsDirect`, the browser
   fetches the same URLs itself — first directly, then via the public
   CORS relay — and normalises the shapes here, mirroring the server's
   parsers (normalizeNtCourse / normalizeNtItem in lib/nexttopper.mjs). */
const NT_DIRECT_RELAYS = [
  (u) => u, // the browser's own residential IP is the first try
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  (u) => `https://corsproxy.io/?url=${encodeURIComponent(u)}`,
  (u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`,
];

function ntBrowserClass(title) {
  const t = String(title || "");
  if (/cuet/i.test(t)) return "CUET";
  if (/olympiad|ioqm|nsejs/i.test(t)) return "Olympiad";
  const m = t.match(/class\s*(6|7|8|9|10|11|12)\b/i) || t.match(/(?<![0-9])(6|7|8|9|10|11|12)(?:th|st|nd|rd)\b/i);
  return m ? `Class ${m[1]}` : "All classes";
}

function ntBrowserCourse(raw = {}) {
  const id = String(raw.id ?? raw.course_id ?? "").trim();
  if (!id) return null;
  const title = String(raw.title || raw.name || `Course ${id}`).trim();
  return {
    id,
    title,
    thumbnail: String(raw.thumbnail || raw.image || "").trim(),
    class: ntBrowserClass(title),
    price: String(raw.price ?? raw.course_price ?? "").trim(),
    parentId: String(raw.parent_course_id ?? raw.parent_id ?? "").trim(),
  };
}

/** First present key, snake_case OR camelCase, on the row or its nested `data`. */
function ntField(row, nested, ...names) {
  for (const n of names) {
    const camel = n.replace(/_([a-z])/g, (m, c) => c.toUpperCase());
    for (const src of [row, nested]) {
      if (!src || typeof src !== "object") continue;
      const v = src[n] ?? src[camel];
      if (v !== undefined && v !== null && String(v).trim() !== "") return v;
    }
  }
  return "";
}

function ntBoolean(value) {
  return value === true || value === 1 || String(value || "").toLowerCase() === "true" || String(value || "") === "1" ? 1 : 0;
}

function ntAnyFlag(row, nested, ...names) {
  for (const n of names) {
    const camel = n.replace(/_([a-z])/g, (m, c) => c.toUpperCase());
    for (const src of [row, nested]) {
      if (src && typeof src === "object" && ntBoolean(src[n] ?? src[camel])) return true;
    }
  }
  return false;
}

function ntBrowserItem(raw = {}) {
  const d = raw?.data && typeof raw.data === "object" ? raw.data : raw;
  const id = String(
    ntField(raw, d, "entity_id", "id", "content_id", "item_id", "folder_id", "test_id", "video_id", "chapter_id")
  ).trim();
  if (!id) return null;
  const title = String(ntField(raw, d, "title", "name", "test_name", "content_title", "folder_name", "chapter_name") || "Untitled").trim();
  const fileType = Number(ntField(raw, d, "file_type", "fileType") || 0);
  const type = String(ntField(raw, d, "type", "item_type", "content_type") || "").toLowerCase();
  const counts = d.content_counts || raw.content_counts || d.contentCounts || raw.contentCounts || null;
  const isFolder =
    type === "folder" || fileType === 3 || type === "3" || type === "directory" ||
    Boolean(raw.is_folder || d.is_folder || raw.isFolder || d.isFolder) ||
    String(raw.folder_type || d.folder_type || "").toLowerCase() === "folder" ||
    Boolean(counts && (counts.folders !== undefined || counts.video !== undefined || counts.pdf !== undefined || counts.test !== undefined || counts.tests !== undefined));
  const fileUrl = String(ntField(raw, d, "file_url", "url", "video_url", "document_url", "pdf_url") || "").trim();
  const clean = fileUrl.split("?")[0].toLowerCase();
  let kind = "video";
  if (type === "test" || fileType === 5 || d.test_name || raw.test_name) kind = "test";
  else if (isFolder) kind = "folder";
  else if (clean.endsWith(".pdf") || fileType === 1 || type === "notes") kind = "pdf";
  let downloadUrls = ntField(raw, d, "download_urls", "downloadUrls");
  if (typeof downloadUrls === "string") {
    try { downloadUrls = JSON.parse(downloadUrls); } catch { downloadUrls = []; }
  }
  if (!Array.isArray(downloadUrls)) downloadUrls = [];
  const downloads = downloadUrls
    .map((x) => ({ title: String(x?.title || x?.quality || "").trim(), url: String(x?.url || x?.file_url || "").trim() }))
    .filter((x) => /^https:\/\//i.test(x.url));
  const countOf = (...keys) => {
    for (const k of keys) {
      const v = counts?.[k];
      if (typeof v === "number") return v;
      if (v && typeof v === "object") {
        const t = (v.paid || 0) + (v.free || 0) || v.total || 0;
        if (t) return t;
      }
    }
    return 0;
  };
  return {
    id,
    title,
    kind,
    thumbnail: String(ntField(raw, d, "thumbnail", "image", "thumb") || "").trim(),
    duration: String(ntField(raw, d, "duration", "total_time", "video_duration", "length") || "").trim(),
    fileUrl,
    downloadUrls: downloads,
    downloadUrl: downloads[0]?.url || "",
    dynamicLink: String(ntField(raw, d, "dynamic_link", "dynamicLink") || "").trim(),
    vdcId: String(ntField(raw, d, "vdc_id", "vdcId", "video_id", "vdo_cipher_id") || "").trim(),
    live: Number(ntField(raw, d, "live_status", "is_live", "isLive") || 0) || 0,
    locked: ntBoolean(ntField(raw, d, "is_locked", "isLocked", "locked")),
    purchased: ntBoolean(ntField(raw, d, "is_purchased", "isPurchased", "purchased")),
    drm: ntBoolean(ntAnyFlag(raw, d, "drm", "drm_protected", "is_drm")),
    counts: counts
      ? { folders: countOf("folders", "folder"), videos: countOf("video", "videos"), pdfs: countOf("pdf", "pdfs"), tests: countOf("test", "tests") }
      : null,
  };
}

/** Try the direct URLs in the browser; return the first JSON that lands.
 * `targets` may be plain URL strings (GET) or {url, body} post specs —
 * the upstream's own app POSTs the folder tree, so both forms are tried. */
async function ntDirectFetch(urls, posts) {
  const tries = [];
  for (const target of urls || []) tries.push({ url: target, method: "GET" });
  for (const p of posts || []) if (p && p.url) tries.push({ url: p.url, method: "POST", body: p.body || {} });
  // Start every hop together. A challenged direct host must not make the
  // catalogue wait through a serial chain of 12-second relay timeouts.
  const attempts = [];
  for (const t of tries) {
    for (const wrap of NT_DIRECT_RELAYS) {
      attempts.push((async () => {
        const opts = { headers: { Accept: "application/json, */*" }, signal: ntTimeoutSignal(6000) };
        if (t.method === "POST") {
          opts.method = "POST";
          opts.headers = { "Content-Type": "application/json", Accept: "application/json, */*" };
          opts.body = JSON.stringify(t.body);
        }
        const res = await fetch(wrap(t.url), opts);
        if (!res.ok) throw new Error(`Upstream answered ${res.status}`);
        const json = await res.json();
        if (!json || typeof json !== "object") throw new Error("Invalid upstream JSON");
        return json;
      })());
    }
  }
  if (!attempts.length) return null;
  try {
    return await Promise.any(attempts);
  } catch {
    return null;
  }
}

/** batches_latest.json's {new, old} and all-courses' layout list both land here. */
function ntBrowserCourseList(json) {
  if (!json) return [];
  const data = json.data ?? json;
  let rows = [];
  if (Array.isArray(data)) {
    const layout = data.find((l) => l?.layout_type === "course_list_layout");
    if (layout && Array.isArray(layout.list)) rows = layout.list;
    else if (data.length && (data[0]?.title || data[0]?.course_id)) rows = data;
    else for (const l of data) if (Array.isArray(l?.list) && l.list.length) { rows = l.list; break; }
  } else if (data && typeof data === "object") {
    for (const list of Object.values(data)) if (Array.isArray(list) && list.length && (list[0]?.title || list[0]?.id)) { rows = rows.concat(list); }
    if (!rows.length && Array.isArray(data.list)) rows = data.list;
  }
  return rows.map(ntBrowserCourse).filter(Boolean);
}

/** all-content's data array of leaves/folders. The upstream wraps it
 * differently across deployments — `data: [...]`, `data: {list: [...]}`,
 * `data: {content: [...]}`, `response: [...]`, `folders + contents`
 * pairs, and so on. Walk the JSON for the first array whose elements
 * look like content rows, and fall back to merging every such array. */
function ntCollectRows(node, depth = 0, out = []) {
  if (!node || depth > 4) return out;
  if (Array.isArray(node)) {
    if (node.length && typeof node[0] === "object" && node[0] !== null) out.push(...node);
    else if (!node.length) { /* an empty array carries nothing */ }
    return out;
  }
  if (typeof node === "object") {
    for (const v of Object.values(node)) ntCollectRows(v, depth + 1, out);
  }
  return out;
}

function ntBrowserItemList(json) {
  if (!json) return [];
  const direct = json?.data ?? json?.response ?? json?.result ?? json;
  let rows = [];
  if (Array.isArray(direct)) rows = direct;
  else rows = ntCollectRows(direct);
  // If the walk found nothing at all, try the whole document once.
  if (!rows.length) rows = ntCollectRows(json);
  const items = rows.map(ntBrowserItem).filter(Boolean);
  // De-duplicate by id — a merged folders+contents pair can repeat a row.
  const seen = new Set();
  return items.filter((it) => (seen.has(it.id) ? false : (seen.add(it.id), true)));
}
/** Cached trees and some upstream responses predate normalized ids/kinds.
 * Keep the explicit normalized fields, while also accepting raw rows, so a
 * saved folder card always remains a folder card and its id is a string. */
function normalizeViewItem(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const normalized = ntBrowserItem(raw);
  if (!normalized) return null;
  return {
    ...raw,
    ...normalized,
    id: String(normalized.id),
    kind: raw.kind || normalized.kind,
    counts: raw.counts || normalized.counts,
    downloadUrl: normalized.downloadUrl || String(raw.downloadUrl || ""),
    // Never let a stale raw `locked: 0` overwrite an explicit upstream lock.
    locked: normalized.locked,
    purchased: normalized.purchased,
  };
}

function normalizeViewItems(items) {
  return (Array.isArray(items) ? items : []).map(normalizeViewItem).filter(Boolean);
}

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const SAVED_KEY = "arsvibe.nt.saved.v1";
const POS_KEY = (id) => `arsvibe.nt.pos.${id}`;
const saved = new Set(JSON.parse(localStorage.getItem(SAVED_KEY) || "[]"));
const persistSaved = () => localStorage.setItem(SAVED_KEY, JSON.stringify([...saved]));

let courses = [];
let classFilter = "All";
let savedOnly = false;
let course = null; // current course record
let folderPath = [{ id: "0", name: "Root" }];
let folderItems = [];
let folderRequestSerial = 0;
let pendingFolderId = "";
let deepLinkChecked = false;
let hls = null;

/* ---------------- catalogue ---------------- */

function paintSavedCounts() {
  $("#ntSavedCount").textContent = String(saved.size);
  $("#ntStatSaved").textContent = String(saved.size);
}

function renderChips() {
  const classes = ["All", ...new Set(courses.map((c) => c.class).filter(Boolean))];
  $("#ntClassChips").innerHTML = classes
    .map((c) => `<button class="nt-chip${c === classFilter ? " on" : ""}" data-class="${esc(c)}" type="button">${esc(c)}</button>`)
    .join("");
  $("#ntClassChips").querySelectorAll("[data-class]").forEach((b) =>
    b.addEventListener("click", () => {
      classFilter = b.dataset.class;
      renderChips();
      renderGrid();
    })
  );
}

function cardHtml(c) {
  const isSaved = saved.has(c.id);
  return `<article class="nt-card" data-open="${esc(c.id)}" tabindex="0" role="button" aria-label="Open ${esc(c.title)}">
    ${c.thumbnail ? `<img class="nt-thumb" src="${esc(c.thumbnail)}" alt="" loading="lazy" />` : ""}
    <span class="nt-kind">${esc(c.class)} · Next Toppers</span>
    <strong>${esc(c.title)}</strong>
    <span class="nt-meta">${c.archive ? "2025-26 Archive · " : c.discovered ? "More batches · " : ""}Lectures · Notes · Tests</span>
    <button class="nt-save${isSaved ? " on" : ""}" data-save="${esc(c.id)}" type="button">${isSaved ? "★ Saved" : "☆ Save"}</button>
  </article>`;
}

function renderGrid() {
  const q = ($("#ntSearch").value || "").toLowerCase();
  const list = courses.filter(
    (c) =>
      (classFilter === "All" || c.class === classFilter) &&
      (!savedOnly || saved.has(c.id)) &&
      (!q || c.title.toLowerCase().includes(q))
  );
  $("#ntStatus").textContent = list.length
    ? `${list.length} Next Toppers batch${list.length === 1 ? "" : "es"}${classFilter !== "All" ? ` · ${classFilter}` : ""}`
    : "No batches match — search ya filter badal ke dekho.";
  $("#ntGrid").innerHTML = list.length ? list.map(cardHtml).join("") : `<div class="nt-empty">Kuch nahi mila.<br/>Doosra search try karo.</div>`;
  $("#ntGrid").querySelectorAll("[data-open]").forEach((el) => {
    const open = () => openCourse(el.dataset.open);
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-save]")) return;
      open();
    });
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter") open();
    });
  });
  $("#ntGrid").querySelectorAll("[data-save]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.dataset.save;
      saved.has(id) ? saved.delete(id) : saved.add(id);
      persistSaved();
      paintSavedCounts();
      renderGrid();
    })
  );
}

const CAT_CACHE_KEY = "arsvibe.nt.catalogue.v1";
const TREE_CACHE_KEY = "arsvibe.nt.tree.v1";
function rememberTree(courseId, folderId, items) {
  try {
    const all = JSON.parse(localStorage.getItem(TREE_CACHE_KEY) || "{}") || {};
    all[`${courseId}:${folderId}`] = { at: Date.now(), items: items.slice(0, 300) };
    // keep the newest ~40 folders; a tree this big already fits the quota
    const keys = Object.keys(all);
    if (keys.length > 40) {
      keys.sort((a, b) => (all[a].at || 0) - (all[b].at || 0));
      for (const k of keys.slice(0, keys.length - 40)) delete all[k];
    }
    localStorage.setItem(TREE_CACHE_KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable — the tree still loads */
  }
}
function recallTree(courseId, folderId) {
  try {
    const all = JSON.parse(localStorage.getItem(TREE_CACHE_KEY) || "{}") || {};
    const hit = all[`${courseId}:${folderId}`];
    if (hit && Array.isArray(hit.items) && hit.items.length) return hit.items;
  } catch {
    /* unreadable — ignore */
  }
  return [];
}
function rememberCatalogue(list) {
  try {
    localStorage.setItem(CAT_CACHE_KEY, JSON.stringify({ at: Date.now(), items: list.slice(0, 400) }));
  } catch {
    /* storage full or unavailable — the catalogue still loads */
  }
}
function recallCatalogue() {
  try {
    const raw = JSON.parse(localStorage.getItem(CAT_CACHE_KEY) || "null");
    if (raw && Array.isArray(raw.items) && raw.items.length) return raw.items;
  } catch {
    /* unreadable — ignore */
  }
  return [];
}

async function loadCatalogue() {
  // Instant paint: the last list this browser saw goes up immediately, so
  // the grid is never blank while the network answers. A fresh answer
  // replaces it; if the network fails entirely, the remembered list stays.
  const remembered = recallCatalogue();
  if (remembered.length) {
    courses = remembered;
    $("#ntStatTotal").textContent = String(courses.length);
    $("#ntStatClasses").textContent = String(new Set(courses.map((c) => c.class)).size);
    renderChips();
    renderGrid();
  } else {
    $("#ntGrid").innerHTML = Array.from({ length: 8 }, () => `<div class="nt-skel"></div>`).join("");
  }
  try {
    const d = await api("view=batches");
    if (!d.success || !Array.isArray(d.items) || !d.items.length) throw new Error(d.error || "empty");
    courses = d.items;
    rememberCatalogue(courses);
    $("#ntStatTotal").textContent = String(courses.length);
    if (d.needsDirect && Array.isArray(d.directUrls) && d.directUrls.length) {
      // The Worker is behind the Cloudflare challenge — the browser is
      // not. Fetch the live list here; live rows win by id over the
      // built-in snapshot, so the grid shows whatever is real right now.
      const live = ntBrowserCourseList(await ntDirectFetch(d.directUrls));
      if (live.length) {
        const seen = new Set(live.map((c) => c.id));
        courses = [...live, ...courses.filter((c) => !seen.has(c.id))];
        rememberCatalogue(courses);
        // Self-heal: hand the server the live rows we just fetched, so
        // every OTHER visitor also gets the real list for a while — the
        // Worker itself cannot reach the host, but this browser just did.
        // GET, not POST: the route only accepts GET (405 otherwise), and
        // the query string carries the same JSON just fine for a few
        // hundred small rows.
        const payload = encodeURIComponent(JSON.stringify(live.slice(0, 200)));
        if (payload.length < 6000) fetch(`/api/nexttopper?view=heal&courses=${payload}`).catch(() => {});
      } else {
        $("#ntStatus").textContent = `${courses.length} Next Toppers batches · cached list — live refresh nahi ho paya`;
      }
    }
    $("#ntStatTotal").textContent = String(courses.length);
    $("#ntStatClasses").textContent = String(new Set(courses.map((c) => c.class)).size);
    renderChips();
    renderGrid();
  } catch (err) {
    const why = String(err?.message || err || "").slice(0, 120);
    if (courses.length) {
      // The remembered list is already on screen — keep it, say so, retry quietly.
      $("#ntStatus").textContent = `${courses.length} batches (saved list) · refresh nahi hua: ${why || "connection"}`;
      return;
    }
    $("#ntStatus").textContent = `Catalogue load nahi hua — ${why || "connection check karo"}.`;
    $("#ntGrid").innerHTML = `<div class="nt-empty">Catalogue load nahi hua.<br/>Connection check karke dobara try karo.</div>`;
    const retry = document.createElement("button");
    retry.className = "nt-chip";
    retry.type = "button";
    retry.textContent = "↻ Dobara try karo";
    retry.style.margin = "12px auto 0";
    retry.addEventListener("click", () => loadCatalogue());
    $("#ntGrid").appendChild(retry);
  } finally {
    // `/nexttopper?course=...` is also the back link used by the player.
    // Open it only after the catalogue has had a chance to paint, and only
    // once so a later catalogue refresh cannot reset a folder the reader is
    // already browsing.
    openInitialDeepLink();
  }
}

/* ---------------- course / folder tree ---------------- */

function show(section) {
  if (section === "#ntCatalogue") {
    folderRequestSerial++;
    pendingFolderId = "";
  }
  for (const id of ["#ntCatalogue", "#ntCourse", "#ntWatch"]) $(id).hidden = id !== section;
}

function renderCrumbs() {
  $("#ntCrumbs").innerHTML = folderPath
    .map((f, i) =>
      i === folderPath.length - 1
        ? `<span class="here">${esc(f.name)}</span>`
        : `<button type="button" data-crumb="${i}">${esc(f.name)}</button><span class="sep">›</span>`
    )
    .join(" ");
  $("#ntCrumbs").querySelectorAll("[data-crumb]").forEach((b) =>
    b.addEventListener("click", () => {
      const at = Number(b.dataset.crumb);
      pendingFolderId = "";
      folderPath = folderPath.slice(0, at + 1);
      loadFolder();
    })
  );
}

function countsText(item) {
  if (!item.counts) return "";
  const { folders, videos, pdfs, tests } = item.counts;
  const bits = [];
  if (folders) bits.push(`${folders} folders`);
  if (videos) bits.push(`${videos} videos`);
  if (pdfs) bits.push(`${pdfs} PDFs`);
  if (tests) bits.push(`${tests} tests`);
  return bits.join(" · ");
}

function itemHtml(item) {
  const icon = item.kind === "folder" ? "📁" : item.kind === "pdf" ? "📄" : item.kind === "test" ? "📝" : "▶️";
  const meta =
    item.kind === "folder"
      ? countsText(item) || "Folder"
      : item.kind === "test"
        ? "Mock test"
        : item.kind === "pdf"
          ? item.locked ? "Locked PDF · purchase required" : "PDF notes"
          : item.locked && !item.purchased
            ? "Locked lecture · purchase required"
            : [item.duration && item.duration !== "0" ? esc(item.duration) : "", item.live ? "Live" : "Lecture"].filter(Boolean).join(" · ");
  return `<article class="nt-card" data-item="${esc(item.id)}" tabindex="0" role="button" aria-label="${esc(item.title)}">
    ${item.thumbnail ? `<img class="nt-thumb" src="${esc(item.thumbnail)}" alt="" loading="lazy" />` : ""}
    <span class="nt-kind">${icon} ${esc(item.kind)}</span>
    <strong>${esc(item.title)}</strong>
    <span class="nt-meta">${esc(meta)}</span>
  </article>`;
}

function renderFolderItems(items) {
  folderItems = normalizeViewItems(items);
  const content = $("#ntContent");
  content.innerHTML = folderItems.map(itemHtml).join("");
  content.querySelectorAll("[data-item]").forEach((el) => {
    // dataset is always a string; older cached rows could have numeric ids.
    const item = folderItems.find((x) => String(x.id) === el.dataset.item);
    const act = () => item && openItem(item);
    el.addEventListener("click", act);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter") act();
    });
  });
}

/** A deep link may name a folder without supplying its breadcrumb label.
 *  Resolve a direct child from the folder listing we already have, then use
 *  the normal folder loader. If the id is not a direct child, still try it
 *  directly rather than silently showing the catalogue or root forever. */
function consumePendingFolder(items) {
  if (!pendingFolderId) return false;
  const requested = pendingFolderId;
  pendingFolderId = "";
  const target = items.find((item) => String(item.id) === requested);
  folderPath = [...folderPath, target?.kind === "folder"
    ? { id: target.id, name: target.title }
    : { id: requested, name: "Folder" }];
  loadFolder();
  return true;
}

async function loadFolder() {
  if (!course) return;
  const serial = ++folderRequestSerial;
  const courseId = String(course.id);
  const folder = folderPath[folderPath.length - 1];
  if (!folder) return;
  // A slow response for Root/Maths must never paint over Science (or a
  // newer folder the reader opened meanwhile). Every await checks this.
  const isCurrent = () =>
    serial === folderRequestSerial &&
    String(course?.id ?? "") === courseId &&
    String(folderPath[folderPath.length - 1]?.id ?? "") === String(folder.id);

  renderCrumbs();
  // Instant paint: the tree this browser saw last time goes up immediately.
  const remembered = normalizeViewItems(recallTree(courseId, folder.id));
  if (remembered.length) {
    renderFolderItems(remembered);
    if (consumePendingFolder(remembered)) return;
    $("#ntContentStatus").textContent = `${remembered.length} item${remembered.length === 1 ? "" : "s"} · saved`;
  } else {
    folderItems = [];
    $("#ntContentStatus").textContent = "Loading…";
    $("#ntContent").innerHTML = Array.from({ length: 6 }, () => `<div class="nt-skel"></div>`).join("");
  }
  try {
    let d = await folderApi(`view=content&course=${encodeURIComponent(courseId)}&folder=${encodeURIComponent(folder.id)}`);
    if (!isCurrent()) return;
    if (!d.success && !d.empty) {
      // The browser can reach the host the Worker cannot — and unlike the
      // Worker, it can POST too (their app posts this call). Whether or
      // not the server said needsDirect, try the exact call shapes the
      // upstream's own app uses, GET form and POST form, direct and
      // through the relays, in turn.
      const params = { course_id: courseId, folder_id: String(folder.id), parent_course_id: "0", page: "1", limit: "200", is_free: "0" };
      const getUrl = `https://apps.nexthope.sbs/nexttopper/api/all-content?${new URLSearchParams(params)}`;
      const postSpec = { url: "https://apps.nexthope.sbs/nexttopper/api/all-content", body: params };
      const urls = d.needsDirect && Array.isArray(d.directUrls) && d.directUrls.length ? d.directUrls : [getUrl];
      const posts = d.needsDirect && Array.isArray(d.directPosts) && d.directPosts.length ? d.directPosts : [postSpec];
      const liveJson = await ntDirectFetch(urls, posts);
      if (!isCurrent()) return;
      const live = normalizeViewItems(ntBrowserItemList(liveJson));
      if (live.length) {
        d = { success: true, total: live.length, items: live };
        rememberTree(courseId, folder.id, live);
      } else if (d.needsDirect || d.status) {
        // The upstream answered nothing to any path — if it answered a
        // definitive 404/empty before, keep that honest "empty"; else
        // say the fetch itself failed.
        if (d.empty || d.status === 404) d = { success: false, empty: true };
        else d = { success: false, error: d.error || "Upstream ne koi jawab nahi diya" };
      }
    }
    if (!isCurrent()) return;
    if (!d.success) {
      folderItems = [];
      $("#ntContent").innerHTML = `<div class="nt-empty">${esc(
        d.empty
          ? "Is folder mein abhi kuch nahi hai — upstream khaali hai."
          : `Content nahi mila${d.error ? ` (${d.error})` : ""} — ↻ se dobara try karo.`
      )}</div>`;
      $("#ntContentStatus").textContent = "";
      if (!d.empty) {
        const again = document.createElement("button");
        again.className = "nt-chip";
        again.type = "button";
        again.textContent = "↻ Dobara try karo";
        again.style.margin = "12px auto 0";
        again.addEventListener("click", () => loadFolder());
        $("#ntContent").appendChild(again);
      }
      return;
    }
    const items = normalizeViewItems(d.items);
    renderFolderItems(items);
    rememberTree(courseId, folder.id, folderItems);
    if (consumePendingFolder(items)) return;
    $("#ntContentStatus").textContent = `${folderItems.length} item${folderItems.length === 1 ? "" : "s"}`;
  } catch (err) {
    if (!isCurrent()) return;
    const why = String(err?.message || err || "").slice(0, 120);
    if (folderItems.length) {
      $("#ntContentStatus").textContent = `${folderItems.length} item${folderItems.length === 1 ? "" : "s"} · saved list — refresh nahi hua: ${why || "connection"}`;
      return;
    }
    $("#ntContentStatus").textContent = "";
    $("#ntContent").innerHTML = `<div class="nt-empty">Content load nahi hua — ${why || "connection check karo"}.</div>`;
  }
}

async function openCourse(id, folderId = "") {
  course = courses.find((c) => String(c.id) === String(id)) || { id, title: `Course ${id}`, thumbnail: "", class: "" };
  pendingFolderId = folderId && String(folderId) !== "0" ? String(folderId) : "";
  folderPath = [{ id: "0", name: "Root" }];
  show("#ntCourse");
  $("#ntCourseTitle").textContent = course.title;
  $("#ntCourseMeta").textContent = [course.class, "Next Toppers"].filter(Boolean).join(" · ");
  const thumb = $("#ntCourseThumb");
  if (course.thumbnail) {
    thumb.src = course.thumbnail;
    thumb.hidden = false;
  } else thumb.hidden = true;
  $("#ntOverview").hidden = true;
  window.scrollTo({ top: 0 });
  // Overview is garnish: the folder tree must not wait on it.
  loadFolder();
  try {
    let d = await api(`view=details&course=${encodeURIComponent(course.id)}`);
    if (!d.success) {
      const params = { course_id: String(course.id), parent_course_id: "1" };
      const urls = d.needsDirect && Array.isArray(d.directUrls) && d.directUrls.length
        ? d.directUrls
        : [`https://apps.nexthope.sbs/nexttopper/api/course-details?${new URLSearchParams(params)}`];
      const posts = d.needsDirect && Array.isArray(d.directPosts) && d.directPosts.length
        ? d.directPosts
        : [{ url: "https://apps.nexthope.sbs/nexttopper/api/course-details", body: params }];
      const json = await ntDirectFetch(urls, posts);
      if (json) {
        const data = json.data ?? json;
        let details = null;
        if (Array.isArray(data)) {
          const tab = data.find((x) => x?.type === "overview" || String(x?.title || "").toLowerCase() === "overview") || data[0];
          const section = tab?.data?.find?.((l) => l?.layout_type === "details");
          details = section?.layout_data?.[0] || null;
        } else if (data && typeof data === "object") details = data;
        if (details) d = { success: true, course: { id: course.id, title: String(details.title || "").trim(), thumbnail: String(details.thumbnail || "").trim(), description: String(details.description || "").trim() } };
      }
    }
    const desc = d?.course?.description?.trim();
    if (d.success && desc) {
      const el = $("#ntOverview");
      el.textContent = desc.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (el.textContent) el.hidden = false;
      if (d.course.title) $("#ntCourseTitle").textContent = d.course.title;
      if (d.course.thumbnail && thumb.hidden) {
        thumb.src = d.course.thumbnail;
        thumb.hidden = false;
      }
    }
  } catch {
    /* overview is garnish */
  }
}

/** Open a shared course/folder URL once the catalogue has loaded. The
 *  player’s “Back to batch” link already uses ?course=<id>; accepting the
 *  optional folder id makes those links useful for a subject as well. */
function openInitialDeepLink() {
  if (deepLinkChecked) return;
  deepLinkChecked = true;
  let params;
  try { params = new URLSearchParams(location.search); } catch { return; }
  const courseId = params.get("course");
  if (!courseId) return;
  void openCourse(courseId, params.get("folder") || "");
}

/* ---------------- playback ---------------- */

function stopPlayer() {
  const v = $("#ntVideo");
  try {
    v.pause();
    v.removeAttribute("src");
    v.load();
  } catch {
    /* already stopped */
  }
  if (hls) {
    try {
      hls.destroy();
    } catch {
      /* gone */
    }
    hls = null;
  }
  const f = $("#ntFrame");
  f.hidden = true;
  f.removeAttribute("src");
  v.hidden = false;
}

function ntBrowserDeepFind(node, depth = 0) {
  if (!node || depth > 6) return "";
  if (typeof node === "string") return /^https?:\/\/\S+\.(?:m3u8|mpd|mp4|pdf)(?:\?\S*)?$/i.test(node.trim()) ? node.trim() : "";
  if (Array.isArray(node)) {
    for (const x of node) {
      const hit = ntBrowserDeepFind(x, depth + 1);
      if (hit) return hit;
    }
    return "";
  }
  if (typeof node === "object") {
    for (const k of ["file_url", "url", "m3u8_url", "stream_url", "link"]) {
      const hit = ntBrowserDeepFind(node[k], depth + 1);
      if (hit) return hit;
    }
    for (const val of Object.values(node)) {
      const hit = ntBrowserDeepFind(val, depth + 1);
      if (hit) return hit;
    }
  }
  return "";
}

async function openItem(item) {
  if (!item) return;
  if (item.kind === "folder") {
    pendingFolderId = "";
    folderPath = [...folderPath, { id: item.id, name: item.title }];
    loadFolder();
    return;
  }
  if (item.kind === "pdf") {
    if (item.locked && !item.purchased) {
      const status = $("#ntContentStatus");
      status.textContent = "Ye PDF upstream par locked hai (purchase required). ";
      if (item.dynamicLink) {
        const link = document.createElement("a");
        link.href = item.dynamicLink;
        link.target = "_blank";
        link.rel = "noopener";
        link.textContent = "Upstream link kholo";
        status.appendChild(link);
      }
      return;
    }
    $("#ntContentStatus").textContent = "PDF ka address la rahe hain…";
    try {
      let d = await api(
        `view=play&course=${encodeURIComponent(course.id)}&content=${encodeURIComponent(item.id)}&file=${encodeURIComponent(item.fileUrl || "")}&download=${encodeURIComponent(item.downloadUrl || "")}&locked=${item.locked ? "1" : "0"}&purchased=${item.purchased ? "1" : "0"}&dynamic=${encodeURIComponent(item.dynamicLink || "")}`
      );
      if (!d.success && d.needsDirect) {
        // The upstream's content-details endpoint answers a browser even
        // when it challenges the Worker — ask it directly for the PDF.
        const json = await ntDirectFetch(d.directUrls, d.directPosts);
        const url = ntBrowserDeepFind(json);
        if (url) d = { success: true, kind: "pdf", url, proxyUrl: `/api/media?url=${encodeURIComponent(url)}` };
      }
      if (!d.success || !(d.proxyUrl || d.url)) throw new Error(d.error || "no address");
      window.open(d.proxyUrl || d.url, "_blank", "noopener");
      $("#ntContentStatus").textContent = "";
    } catch (err) {
      $("#ntContentStatus").textContent = `Is PDF ka address nahi mila: ${err.message}`;
    }
    return;
  }
  if (item.kind === "test") {
    $("#ntContentStatus").textContent = "Tests abhi ArsVibe par nahi chalte — yeh sirf listing hai.";
    return;
  }
  // A lock is an authorization boundary, not a metadata detail. Never open
  // the direct-file/browser-resolver path for an unpurchased locked leaf.
  if (item.locked && !item.purchased) {
    $("#ntContentStatus").textContent = "Ye content upstream par locked hai (purchase required).";
    return;
  }
  // video → the dedicated upgraded player page (quality / speed /
  // audio menus, stream console, resume, up-next). Production catalogues
  // hand playback to the requested Vercel player; local dev stays local.
  const folder = folderPath[folderPath.length - 1];
  const qs = new URLSearchParams({
    course: course.id,
    content: item.id,
    vdc: item.vdcId || "",
    file: item.fileUrl || "",
    download: item.downloadUrl || "",
    title: item.title,
    folder: folder?.id || "0",
    courseTitle: course.title || "",
    locked: item.locked ? "1" : "0",
    purchased: item.purchased ? "1" : "0",
    drm: item.drm ? "1" : "0",
  });
  location.href = ntPlayerUrl(qs.toString(), "/ntwatch");
}

/* ---------------- wiring ---------------- */

$("#ntSearch").addEventListener("input", renderGrid);
$("#ntSavedTab").addEventListener("click", () => {
  savedOnly = !savedOnly;
  $("#ntSavedTab").classList.toggle("on", savedOnly);
  renderGrid();
});
$("#ntBack").addEventListener("click", () => show("#ntCatalogue"));
$("#ntWatchBack").addEventListener("click", () => {
  stopPlayer();
  show("#ntCourse");
});
paintSavedCounts();
loadCatalogue();
