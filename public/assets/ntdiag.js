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

document.getElementById("runRaw")?.addEventListener("click", runRaw);
document.getElementById("runAll").addEventListener("click", runAll);
document.getElementById("runTree").addEventListener("click", () => { out.innerHTML = ""; runTree(); });
document.getElementById("runPlay").addEventListener("click", () => { out.innerHTML = ""; runPlay(); });
document.getElementById("runApi").addEventListener("click", () => { out.innerHTML = ""; runApi(); });
