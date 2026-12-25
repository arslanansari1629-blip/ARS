/* Next Toppers diagnostics: runs every hop from the BROWSER (not the
   server) and prints the exact status of each. This is the page to
   open when "content is not loading" — it shows which leg refuses. */

const out = document.getElementById("out");
const HOST = "https://apps.nexthope.sbs";
const RELAYS = [
  ["direct", (u) => u],
  ["allorigins", (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`],
  ["corsproxy.io", (u) => `https://corsproxy.io/?url=${encodeURIComponent(u)}`],
  ["codetabs", (u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`],
];

function row(title, detail, good) {
  const el = document.createElement("div");
  el.className = "row " + (good === true ? "ok" : good === false ? "bad" : "");
  el.innerHTML = `<b>${title}</b><span class="muted">${detail}</span>`;
  out.appendChild(el);
  return el;
}

function abort(ms) {
  try { return AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined; } catch { return undefined; }
}

async function tryGet(label, url) {
  for (const [name, wrap] of RELAYS) {
    try {
      const res = await fetch(wrap(url), { headers: { Accept: "application/json, */*" }, signal: abort(12000) });
      const text = await res.text();
      let head = text.slice(0, 160).replace(/</g, "&lt;");
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* not json */ }
      const isChallenge = /Just a moment|cf_chl|challenge-platform/i.test(text);
      const good = res.ok && !!parsed && !isChallenge;
      row(`${label} → ${name}`, `HTTP ${res.status} · ${isChallenge ? "CLOUDFLARE CHALLENGE" : parsed ? "JSON mila" : "JSON nahi"} · ${head}`, good);
      if (good) return parsed;
    } catch (err) {
      row(`${label} → ${name}`, `network error: ${String(err?.message || err).slice(0, 140)}`, false);
    }
  }
  return null;
}

async function tryPost(label, url, body) {
  for (const [name, wrap] of RELAYS) {
    try {
      const res = await fetch(wrap(url), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, */*" },
        body: JSON.stringify(body),
        signal: abort(12000),
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* not json */ }
      const isChallenge = /Just a moment|cf_chl|challenge-platform/i.test(text);
      const good = res.ok && !!parsed && !isChallenge;
      row(`${label} POST → ${name}`, `HTTP ${res.status} · ${isChallenge ? "CLOUDFLARE CHALLENGE" : parsed ? "JSON mila" : "JSON nahi"} · ${text.slice(0, 140).replace(/</g, "&lt;")}`, good);
      if (good) return parsed;
    } catch (err) {
      row(`${label} POST → ${name}`, `network error: ${String(err?.message || err).slice(0, 140)}`, false);
    }
  }
  return null;
}

async function runTree() {
  row("— Folder tree (course 264, folder 0) —", "GET aur POST dono try honge", null);
  const get = `${HOST}/nexttopper/api/all-content?course_id=264&folder_id=0&parent_course_id=0&page=1&limit=50&is_free=0`;
  await tryGet("all-content GET", get);
  await tryPost("all-content", `${HOST}/nexttopper/api/all-content`, { course_id: "264", folder_id: "0", parent_course_id: "0", page: "1", limit: "50", is_free: "0" });
}

async function runPlay() {
  row("— Playback (Human Eye and Colourful World | L2) —", "vc + content-details + playlist", null);
  const vc = await tryGet("vc resolver", `${HOST}/nexttopper/api/vc?4960144_0_9128977881785673`);
  const url = (() => {
    try {
      return vc?.data?.data?.link?.file_url || "";
    } catch { return ""; }
  })();
  if (url) {
    row("stream url mila", url, true);
    try {
      const res = await fetch(`/api/nexttopper?view=playlist&u=${encodeURIComponent(url)}`, { signal: abort(15000) });
      const text = await res.text();
      row("ArsVibe playlist proxy", `HTTP ${res.status} · ${text.slice(0, 120).replace(/</g, "&lt;")}`, res.ok && text.startsWith("#EXTM3U"));
    } catch (err) {
      row("ArsVibe playlist proxy", `error: ${err.message}`, false);
    }
  } else {
    row("stream url nahi mila", "vc resolver se file_url nahi aaya", false);
  }
  await tryGet("content-details", `${HOST}/nexttopper/api/content-details?course_id=264&content_id=37217&parent_course_id=0&vdc_id=4960144_0_9128977881785673`);
}

async function runApi() {
  row("— ArsVibe API (server side) —", "hamare Worker ka jawab", null);
  for (const [label, u] of [
    ["batches", "/api/nexttopper?view=batches"],
    ["content 264/0", "/api/nexttopper?view=content&course=264&folder=0"],
    ["content 264/23538", "/api/nexttopper?view=content&course=264&folder=23538"],
    ["play (vdc)", "/api/nexttopper?view=play&vdc=4960144_0_9128977881785673&course=264&content=37217"],
  ]) {
    try {
      const res = await fetch(u, { headers: { Accept: "application/json" }, signal: abort(20000) });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* not json */ }
      const good = res.ok && parsed && parsed.success !== false;
      row(label, `HTTP ${res.status} · ${text.slice(0, 180).replace(/</g, "&lt;")}`, good);
    } catch (err) {
      row(label, `error: ${String(err?.message || err).slice(0, 140)}`, false);
    }
  }
}

async function runAll() {
  out.innerHTML = "";
  row("Device", `${navigator.userAgent.slice(0, 160)}`, null);
  await runTree();
  await runPlay();
  await runApi();
  row("Ho gaya", "Sab results upar hain — agar kuch laal hai to wahi problem hai.", true);
}

/** Raw shape viewer: prints the upstream's EXACT response so the parser
 * gap can be seen with human eyes instead of guessed at. */
async function runRaw() {
  out.innerHTML = "";
  const get = `${HOST}/nexttopper/api/all-content?course_id=264&folder_id=0&parent_course_id=0&page=1&limit=50&is_free=0`;
  const body = { course_id: "264", folder_id: "0", parent_course_id: "0", page: "1", limit: "50", is_free: "0" };
  for (const [label, url, method] of [["GET", get, "GET"], ["POST", `${HOST}/nexttopper/api/all-content`, "POST"]]) {
    for (const [name, wrap] of RELAYS) {
      try {
        const opts = { headers: { Accept: "application/json, */*" }, signal: abort(12000) };
        if (method === "POST") { opts.method = "POST"; opts.headers = { "Content-Type": "application/json", Accept: "application/json, */*" }; opts.body = JSON.stringify(body); }
        const res = await fetch(wrap(url), opts);
        const text = await res.text();
        const isChallenge = /Just a moment|cf_chl|challenge-platform/i.test(text);
        row(`RAW ${label} → ${name}`, `HTTP ${res.status} · ${isChallenge ? "CHALLENGE" : "body neeche"} · ${text.length} bytes`, res.ok && !isChallenge);
        if (res.ok && !isChallenge) {
          const pre = document.createElement("pre");
          pre.style.cssText = "white-space:pre-wrap;font-size:11px;max-height:400px;overflow:auto;background:var(--card-2);padding:10px;border-radius:10px;border:1px solid var(--rule)";
          pre.textContent = text.slice(0, 6000);
          out.appendChild(pre);
          return;
        }
      } catch (err) {
        row(`RAW ${label} → ${name}`, `error: ${String(err?.message || err).slice(0, 140)}`, false);
      }
    }
  }
  row("RAW", "Kisi bhi hop se JSON nahi mila — upar rows me reason hai.", false);
}

/* ---- the alternate source: nt.streamfiles.eu.org (challenge-free) ---- */
const SF = "https://nt.streamfiles.eu.org";
const SF_COURSE = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6IndiOFp5eGh3MEtLTDF3NWc2MWRPL1E9PSIsImV4cCI6MTc5ODIwODQzOH0.WxmWNs8JgaFP3Po4oSw1Opm4aJsnzVnNEOl-BbDmeVY";

async function runSF() {
  out.innerHTML = "";
  row("— nt.streamfiles.eu.org (challenge-free relay) —", "root + course page + JS bundle", null);
  for (const [label, u] of [
    ["root", `${SF}/`],
    ["course 264 (user ka link)", `${SF}/#/course/${SF_COURSE}`],
    ["JS bundle", `${SF}/chut-chatta-pro.js`],
  ]) {
    try {
      const res = await fetch(u, { headers: { Accept: "*/*" }, signal: abort(12000) });
      const text = await res.text();
      const isChallenge = /Just a moment|cf_chl|challenge-platform/i.test(text);
      row(label, `HTTP ${res.status} · ${text.length} bytes · ${isChallenge ? "CHALLENGE" : "plain mila"}`, res.ok && !isChallenge);
    } catch (err) {
      row(label, `error: ${String(err?.message || err).slice(0, 140)}`, false);
    }
  }
  // Guess the API endpoints this app calls. A 200 with JSON = found.
  const guesses = [
    `/api/courses`, `/api/course`, `/api/course/${SF_COURSE}`, `/api/courses/${SF_COURSE}`,
    `/api/v1/courses`, `/api/v1/course`, `/api/v1/course/${SF_COURSE}`,
    `/api/content`, `/api/contents`, `/api/folder`, `/api/folders`, `/api/video`, `/api/play`,
    `/api/data`, `/api/index.php`, `/api/?action=courses`, `/api/?action=course`,
    `/backend/api/courses`, `/backend/api/course`, `/api/course.php?id=${SF_COURSE}`,
    `/courses`, `/course`, `/course/${SF_COURSE}`, `/data/courses.json`, `/courses.json`,
  ];
  for (const g of guesses) {
    try {
      const res = await fetch(SF + g, { headers: { Accept: "application/json, */*" }, signal: abort(8000) });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* not json */ }
      const isChallenge = /Just a moment|cf_chl/i.test(text);
      if (parsed && typeof parsed === "object" && !isChallenge) {
        row(`API MILA: ${g}`, `HTTP ${res.status} · ${JSON.stringify(parsed).slice(0, 200).replace(/</g, "&lt;")}`, true);
      } else {
        row(`✗ ${g}`, `HTTP ${res.status} · ${text.slice(0, 60).replace(/</g, "&lt;")}`, false);
      }
    } catch (err) {
      row(`✗ ${g}`, `error: ${String(err?.message || err).slice(0, 100)}`, false);
    }
  }
}

/** Captures what an embedded copy of the page fetches, by loading it in
 * a same-origin-free iframe and watching what it does — the honest way
 * to learn a public app's endpoint shapes without copying its code. */
async function runSFNet() {
  out.innerHTML = "";
  row("API call capture", "Neeche ek iframe khulega — usme course page load hoga. Jo bhi network request kare, wo yahan dikhegi. Kuch seconds ruko.", null);
  const seen = new Map();
  const host = document.createElement("div");
  host.style.cssText = "border:1.5px solid var(--rule);border-radius:14px;overflow:hidden;margin-top:8px";
  const frame = document.createElement("iframe");
  frame.style.cssText = "width:100%;height:420px;border:0;background:#fff";
  frame.src = `${SF}/#/course/${SF_COURSE}`;
  host.appendChild(frame);
  out.appendChild(host);
  // Same-origin frames only — this one is cross-origin, so instead we
  // install a Performance observer, which DOES see cross-origin fetch
  // URLs the page made (as resource entries), no code access needed.
  const mark = performance.now();
  const poll = async () => {
    const entries = performance.getEntriesByType("resource").filter((e) => e.startTime > mark - 50 && e.name.includes("streamfiles"));
    for (const e of entries) {
      if (seen.has(e.name)) continue;
      seen.set(e.name, e);
      row(`request: ${e.name.replace(SF, "")}`, `type ${e.initiatorType} · ${Math.round(e.duration)}ms`, true);
    }
  };
  const timer = setInterval(poll, 1000);
  setTimeout(() => { clearInterval(timer); poll(); row("capture band", `${seen.size} request(s) dikhi — agar khaali hai to browser ne block kiya hoga.`, seen.size > 0); }, 12000);
}

/** The bundle keeps every string in an XOR table, so the endpoint paths
 *  it talks to can only be read by resolving that table. Browsers allow
 *  eval, Workers do not — so the decode happens right here, in the page,
 *  and prints only the readable strings. We then write OUR OWN client
 *  against whatever shape shows up; nothing from that bundle is reused. */
async function runSFDecode() {
  out.innerHTML = "";
  row("Bundle decode (browser)", "chut-chatta-pro.js laa kar uski string table solve kar rahe hain…", null);
  let code = "";
  try {
    const res = await fetch(`${SF}/chut-chatta-pro.js`, { signal: abort(20000) });
    code = await res.text();
    row("bundle", `HTTP ${res.status} · ${code.length} bytes`, res.ok);
  } catch (err) {
    row("bundle", `error: ${String(err?.message || err).slice(0, 160)}`, false);
    return;
  }
  let table = null;
  try {
    // eslint-disable-next-line no-new-func
    table = new Function(`${code}\n;return typeof uEFab!=="undefined"?uEFab:null;`)();
  } catch (err) {
    row("table", `eval error: ${String(err?.message || err).slice(0, 200)}`, false);
    return;
  }
  if (!table) { row("table", "uEFab nahi mila — bundle badal gaya hoga.", false); return; }
  const methods = Object.getOwnPropertyNames(table).filter((k) => typeof table[k] === "function");
  row("table", `${methods.length} lookup methods: ${methods.slice(0, 12).join(", ")}`, true);
  const seen = new Set();
  for (const name of methods) {
    for (let i = 0; i < 900; i++) {
      let v;
      try { v = table[name](i); } catch { break; }
      if (typeof v !== "string" || !v) continue;
      seen.add(v);
    }
    if (seen.size > 5000) break;
  }
  const all = [...seen];
  row("decoded", `${all.length} unique strings`, all.length > 0);
  const interesting = all.filter((s) => /api|https?:|course|content|folder|video|\.php|\.json|token|url/i.test(s) && s.length < 300);
  row("interesting", `${interesting.length} strings api/url/course jaisi hain`, interesting.length > 0);
  const box = document.createElement("pre");
  box.style.cssText = "white-space:pre-wrap;word-break:break-word;max-height:460px;overflow:auto;font-size:11.5px;border:1.5px solid var(--rule);border-radius:12px;padding:10px;margin-top:6px";
  box.textContent = interesting.slice(0, 400).map((s) => JSON.stringify(s)).join("\n");
  out.appendChild(box);
}

document.getElementById("runSFDecode")?.addEventListener("click", runSFDecode);
document.getElementById("runSF")?.addEventListener("click", runSF);
document.getElementById("runSFNet")?.addEventListener("click", runSFNet);
document.getElementById("runRaw")?.addEventListener("click", runRaw);
document.getElementById("runAll").addEventListener("click", runAll);
document.getElementById("runTree").addEventListener("click", () => { out.innerHTML = ""; runTree(); });
document.getElementById("runPlay").addEventListener("click", () => { out.innerHTML = ""; runPlay(); });
document.getElementById("runApi").addEventListener("click", () => { out.innerHTML = ""; runApi(); });
