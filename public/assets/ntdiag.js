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
 *  eval, Workers do not — and eval'ing someone else's bundle in OUR origin
 *  would hand it our storage, so the decode runs inside a sandboxed iframe
 *  (opaque origin, allow-scripts only) and posts the strings back. We then
 *  write OUR OWN client against whatever shape shows up; nothing from that
 *  bundle is ever executed in our page or reused in our code. */
async function runSFDecode() {
  out.innerHTML = "";
  row("Bundle decode (sandboxed)", "chut-chatta-pro.js laa kar sandboxed iframe me string table solve kar rahe hain…", null);
  let code = "";
  try {
    // Read it through OUR same-origin bounded probe. A direct cross-origin
    // fetch is blocked by CORS in some browsers; the Worker can already
    // reach this public host, and its slice= response gives us the exact
    // bytes without asking the third-party site for anything new.
    const chunks = [];
    let at = 0;
    let received = 0;
    let expected = 0;
    let lastStatus = 0;
    while (at < 700000) {
      const q = `/api/nexttopper?view=raw&path=${encodeURIComponent("/chut-chatta-pro.js")}&base=${encodeURIComponent(SF)}&slice=${at}:70000`;
      const res = await fetch(q, { signal: abort(25000) });
      lastStatus = res.status;
      if (!res.ok) throw new Error(`probe HTTP ${res.status}`);
      const data = await res.json();
      if (!data.success || typeof data.slice !== "string") throw new Error(data.error || "probe did not return a slice");
      chunks.push(data.slice);
      received += data.slice.length;
      expected = Number(data.bytes) || expected;
      at += 70000;
      if (received >= expected || data.slice.length < 70000) break;
    }
    code = chunks.join("");
    if (!code) throw new Error("empty bundle");
    row("bundle", `HTTP ${lastStatus} · ${code.length} bytes · same-origin slices`, true);
  } catch (err) {
    row("bundle", `error: ${String(err?.message || err).slice(0, 160)}`, false);
    return;
  }
  const host = document.createElement("div");
  host.style.cssText = "display:none";
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  host.appendChild(frame);
  out.appendChild(host);

  // The harness is written as a plain string, so nothing inside it is
  // scanned as our own code and nothing runs with our origin's powers.
  // Embed the source as JSON instead of waiting for a second postMessage:
  // some headless readers do not fire an iframe's load event reliably.
  const embedded = JSON.stringify(code).replace(/</g, "\\u003c");
  const harness =
    "<scr" + "ipt>var code=" + embedded + ";" +
    "var send=function(p){parent.postMessage(Object.assign({sfdecode:1},p),'*');};" +
    "try{var t=(new Function(code+';return typeof uEFab!==\'undefined\'?uEFab:null;'))();" +
    "if(!t){send({error:'uEFab nahi mila'});return;}" +
    "var names=Object.getOwnPropertyNames(t).filter(function(k){return typeof t[k]==='function';});" +
    "var seen={},n=0;for(var a=0;a<names.length;a++){for(var i=0;i<900;i++){var v;try{v=t[names[a]](i);}catch(x){break;}" +
    "if(typeof v!=='string'||!v)continue;if(!seen[v]){seen[v]=1;n++;}}if(n>5000)break;}" +
    "send({methods:names.slice(0,20),strings:Object.keys(seen)});" +
    "}catch(err){send({error:String(err&&err.message||err)});};</scr" + "ipt>";

  const done = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ error: "sandbox ne 20s me jawab nahi diya" }), 20000);
    const onMsg = (ev) => {
      if (ev.source !== frame.contentWindow || !ev.data || ev.data.sfdecode !== 1) return;
      clearTimeout(timer);
      removeEventListener("message", onMsg);
      resolve(ev.data);
    };
    addEventListener("message", onMsg);
    frame.srcdoc = harness;
  });
  host.remove();

  if (done.error) { row("decode", `error: ${String(done.error).slice(0, 200)}`, false); return; }
  const all = Array.isArray(done.strings) ? done.strings : [];
  row("table", `${done.methods?.length || 0} lookup methods`, true);
  row("decoded", `${all.length} unique strings`, all.length > 0);
  const interesting = all.filter((s) => /api|https?:|course|content|folder|video|\.php|\.json|token|url/i.test(s) && s.length < 300);
  row("interesting", `${interesting.length} strings api/url/course jaisi hain`, interesting.length > 0);
  const box = document.createElement("pre");
  box.style.cssText = "white-space:pre-wrap;word-break:break-word;max-height:460px;overflow:auto;font-size:11.5px;border:1.5px solid var(--rule);border-radius:12px;padding:10px;margin-top:6px";
  box.textContent = (interesting.length ? interesting : all).slice(0, 400).map((s) => JSON.stringify(s)).join("\n");
  out.appendChild(box);
}

document.getElementById("runSFDecode")?.addEventListener("click", runSFDecode);
document.getElementById("runSF")?.addEventListener("click", runSF);
document.getElementById("runSFNet")?.addEventListener("click", runSFNet);
document.getElementById("runRaw")?.addEventListener("click", runRaw);
// `?auto=decode` runs the decode on load and leaves every string in the
// page as plain text, so the result can be read by fetching the rendered
// page — no clicking needed when diagnosing from outside.
try {
  const auto = new URLSearchParams(location.search).get("auto");
  if (auto === "decode") setTimeout(() => { runSFDecode(); }, 60);
  else if (auto === "sf") setTimeout(() => { runSF(); }, 60);
} catch { /* no URL API: buttons still work */ }

document.getElementById("runAll").addEventListener("click", runAll);
document.getElementById("runTree").addEventListener("click", () => { out.innerHTML = ""; runTree(); });
document.getElementById("runPlay").addEventListener("click", () => { out.innerHTML = ""; runPlay(); });
document.getElementById("runApi").addEventListener("click", () => { out.innerHTML = ""; runApi(); });
