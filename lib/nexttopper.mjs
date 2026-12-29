import { readDoc, writeDoc } from "./store.mjs";
/**
 * The Next Toppers section's upstream client.
 *
 * `/nexttopper` is a third platform on this site, modelled on the
 * Allen stack (lib/allen.mjs) and pointed at the Nexthope backend
 * that serves Allen — apps.nexthope.sbs since the stack moved
 * there (stream.nexthope.sbs died first, then streamhope.cc.cd
 * began redirecting every path to the new homepage in December
 * 2026).
 *
 * The public Cloudflare zone of apps.nexthope.sbs answers 530 to
 * POSTs and to datacenter fetches of /nexttopper/* (measured live,
 * December 2026: the root homepage loads, the catalogue API does
 * not, and the old mirror hosts only answer with a redirect stub),
 * so the frontend API is reached two ways, in order:
 *
 *   1. direct — POST /nexttopper/api/<endpoint> on each base (the
 *      historical route, still tried first: if the zone recovers,
 *      this is the fastest answer and the only one that sees 404s);
 *   2. public CORS relays — GET /nexttopper/api/<endpoint>?k=v…,
 *      the same body fields as query params (the upstream accepts
 *      GET on all-courses — verified live), through the same
 *      allorigins / codetabs relays the signing ladder already
 *      rides (lib/http.mjs RELAY_BASE). This is what keeps the
 *      catalogue live today.
 *
 *   courses   /nexttopper/api/all-courses    {view_type,cat_id,page,limit,is_free}
 *   overview  /nexttopper/api/course-details {course_id,parent_course_id}
 *   content   /nexttopper/api/all-content    {course_id,folder_id,parent_course_id,page,limit,is_free}
 *
 * A course page is a tree: folder_id "0" is the root, folders open
 * into folders, and the leaves are videos (m3u8 / mp4 / YouTube —
 * some carry a `vdc_id`, i.e. VdoCipher), PDFs and tests. Their own
 * content parser (parseContentData / isFolderItem in content.html)
 * is mirrored in normalizeNtItem below — same file_type codes, same
 * content_counts badges — so what we list is what their app lists.
 *
 * A course id can arrive as "<id>-p<parent>"; the parent defaults
 * to "1" upstream, and all-content wants "0" when there is no real
 * parent. splitNtCourseId keeps that arithmetic in one place.
 *
 * `view=raw` / `view=apiprobe` are the discovery probes that found
 * this shape; they stay (whitelisted, bounded) as the five-minute
 * diagnosis for the next time the upstream changes its mind.
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

export function ntBase() {
  return String(process.env.NEXTTOPPER_API_BASE || process.env.ALLEN_API_BASE || "https://apps.nexthope.sbs").replace(/\/+$/, "");
}

const cache = new Map(); // key → { at, value }
const CACHE_MS = 5 * 60 * 1000;
// The catalogue gets the long memory: the upstream's Cloudflare
// zone fights datacenter IPs with a managed challenge (December
// 2026), so a live answer is a precious, rare thing — when one
// arrives it is kept for 30 minutes so everyone riding this Worker
// sees the real, fresh list instead of falling back to the built-in
// snapshot every five minutes. Everything else (folders, details)
// stays on the five-minute cadence.
const CATALOGUE_CACHE_MS = 30 * 60 * 1000;

async function cached(key, load, ttl = CACHE_MS) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await load();
  if (value.success) cache.set(key, { at: Date.now(), value });
  return value;
}

/** Mirror bases, in order: the operator's primary (apps.nexthope.sbs
 * since the December 2026 move), then the previous Nexthope hosts.
 * When one zone dies (stream.nexthope.sbs DNS broke 2026-11-27,
 * streamhope.cc.cd began redirecting to the new homepage in
 * December), the next answers. */
export function ntBases() {
  const list = [ntBase(), "https://apps.nexthope.sbs", "https://streamhope.cc.cd", "https://nt.nexthope.site"];
  return [...new Set(list.map((b) => String(b).replace(/\/+$/, "")))];
}

/** Public CORS relays that reach the catalogue from Cloudflare's
 * edge when the Nexthope zone 530s a direct call — the same two
 * relays the signing ladder already rides (lib/sign.mjs). GET only. */
export const NT_RELAYS = [
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  (u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`,
  (u) => `https://corsproxy.io/?url=${encodeURIComponent(u)}`,
  (u) => `https://api.allorigins.win/get?url=${encodeURIComponent(u)}`, // JSON-wrapped variant, parsed below
];

/** allorigins /get wraps the body as {contents: "<string>"} — unwrap that. */
export function unwrapRelayBody(body) {
  if (body && typeof body === "object" && typeof body.contents === "string" && !body.data && !Array.isArray(body)) {
    try {
      return JSON.parse(body.contents);
    } catch {
      return null;
    }
  }
  return body;
}

/** The catalogue API also answers plain GETs (same field names as
 * query params) — verified live against all-courses on the new host,
 * and what the relays below ride. /api/vc is GET-native upstream. */
export function ntGetUrl(base, endpoint, body = {}) {
  const qs = Object.entries(body)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
  return `${base}/nexttopper/api/${endpoint}${qs ? `?${qs}` : ""}`;
}

async function fetchJsonVia(url, headers, timeoutMs, method = "GET", body) {
  try {
    const opts = { headers, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) };
    if (method !== "GET") {
      opts.method = method;
      opts.body = body;
    }
    const res = await fetch(url, opts);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
      json = unwrapRelayBody(json);
    } catch {
      /* not JSON — callers treat as unusable */
    }
    return { url, status: res.status, ok: res.ok, body: json };
  } catch (err) {
    return { url, status: 0, ok: false, body: null, error: String(err?.message || err).slice(0, 160) };
  }
}

async function askPost(endpoint, body, timeoutMs = 20000, attempts = 2) {
  const bases = ntBases();
  let last = null;
  for (const base of bases) {
    const got = await askPostOn(base, endpoint, body, timeoutMs, attempts);
    // A 404 is upstream answering definitively ("no such course /
    // no content tree yet") — falling through to the slower legacy
    // bases only adds a dead-host timeout to every empty batch.
    if (got.ok || got.status === 404) return got;
    last = got;
  }
  // Every direct path failed on the transport (530 from the zone,
  // a timeout, DNS). A direct 404 is NOT that: it is upstream saying
  // the course/tree does not exist — definitive, never re-asked
  // through a relay (the relays cannot see our 404s, and the answer
  // would just get slower). Anything else retries through the public
  // relays with GET — the same way the signing ladder reaches its
  // own upstreams.
  if (last && last.status === 404) return last;
  const target = ntGetUrl(ntBase(), endpoint, body);
  const headers = { "User-Agent": UA, Accept: "application/json, */*" };
  for (const relay of NT_RELAYS) {
    const got = await fetchJsonVia(relay(target), headers, timeoutMs);
    if (got.ok && got.body && typeof got.body === "object") return { ...got, relayed: true };
    if (!last || !last.status || got.status) last = got;
  }
  return last || { url: target, status: 0, ok: false, body: null };
}

async function askPostOn(ntBase, endpoint, body, timeoutMs = 20000, attempts = 2) {
  const url = `${ntBase}/nexttopper/api/${endpoint}`;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const out = await fetchJsonVia(
      url,
      {
        "User-Agent": UA,
        "Content-Type": "application/json",
        Accept: "application/json, */*",
        Referer: `${ntBase}/nexttopper/content.html`,
        Origin: ntBase,
      },
      timeoutMs,
      "POST",
      JSON.stringify(body),
    );
    if (out.ok) return out;
    // 401/403/429 retry once more; a 404 or any other definitive
    // answer returns immediately so the caller can short-circuit.
    if (attempt === attempts - 1 || (out.status && ![401, 403, 429].includes(out.status) && out.status < 500)) return out;
    if (!out.status && attempt === attempts - 1) return out;
    await new Promise((r) => setTimeout(r, 350));
  }
  return { url, status: 0, ok: false, body: null };
}

/** "<id>-p<parent>" → { id, parent }; parent defaults to "1" like their app. */
export function splitNtCourseId(raw) {
  const s = String(raw || "").trim();
  if (!s.includes("-")) return { id: s, parent: "1" };
  const [id, rest] = s.split("-", 2);
  return { id, parent: rest?.startsWith("p") ? rest.slice(1) : rest || "1" };
}

export function normalizeNtCourse(raw = {}) {
  const id = String(raw.id ?? raw.course_id ?? "").trim();
  if (!id) return null;
  const title = String(raw.title || raw.name || `Course ${id}`).trim();
  // Class is read off the title ("10TH ABHAY…", "Class 12th Science",
  // "CUET (Science)") — the catalogue's main filter, like theirs.
  // Only an ordinal ("10th") or an explicit "Class N" counts: a bare
  // digit match also fires inside session years ("2026-27" → "Class
  // 6"), which misfiled every 26-27 batch the day the rail merged.
  const clsMatch = title.match(/class\s*(6|7|8|9|10|11|12)\b/i) || title.match(/(?<![0-9])(6|7|8|9|10|11|12)(?:th|st|nd|rd)\b/i);
  return {
    id,
    title,
    thumbnail: String(raw.thumbnail || raw.image || "").trim(),
    class: /cuet/i.test(title) ? "CUET" : /olympiad|ioqm|nsejs/i.test(title) ? "Olympiad" : clsMatch ? `Class ${clsMatch[1]}` : "All classes",
    price: String(raw.price ?? raw.course_price ?? "").trim(),
    parentId: String(raw.parent_course_id ?? raw.parent_id ?? "").trim(),
  };
}

function coursesFromBody(body) {
  const data = body?.data ?? body;
  if (Array.isArray(data)) {
    const layout = data.find((l) => l?.layout_type === "course_list_layout");
    if (layout) return Array.isArray(layout.list) ? layout.list : [];
    // An array of courses directly, or of layouts without the marker.
    if (data.length && (data[0]?.title || data[0]?.course_id)) return data;
    for (const l of data) if (Array.isArray(l?.list) && l.list.length) return l.list;
    return [];
  }
  if (Array.isArray(data?.list)) return data.list;
  if (Array.isArray(body?.courses)) return body.courses;
  return [];
}

async function ntCoursesPage(page, limit = 100) {
  const got = await askPost("all-courses", { view_type: "1", cat_id: "0", page: String(page), limit: String(limit), is_free: "0" });
  if (!got.ok) return { success: false, status: got.status, items: [], error: "The Next Toppers catalogue did not answer." };
  return { success: true, status: got.status, items: coursesFromBody(got.body).map(normalizeNtCourse).filter(Boolean) };
}

/**
 * Real courses the id sweep (view=idsweep over 1–300, Nov 2026)
 * found answering course-details while appearing on NO rail and in
 * NO API list: teacher channels, free-content courses, board-medium
 * batches, Drona JEE/NEET, the Rakhi Prarambh runs. Test/demo/book-
 * store products the sweep also found are deliberately NOT here —
 * they are upstream's internal fixtures, not batches. Titles only:
 * the details view supplies the real banner on open. Re-run the
 * sweep when upstream's catalogue season turns.
 */
const NT_DISCOVERED = [
  [1, "LIVE INTERACTIVE CRASH COURSE"], [2, "Free SST Content"], [3, "Free Science - Content"],
  [4, "Free  Maths Content"], [5, "LIVE INTERACTIVE CRASH COURSES"], [6, "Shobhit Nirwan"],
  [7, "Prashant Kirad"], [8, "Digraj Singh Rajput"], [11, "Maths Content For Exam Preparation"],
  [12, "Science Content For Exam Preparation"], [26, "DR. Ankita  Choudhary  - English Lectures"],
  [28, "LIVE INTERACTIVE AARAMBH 2.O"], [29, "Test Series"], [30, "Information technology"],
  [31, "Computer Applications"], [32, "Nexttoppers Olympiad"], [33, "Olympiad Stage 2"],
  [34, "Olympiad offline Test"], [35, "Class 10th - Abhay Batch (Without Bhramastra)"],
  [36, "Prashant Kirad - Science 10th"], [37, "Shobhit Nirwan - Maths 10th"],
  [38, "Digraj Singh Rajput - Social Science 10th"], [39, "Class 9th - Abhay Batch"],
  [51, "Free Content 11th and 12th"], [60, "Free English Content"], [61, "Free Class 12th Content"],
  [77, "Offline Round R-3"], [83, "UP Board ABHAY 10th (हिंदी माध्यम)"], [84, "Bihar Board ABHAY 10th(हिंदी माध्यम)"],
  [94, "Science 11th (Free Content)"], [95, "Science 12th (Free Content)"], [96, "Humanities11th (Free Content)"],
  [97, "Humanities12th (Free Content)"], [98, "Commerce 11th (Free Content)"], [99, "Commerce 12th (Free Content)"],
  [160, "Drona NEET class 11th"], [161, "Drona JEE class 11th"], [171, "NTST"], [173, "Scholorship Test"],
  [186, "NCERT Library"], [188, "NTSAT class 8th"], [205, "Future Toppers"],
  [208, "Commerce 11th - PRARAMBH PLUS 2.0 (Rakhi ka Shagun)"], [209, "Humanities 11th - PRARAMBH PLUS 2.0 Rakhi ka Shagun"],
  [210, "Science 11th - PRARAMBH PLUS 2.0 (Rakhi ka Shagun)"], [211, "Humanities 12th - PRARAMBH Pro 2.0 (Rakhi ka shagun)"],
  [212, "Commerce 12th - PRARAMBH Pro 2.0 (Rakhi ka shagun)"], [213, "Science 12th - PRARAMBH Pro 2.0 (Rakhi ka shagun)"],
];

/**
 * The latest-rail snapshot (71 batches: id, title, thumbnail),
 * captured from the upstream catalogue while it was healthy
 * (batches_latest.json, December 2026 season — the 26-27 NIRBHAY /
 * PRARAMBH 2.0 / ABHAY 2027 runs). It rides UNDER every live
 * source — when upstream answers, its fresher rows win by id; when
 * upstream is down (its DNS broke on 2026-11-27, Error 1000, and
 * streamhope.cc.cd began redirecting to the new homepage in
 * December), the catalogue still shows the real batches instead of
 * collapsing to the sweep list alone. Details/content keep
 * resolving live by id whenever the upstream is reachable.
 */
const NT_RAIL = [
  [264, "10TH ABHAY BATCH 2027", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/7275359_125_abhay%2010th%20banner%20app%202026.png"],
  [249, "Science 12th - NIRBHAY PRO (26-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/3331290_125_Class%2012th%20Science%20Plus.png"],
  [248, "Commerce 12th - NIRBHAY PRO (26-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/543706_125_Class%2012th%20Commerce%20Plus.png"],
  [247, "Humanities 12th - NIRBHAY PRO (26-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/712403_125_Class%2012th%20Humanities%20Plus.png"],
  [246, "Science 12th - NIRBHAY (26-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/5734268_125_Class%2012th%20Science.png"],
  [245, "Humanities 12th - NIRBHAY (26-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/7973_125_Class%2012th%20Humanities_.png"],
  [244, "Commerce 12th - NIRBHAY (26-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/6586353_125_Class%2012th%20Commerce.png"],
  [238, "Commerce 11th - NIRBHAY (26-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/226781_125_Class%2011th%20Commerce-2.png"],
  [237, "Science (PCMB) 11th - NIRBHAY (26-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/4186013_125_Class%2011th%20Science-2.png"],
  [236, "Humanities 11th - NIRBHAY (26-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/5000243_125_Class%2011th%20Humanities_.png"],
  [234, "CUET (Science)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/5179885_125_03.png"],
  [233, "CUET (Humanities)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/946060_125_cuet%20human.png"],
  [232, "CUET (Commerce)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/5314437_125_01%20%289%29.png"],
  [227, "Sample Paper Solutions", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/5386302_125_ChatGPT%20Image%20Oct%204%2C%202026%2C%2008_35_37%20PM.png"],
  [224, "Class 12th Commerce", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/5136890_125_Class%2012th%20Commerce.png"],
  [223, "Class 11th Commerce", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/6969105_125_Class%2011th%20Commerce.png"],
  [219, "Class 12th Science", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/6151754_125_Class%2012th%20Science.png"],
  [218, "Class 12th Humanities", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/4863083_125_Class%2012th%20Humanities.png"],
  [217, "Class 11th Science", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/4101801_125_Class%2011th%20Science.png"],
  [216, "Class 11th Humanities", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/4938269_125_Class%2011th%20Humanities.png"],
  [215, "Free Course - Class 10th", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/7697438_125_App%20Banners%20Class%2010th%20FREE%20Courses09.png"],
  [214, "Free Course - Class 9th", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/867330_125_App%20Banners%20Class%209th%20FREE%20Courses09.png"],
  [206, "Free : Class 8th Content", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/1414042_125_Class%208th%20Nirmann%20Prashant%20Sir%20Banners09.png"],
  [197, "NIRMAAN : Class 7", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/1228199_125_Class%207th%20Nirmann%20Prashant%20Sir%20Banners09-01.png"],
  [228, "NIRMAAN-Term-II-Class-7-lFoundation-Program", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/6967602_125_Class-7th-Nirmaan-Term-II-App-Banners09.jpg"],
  [177, "NIRMAAN BATCH CLASS 8TH 2026-27", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/6956338_125_Nirbhay%20Batch%20Class%208th%20App%20Banners09.jpg"],
  [193, "NIRMAAN 2.0 BATCH Class 8th", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/6292174_125_Nirmaan%202.0%20Batch%20Class%208th%20App%20Banners09.png"],
  [229, "NIRMAAN Term II | Class 8 lFoundation Program", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/2612865_125_Class-8th-Nirmaan-Term-II-App-Banners09.jpg"],
  [178, "AARAMBH 2.0 9th BATCH 26-27", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/4330317_125_9th%20aarambh%202.0%20banner%20app%202.jpg"],
  [179, "AARAMBH 2.0 PLUS 9th BATCH 26-27", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/1219057_125_9th%20aarambh%202.0%20plus%20banner%20app.jpg"],
  [176, "AARAMBH 2.0 10th BATCH 26-27", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/356423_125_10th%20aarambh%202.0%20banner%20app%202.jpg"],
  [107, "Science (PCMB) 11th - PRARAMBH 2.0 ( 2026-27 )", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/7450443_125_Science%20Prarambh%202.0%20Batch%20Class%2011th%20App%20Banners.jpg"],
  [108, "Commerce 11th - PRARAMBH 2.0 ( 2026-27 )", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/498047_125_Commerce%20Prarambh%202.0%20Batch%20Class%2011th%20App%20Banners.jpg"],
  [109, "Humanities 11th - PRARAMBH 2.0 ( 2026-27 )", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/6568182_125_Humanites%20Prarambh%202.0%20Batch%20Class%2011th%20App%20Banners.jpg"],
  [112, "Science (PCMB) 11th - PRARAMBH PLUS 2.0 ( 2026-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/5976277_125_Science%20Prarambh%202.0%20Plus%20Batch%20Class%2011th%20App%20Banners.jpg"],
  [110, "Commerce 11th - PRARAMBH PLUS 2.0 ( 2026-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/5668039_125_Commerce%20Prarambh%202.0%20Plus%20Batch%20Class%2011th%20App%20Banners.jpg"],
  [111, "Humanities 11th - PRARAMBH PLUS 2.0 ( 2026-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/5345603_125_Humanities%20Prarambh%202.0%20Plus%20Batch%20Class%2011th%20App%20Banners.jpg"],
  [101, "Commerce 12th - PRARAMBH 2.0 (2026-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/379913_125_Commerce%20Prarambh%202.0%20Batch%20Class%2012th%20App%20Banners.jpg"],
  [103, "Science (PCMB) 12th - PRARAMBH 2.0 (2026-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/1153510_125_Science%20Prarambh%202.0%20Batch%20Class%2012th%20App%20Banners.jpg"],
  [105, "Humanities 12th - PRARAMBH 2.0 (2026-27)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/7561991_125_Humanites%20Prarambh%202.0%20Batch%20Class%2012th%20App%20Banners.jpg"],
  [104, "SCIENCE (PCMB) 12TH - PRARAMBH PRO 2026-27", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/1890800_125_Science%20Prarambh%20Batch%20Class%2012th%20PRO%20App%20Banners.jpg"],
  [102, "COMMERCE 12TH - PRARAMBH PRO 2026-27", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/7402116_125_Commerce%20Prarambh%20Batch%20Class%2012th%20PRO%20App%20Banners.jpg"],
  [106, "HUMANITIES 12TH - PRARAMBH PRO 2026-27", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/3207649_125_IMG_5291.jpeg"],
  [122, "CUET (SCIENCE) 2026-27", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/346473_125_Science%20CUET%20Batch%20Class%2012th%20PRO%20App%20Banners.jpg"],
  [123, "CUET (HUMANITIES) 2026-27", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/6877813_125_Humanities%20CUET%20Batch%20Class%2012th%20PRO%20App%20Banners.jpg"],
  [124, "CUET (COMMERCE) 2026-27", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/721208_125_Commerce%20CUET%20Batch%20Class%2012th%20PRO%20App%20Banners.jpg"],
  [183, "NIRMAAN Summer Camp 2026", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/1583344_125_Nirmaan%20Summer%20Camp%20App%20Banners09%20%281%29.jpg"],
  [190, "IOQM - CRASH COURSE", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/3074115_125_Olympaid%20IOQM%20App%20Banners09.png"],
  [191, "NSEJS + SEHSS CRASH COURSE", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/7402474_125_Olympaid%20NSEJS%2BSEHSS%20App%20Banners09.png"],
  [192, "IOQM + NSEJS + SEHSS (CRASH COURSE)", "https://dylnd2lqy6eys.cloudfront.net/1770981347/admin_v2/uploads/courses/thumbnail/7718044_125_Olympaid%20Combo%20App%20Banners09%20%281%29.png"],
  [62, "AARAMBH 2.0 10TH BATCH 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/285939929246_10th%20aarambh%202.0%20banner%20app.jpg"],
  [64, "AARAMBH 2.0 9TH BATCH 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/152792333113_9th%20aarambh%202.0%20banner%20app.jpg"],
  [78, "ABHAY 10TH BATCH 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/626308539904_abhay%2010th%20banner%20app%202026.png"],
  [81, "ABHAY 9TH BATCH 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/151836440589_abhay%209th%20banner%20app%202026.png"],
  [85, "SCIENCE 11TH (PCMB) - NIRBHAY 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/443372940688_Nirbhay%20Class%2011th%20Science.jpg"],
  [86, "SCIENCE 12TH (PCMB) - NIRBHAY 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/194079640690_Nirbhay%20Class%2012th%20Science.jpg"],
  [87, "HUMANITIES 11TH - NIRBHAY 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/552700840691_Nirbhay%20Class%2011th%20Humanities.jpg"],
  [88, "HUMANITIES 12TH - NIRBHAY 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/547817640692_Nirbhay%20Class%2012th%20Humanities.jpg"],
  [89, "COMMERCE 11TH - NIRBHAY 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/782676440693_Nirbhay%20Class%2011th%20Commerce.jpg"],
  [90, "COMMERCE 12TH - NIRBHAY 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/637993340694_Nirbhay%20Class%2012th%20Commerce.jpg"],
  [91, "COMMERCE NIRBHAY PRO 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/770214940695_WhatsApp%20Image%202025-11-23%20at%2018.46.10.jpeg"],
  [92, "SCIENCE NIRBHAY PRO 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/466570440696_Nirbhay%20Science%20CUET09.jpg"],
  [93, "HUMANITIES NIRBHAY PRO 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/110723540697_Prarambh%20BATCh%20Humanites09.jpg"],
  [53, "PRARAMBH HUMANITIES 11TH 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/216113028517_Prarambh%20BATCh%20Humanities%2011.png"],
  [55, "PRARAMBH SCIENCE 11TH (PCMB) 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/183130728609_Prarambh%20BATCh%20Science%20Class%2011.png"],
  [56, "PRARAMBH COMMERCE 11TH 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/737975028610_Prarambh%20BATCh%20Commerce%2011.png"],
  [58, "PRARAMBH SCIENCE 12TH (PCMB) 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/337551428612_Prarambh%20BATCh%20Science%2012.jpg"],
  [57, "PRARAMBH COMMERCE 12TH 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/677190628611_Prarambh%20BATCh%20Commerce%2012.jpg"],
  [59, "PRARAMBH HUMANITIES 12TH 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/205624828613_Prarambh%20BATCh%20Humanities%2012.jpg"],
  [83, "UP Board ABHAY 10th (हिंदी माध्यम) 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/641788840605_Abhay%20UP%20Board%20%281%29.png"],
  [84, "Bihar Board ABHAY 10th(हिंदी माध्यम) 2025-26", "https://dxixtlyravvxx.cloudfront.net/540/admin_v1/bundle_management/course/777873140606_Abhay%20Bihar%20Board%20%281%29.png"],
];

async function ntBatches() {
  return cached("batches", async () => {
    const alternateCatalogue = ntStreamfilesBatches().catch(() => null);
    const items = [];
    const seen = new Set();
    const add = (c, extra = {}) => {
      if (c && !seen.has(c.id) && seen.add(c.id)) items.push({ ...c, ...extra });
    };
    // Their index's Latest rail is NOT the all-courses API (that
    // answers a 29-course subset): it is a static batches_latest.json
    // of {id,title,thumbnail} rows — course 176 (AARAMBH 2.0 10th
    // 26-27) lives only there. Lead with it, in their order.
    const addFromJson = async (path, extra) => {
      try {
        const got = await askText(path);
        const doc = JSON.parse(got.text || "{}");
        const lists = Array.isArray(doc) ? [doc] : Object.values(doc || {}).filter(Array.isArray);
        for (const list of lists) for (const raw of list) add(normalizeNtCourse(raw), extra);
      } catch {
        /* a missing rail must not cost the rest of the catalogue */
      }
    };
    await addFromJson("/nexttopper/batches_latest.json", {});
    // The API catalogue next: anything it knows that the rail missed.
    for (let page = 1; page <= 6; page++) {
      const got = await ntCoursesPage(page);
      if (!got.success) break;
      for (const c of got.items) add(c);
      if (got.items.length < 100) break;
    }
    // Finally the archive rail (batches.json, 2025-26 "Old Batches").
    await addFromJson("/nexttopper/batches.json", { archive: true });
    // The challenge-free mirror is another live catalogue, not a replacement
    // for the primary rail. Merge by id so a fresher primary row still wins.
    const alternate = await alternateCatalogue;
    for (const c of alternate?.items || []) add(c, { streamfiles: true });
    // The built-in rail snapshot: insurance against upstream outages.
    for (const [id, title, thumbnail] of NT_RAIL) add(normalizeNtCourse({ id, title, thumbnail }), { rail: true });
    // And the sweep's unlisted-but-real courses (see NT_DISCOVERED).
    for (const [id, title] of NT_DISCOVERED) add(normalizeNtCourse({ id, title }), { discovered: true });
    if (!items.length)
      return { success: false, empty: true, view: "batches", total: 0, items: [], error: "Upstream lists no Next Toppers courses right now." };
    // If every live source failed (the zone's managed challenge fights
    // datacenter IPs), the items above are the built-in snapshot. Say
    // so, and hand the browser the exact URLs to try itself — its
    // residential IP sails through the challenge that 403s this Worker.
    const anyLive = items.some((c) => !c.rail && !c.discovered);
    return {
      success: true,
      view: "batches",
      total: items.length,
      items,
      needsDirect: !anyLive,
      directUrls: !anyLive
        ? [ntBase() + "/nexttopper/batches_latest.json", ntGetUrl(ntBase(), "all-courses", { view_type: "1", cat_id: "0", page: "1", limit: "200", is_free: "0" })]
        : [],
    };
  }, CATALOGUE_CACHE_MS);
}

async function ntDetails(courseRaw) {
  const { id, parent } = splitNtCourseId(courseRaw);
  if (!id) return { success: false, view: "details", error: "course id is required" };
  return cached(`details:${id}:${parent}`, async () => {
    const got = await askPost("course-details", { course_id: String(id), parent_course_id: String(parent) });
    if (!got.ok) {
      const alternate = await ntStreamfilesDetails(courseRaw);
      if (alternate.success) return alternate;
      return {
        success: false,
        view: "details",
        status: got.status,
        error: "Course details did not answer upstream.",
        needsDirect: true,
        directUrls: [ntGetUrl(ntBase(), "course-details", { course_id: String(id), parent_course_id: String(parent) })],
        directPosts: [
          {
            url: `${ntBase()}/nexttopper/api/course-details`,
            body: { course_id: String(id), parent_course_id: String(parent) },
          },
        ],
      };
    }
    if (!got.body) {
      const alternate = await ntStreamfilesDetails(courseRaw);
      if (alternate.success) return alternate;
    }
    const data = got.body?.data ?? got.body;
    let details = null;
    if (Array.isArray(data)) {
      const tab = data.find((d) => d?.type === "overview" || String(d?.title || "").toLowerCase() === "overview") || data[0];
      const section = tab?.data?.find?.((l) => l?.layout_type === "details");
      details = section?.layout_data?.[0] || null;
    } else if (data && typeof data === "object") {
      details = data;
    }
    if (!details) {
      const alternate = await ntStreamfilesDetails(courseRaw);
      if (alternate.success) return alternate;
    }
    return {
      success: true,
      view: "details",
      course: details
        ? {
            id,
            title: String(details.title || "").trim(),
            thumbnail: String(details.thumbnail || "").trim(),
            description: String(details.description || "").trim(),
          }
        : { id, title: "", thumbnail: "", description: "" },
    };
  });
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

/** A true alias anywhere on the row or its nested data is a refusal. A false
 * alias must not erase an explicit DRM marker from another field. */
function ntAnyFlag(row, nested, ...names) {
  for (const n of names) {
    const camel = n.replace(/_([a-z])/g, (m, c) => c.toUpperCase());
    for (const src of [row, nested]) {
      if (src && typeof src === "object" && ntFlag(src[n] ?? src[camel])) return true;
    }
  }
  return false;
}

export function normalizeNtItem(raw = {}) {
  const d = raw?.data && typeof raw.data === "object" ? raw.data : raw;
  const id = String(ntField(raw, d, "entity_id", "id", "content_id", "item_id", "folder_id", "test_id", "video_id", "chapter_id")).trim();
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
    .map((x) => ({
      title: String(x?.title || x?.quality || "").trim(),
      url: String(x?.url || x?.file_url || "").trim(),
    }))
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
    locked: ntFlag(ntField(raw, d, "is_locked", "isLocked", "locked")) ? 1 : 0,
    purchased: ntFlag(ntField(raw, d, "is_purchased", "isPurchased", "purchased")) ? 1 : 0,
    drm: ntAnyFlag(raw, d, "drm", "drm_protected", "is_drm") ? 1 : 0,
    counts: counts
      ? { folders: countOf("folders", "folder"), videos: countOf("video", "videos"), pdfs: countOf("pdf", "pdfs"), tests: countOf("test", "tests") }
      : null,
  };
}


/* ---------------- challenge-free Next Toppers mirror ----------------
 * nt.streamfiles.eu.org serves the same public course tree without the
 * Nexthope zone's datacenter challenge. Its browser bundle is packed,
 * but the public HTTP contract is small and stable: POST JSON to
 * /proxy.php?action=... and read /batches.json. We implement that contract
 * ourselves; no bundle code or markup is copied into this project. */
export const NT_STREAMFILES_BASE = "https://nt.streamfiles.eu.org";

async function ntSfFetch(path, { method = "GET", body, timeoutMs = 20000 } = {}) {
  const url = path.startsWith("http") ? path : `${NT_STREAMFILES_BASE}${path}`;
  try {
    const res = await fetch(url, {
      method,
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/html, */*",
        Referer: `${NT_STREAMFILES_BASE}/`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* HTML/error body */ }
    return { ok: res.ok, status: res.status, body: json, text, url: res.url };
  } catch (err) {
    return { ok: false, status: 0, body: null, text: "", url, error: String(err?.message || err).slice(0, 160) };
  }
}

async function ntSfProxy(action, body, { timeoutMs } = {}) {
  if (!['course-details', 'all-content', 'content-details', 'get-video-drm'].includes(action)) {
    return { ok: false, status: 400, body: null, text: "", error: "action not allowed" };
  }
  return ntSfFetch(`/proxy.php?action=${encodeURIComponent(action)}`, { method: "POST", body, ...(timeoutMs ? { timeoutMs } : {}) });
}

export async function ntStreamfilesBatches() {
  const got = await ntSfFetch("/batches.json");
  const rows = Array.isArray(got.body) ? got.body : [];
  const items = rows.map((raw) => normalizeNtCourse({
    id: raw?.id ?? raw?.course_id,
    title: raw?.title ?? raw?.name,
    thumbnail: raw?.thumbnail ?? raw?.image,
    price: raw?.mrp ?? raw?.price ?? raw?.course_price,
    parent_course_id: raw?.parent_course_id ?? raw?.parent_id,
  })).filter(Boolean);
  return {
    success: got.ok && items.length > 0,
    view: "batches",
    source: "streamfiles",
    total: items.length,
    items,
    needsDirect: false,
    directUrls: [],
    error: got.ok ? (items.length ? "" : "The alternate catalogue is empty.") : (got.error || `Alternate catalogue answered ${got.status}`),
  };
}

export async function ntStreamfilesDetails(courseRaw) {
  const { id, parent } = splitNtCourseId(courseRaw);
  if (!id) return { success: false, view: "details", error: "course id is required" };
  const got = await ntSfProxy("course-details", { course_id: String(id), parent_course_id: String(parent) });
  const data = got.body?.data ?? got.body;
  let details = null;
  if (Array.isArray(data)) {
    const tab = data.find((d) => d?.type === "overview" || String(d?.title || "").toLowerCase() === "overview") || data[0];
    const section = tab?.data?.find?.((l) => l?.layout_type === "details");
    details = section?.layout_data?.[0] || null;
  } else if (data && typeof data === "object") details = data;
  if (!got.ok || !details) return { success: false, view: "details", source: "streamfiles", status: got.status, error: got.error || "Alternate course details did not answer." };
  return {
    success: true,
    view: "details",
    source: "streamfiles",
    course: {
      id,
      title: String(details.title || "").trim(),
      thumbnail: String(details.thumbnail || "").trim(),
      description: String(details.description || "").trim(),
    },
  };
}

export async function ntStreamfilesContent(courseRaw, folderId = "0", { timeoutMs } = {}) {
  const { id, parent } = splitNtCourseId(courseRaw);
  if (!id) return { success: false, view: "content", error: "course id is required" };
  const parentForApi = parent !== "1" ? parent : "0";
  const got = await ntSfProxy("all-content", {
    course_id: String(id),
    folder_id: String(folderId || "0"),
    parent_course_id: String(parentForApi),
    page: "1",
    limit: "200",
    is_free: "0",
  }, { timeoutMs });
  const data = got.body?.data;
  const rows = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.content) ? data.content : [];
  const items = rows.map(normalizeNtItem).filter(Boolean);
  if (!got.ok || !got.body) return { success: false, view: "content", source: "streamfiles", status: got.status, total: 0, items: [], error: got.error || "Alternate content did not answer." };
  return {
    success: true,
    empty: items.length === 0,
    view: "content",
    source: "streamfiles",
    courseId: id,
    folderId: String(folderId || "0"),
    total: items.length,
    items,
    error: items.length ? "" : (got.body?.message || "This folder is empty."),
  };
}

/**
 * Whole-course URL export. Walks the public challenge-free catalogue
 * breadth-first and returns every folder and leaf with the URLs the
 * upstream actually returned (direct file, quality downloads, dynamic
 * link). Locked leaves keep their lock/purchase flags — nothing is
 * fetched or copied beyond the public JSON metadata.
 */
export async function ntExportCourse(courseRaw, { maxFolders = 500, deadlineMs = 12000, timeoutMs = 6000, maxFetches = 20 } = {}) {
  const { id, parent } = splitNtCourseId(courseRaw);
  if (!id) return { success: false, view: "export", error: "course id is required" };
  const courseStr = parent !== "1" ? `${id}-p${parent}` : id;
  // Export state lives in the shared document store (Cloudflare KV on the
  // Worker, memory in tests): a module-level Map is per-isolate and would
  // lose the resume position between requests.
  const key = `nt-export:${id}:${parent}`;
  const stored = await readDoc(key);
  const storedValue = stored?.value;
  const cacheAge = stored ? Date.now() - Number(stored.at || 0) : Infinity;
  // A finished walk is served from the store for minutes; a partial walk
  // is resumed from its saved pending list for half an hour, so no single
  // request ever has to walk the whole tree inside one time box.
  if (storedValue && !storedValue.truncated && cacheAge < 5 * 60 * 1000) return storedValue;
  const base = stored && cacheAge < 30 * 60 * 1000
    && Array.isArray(storedValue?._pending) && Array.isArray(storedValue?._seen)
    ? storedValue : null;
  const deadline = Date.now() + deadlineMs;
  const folders = base ? [...base.folders] : [];
  const items = base ? [...base.items] : [];
  const errors = base ? [...base.errors] : [];
  const seen = new Set(base ? base._seen || [] : []);
  const pending = base ? [...(base._pending || [])] : [{ id: "0", path: [] }];
  const attempted = new Set();
  let cursor = 0;
  let fetchCount = 0;
  const worker = async () => {
    // The free Workers plan caps subrequests per invocation; besides the
    // time box we therefore cap upstream calls too, so a fast upstream can
    // never burn the whole budget in one round.
    while (cursor < pending.length && seen.size < maxFolders && fetchCount < maxFetches && Date.now() < deadline) {
      const current = pending[cursor++];
      if (seen.has(current.id) || attempted.has(current.id)) continue;
      attempted.add(current.id);
      fetchCount++;
      const content = await ntStreamfilesContent(courseStr, current.id, { timeoutMs });
      if (!content.success && !content.empty) {
        errors.push({ folder: current.id, error: content.error || "content request failed" });
        pending.push(current); // retry on the next resumed run
        continue;
      }
      seen.add(current.id);
      folders.push({ id: current.id, title: current.path[current.path.length - 1] || "Root", path: current.path.join(" / ") });
      for (const item of content.items || []) {
        const path = [...current.path, item.title];
        const urls = [...new Set([
          ...(item.downloadUrls || []).map((x) => x.url),
          item.fileUrl,
          item.dynamicLink,
        ].filter(Boolean))];
        items.push({ ...item, folder: current.path.join(" / ") || "Root", path: path.join(" / "), urls });
        if (item.kind === "folder" && !seen.has(item.id) && !attempted.has(item.id)) pending.push({ id: item.id, path });
      }
    }
  };
  await Promise.all(Array.from({ length: 3 }, () => worker()));
  // Everything not successfully listed still needs a future run.
  const remainingById = new Map();
  for (const entry of pending) if (!seen.has(entry.id) && !remainingById.has(entry.id)) remainingById.set(entry.id, entry);
  const remaining = [...remainingById.values()];
  const truncated = remaining.length > 0 || seen.size >= maxFolders;
  const result = {
    success: true,
    view: "export",
    source: "streamfiles",
    course: { id },
    generatedAt: new Date().toISOString(),
    folderCount: folders.length,
    itemCount: items.length,
    truncated,
    folders,
    items,
    // A complete walk listed every folder eventually, so earlier
    // transient errors are history; a partial one keeps the recent log.
    errors: truncated ? errors.slice(-50) : [],
    _seen: [...seen],
    _pending: remaining,
  };
  await writeDoc(key, { at: Date.now(), value: result });
  return result;
}

function ntFlag(value) {
  return value === true || value === 1 || String(value || "").toLowerCase() === "true" || String(value || "") === "1";
}

function ntLockBlocked(params) {
  return ntFlag(params.locked) && !ntFlag(params.purchased);
}

function ntDrmBlocked(params) {
  return ntFlag(params.drm) || ntFlag(params.drm_protected) || ntFlag(params.is_drm);
}

function ntDrmResult(source) {
  return {
    success: false,
    drm: true,
    source,
    error: "This lecture is Widevine-DRM upstream; DRM playback is not wired yet.",
  };
}

function ntLockedResult(params, source) {
  return {
    success: false,
    locked: true,
    dynamicLink: String(params.dynamic || ""),
    source,
    error: "Ye content upstream par locked hai — purchase required.",
  };
}

/** An explicitly supplied streaming manifest is preferable to a quality
 * download, but only after the normal lock check and never in place of a
 * resolver's DRM refusal. Other explicit file types keep their old path. */
function ntExplicitHls(params) {
  const fileUrl = String(params.file || "");
  if (!/\.(?:m3u8|mpd)(?:$|\?)/i.test(fileUrl)) return null;
  try {
    if (new URL(fileUrl).protocol !== "https:") return null;
  } catch {
    return null;
  }
  return playShape(fileUrl);
}

function ntPreferExplicitHls(result, params) {
  const explicit = ntExplicitHls(params);
  if (!result?.success || result.kind === "hls" || result.kind === "dash" || !explicit?.success) return result;
  return { ...explicit, via: "explicit-file" };
}

export async function ntStreamfilesPlay(params, { timeoutMs } = {}) {
  if (ntLockBlocked(params)) return ntLockedResult(params, "streamfiles");
  if (ntDrmBlocked(params)) return ntDrmResult("streamfiles");
  const courseId = String(splitNtCourseId(String(params.course || "")).id || params.course || "");
  const contentId = String(params.content || "");
  const vdcId = String(params.vdc || "");
  if (!courseId || (!contentId && !vdcId)) return { success: false, error: "Alternate playback needs course and content ids." };
  const body = { course_id: courseId, content_id: contentId, ...(vdcId ? { vdc_id: vdcId } : {}) };
  const got = await ntSfProxy("get-video-drm", body, { timeoutMs });
  const link = got.body?.data?.link || got.body?.data?.data?.link || {};
  const found = String(link.file_url || "") || deepFindUrl(got.body);
  if (got.ok && found) {
    const result = { ...playShape(found, String(link.token || "")), via: "streamfiles-drm", source: "streamfiles" };
    // A token is an authorization result, not something to race away with
    // an explicitly supplied file.
    if (String(link.token || "").trim()) return result;
    return { ...ntPreferExplicitHls(result, params), source: "streamfiles" };
  }
  const explicit = ntExplicitHls(params);
  if (explicit?.success) return { ...explicit, via: "explicit-file", source: "streamfiles" };
  // PDFs and other non-VDC leaves use content-details instead. Some
  // upstream deployments return the file in a nested link object.
  if (!vdcId && contentId) {
    const details = await ntSfProxy("content-details", { course_id: courseId, content_id: contentId, parent_course_id: "0" }, { timeoutMs });
    const url = deepFindUrl(details.body);
    if (details.ok && url) return { ...playShape(url), via: "streamfiles-content-details", source: "streamfiles" };
  }
  if (params.download) {
    try {
      const u = new URL(String(params.download));
      if (u.protocol === "https:") {
        // A VDC leaf has a canonical /api/vc stream even when this Worker is
        // behind Cloudflare. Do not let the supplied quality download hide
        // that resolver outage: the player must get a browser-direct chance
        // to fetch the real HLS before falling back to this MP4. Keep the
        // successful download plan for non-VDC leaves and existing callers.
        return {
          ...playDownloadShape(u.toString()),
          via: "streamfiles-download",
          source: "streamfiles",
          ...(vdcId ? { needsDirect: true } : {}),
        };
      }
    } catch { /* try the next resolver */ }
  }
  if (params.dynamic) return ntLockedResult(params, "streamfiles");
  return { success: false, source: "streamfiles", error: got.error || got.body?.message || "Alternate video resolver did not hand back a stream." };
}

async function ntContent(courseRaw, folderId = "0") {
  const { id, parent } = splitNtCourseId(courseRaw);
  if (!id) return { success: false, view: "content", error: "course id is required" };
  const parentForApi = parent !== "1" ? parent : "0";
  const load = async () => {
    const got = await askPost("all-content", {
      course_id: String(id),
      folder_id: String(folderId || "0"),
      parent_course_id: String(parentForApi),
      page: "1",
      limit: "200",
      is_free: "0",
    });
    if (!got.ok) {
      if (got.status !== 404) {
        const alternate = await ntStreamfilesContent(courseRaw, folderId);
        if (alternate.success || alternate.empty) return alternate;
      }
      // A brand-new batch (announced, not yet filled) makes upstream
      // answer all-content with a flat 404: that is "empty", not an
      // outage, and the UI must say so instead of looping retries.
      if (got.status === 404)
        return { success: false, empty: true, view: "content", total: 0, items: [], status: got.status, error: "Upstream lists no content in this folder." };
      return {
        success: false,
        view: "content",
        total: 0,
        items: [],
        status: got.status,
        error: "Course content did not answer upstream.",
        needsDirect: true,
        directUrls: [ntGetUrl(ntBase(), "all-content", { course_id: String(id), folder_id: String(folderId || "0"), parent_course_id: String(parentForApi), page: "1", limit: "200", is_free: "0" })],
        // Their app POSTs this one (the raw probe found the shape), and
        // the GET form above may be refused — hand the browser BOTH, so
        // it can try each in turn. `directPosts` are {url, body} pairs.
        directPosts: [
          {
            url: `${ntBase()}/nexttopper/api/all-content`,
            body: { course_id: String(id), folder_id: String(folderId || "0"), parent_course_id: String(parentForApi), page: "1", limit: "200", is_free: "0" },
          },
        ],
      };
    }
    const rawItems = got.body?.data ?? got.body ?? [];
    const items = (Array.isArray(rawItems) ? rawItems : []).map(normalizeNtItem).filter(Boolean);
    if (!items.length && got.status !== 404) {
      const alternate = await ntStreamfilesContent(courseRaw, folderId);
      if (alternate.success && alternate.items.length) return alternate;
    }
    if (!items.length)
      return { success: false, empty: true, view: "content", total: 0, items: [], status: got.status, error: "Upstream lists no content in this folder." };
    return { success: true, view: "content", courseId: id, folderId: String(folderId || "0"), total: items.length, items };
  };
  // Folder listings are catalogue-shaped (no signed URLs needed to
  // LIST them); cache briefly like the levels above it.
  return cached(`content:${id}:${parent}:${folderId}`, load);
}

/**
 * Playback hosts for the NT proxy. Their thumbnails/streams ride
 * CloudFront (two distributions seen live) and the usual Indian
 * ed-tech CDNs; VdoCipher, when a vdc_id resolves, serves from its
 * own hosts. Same posture as the Allen allowlist: https only, named
 * suffixes only.
 */
const PROXY_HOSTS = /(^|\.)(cloudfront\.net|streamhope\.cc\.cd|nexthope\.sbs|akamaihd\.net|akamaized\.net|s3(?:\.[a-z0-9-]+)?\.amazonaws\.com|vdocipher\.com|classplusapp\.com)$/i;

export function ntProxyAllowed(raw) {
  try {
    const u = new URL(String(raw || ""));
    return u.protocol === "https:" && PROXY_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

const absUrl = (ref, base) => {
  try {
    return new URL(ref, base).toString();
  } catch {
    return ref;
  }
};

/** Rewrite an HLS playlist so every hop rides this proxy (see Allen's).
 * Playlists (.m3u8/.m3u/.mpd) recurse through the playlist proxy; media
 * segments (.ts/.m4s/.mp4/aac/key) go STRAIGHT to the media relay — a .ts
 * sent through the playlist proxy only earned a 302 and a wasted hop per
 * segment, which is a stall on every second of playback. */
export function rewriteNtPlaylist(text, baseUrl) {
  const abs = (ref) => absUrl(ref, baseUrl);
  const wrapMedia = (ref) => `/api/media?url=${encodeURIComponent(abs(ref))}`;
  const wrapPlaylist = (ref) => `/api/nexttopper?view=playlist&u=${encodeURIComponent(abs(ref))}`;
  const isPlaylistRef = (ref) => /\.m3u8?(?:$|\?)/i.test(String(ref).split("#")[0]) || /\.mpd(?:$|\?)/i.test(String(ref));
  return String(text)
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith("#")) {
        const isPlaylistTag = /^#EXT-X-MEDIA:/i.test(t) || /^#EXT-X-I-FRAME-STREAM-INF/i.test(t);
        return line.replace(/URI="([^"]+)"/g, (m, ref) => `URI="${isPlaylistTag || isPlaylistRef(ref) ? wrapPlaylist(ref) : wrapMedia(ref)}"`);
      }
      // A child playlist recurses; a segment rides the media relay directly.
      return isPlaylistRef(t) ? wrapPlaylist(t) : wrapMedia(t);
    })
    .join("\n");
}

/** Rewrite a DASH MPD for the same-origin relays.
 *
 * The default form is for native players: remove BaseURL elements and emit
 * root-relative relay URLs. The player form instead keeps every BaseURL
 * alternative, makes those URLs absolute, and lets Dash.js resolve its normal
 * relative media/templates before the browser request modifier sends the final
 * URL through a relay. That distinction matters for multiple BaseURLs and for
 * `$Number$`/`$Time$` substitution. */
export function rewriteNtDash(text, baseUrl, { player = false } = {}) {
  const source = String(text);
  const decodeXml = (value) => String(value || "")
    .replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
  const escapeXml = (value) => String(value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const manifestBase = absUrl(baseUrl, baseUrl);
  let manifestDirectory = manifestBase;
  try { manifestDirectory = new URL(".", manifestBase).toString(); } catch { /* keep the original */ }
  const isPlaylistRef = (ref) => /\.(?:m3u8?|mpd)(?:$|\?)/i.test(String(ref).split("#")[0]);
  const proxyEncode = (value) => encodeURIComponent(value).replace(/%24/gi, "$").replace(/'/g, "%27");
  const absoluteReference = (ref, base) => {
    const value = decodeXml(ref).trim();
    if (!value) return "";
    const absolute = absUrl(value, base);
    return /^https?:\/\//i.test(absolute) ? escapeXml(absolute) : "";
  };
  const proxy = (ref, base, playlist) => {
    const value = decodeXml(ref).trim();
    if (!value) return "";
    const absolute = absUrl(value, base);
    if (!/^https?:\/\//i.test(absolute)) return "";
    return escapeXml(playlist
      ? `/api/nexttopper?view=playlist&u=${proxyEncode(absolute)}`
      : `/api/media?url=${proxyEncode(absolute)}`);
  };
  const rewriteAttributes = (tag, base, nodeName = "") => tag.replace(
    /(\s)([\w:.-]+)(\s*=\s*)(["'])(.*?)\4/g,
    (match, space, name, equals, quote, ref) => {
      const attribute = name.toLowerCase();
      if (!ref || /^data:/i.test(ref)) return match;
      if (attribute === "xlink:href" && (ref.startsWith("#") || /^urn:mpeg:dash:resolve-to-zero:/i.test(ref))) return match;
      let rewritten = "";
      if (player) {
        // Dash.js must see an upstream URL here; its request modifier will
        // relay the final request. In particular, do not flatten media
        // templates: their relative form is what preserves BaseURL choices.
        if (attribute === "xlink:href" && !ref.startsWith("#") && !/^urn:mpeg:dash:resolve-to-zero:/i.test(ref)) {
          rewritten = absoluteReference(ref, base);
        } else if (attribute === "serverurl" && nodeName === "contentsteering") {
          rewritten = absoluteReference(ref, manifestBase);
        } else if (attribute === "href" && nodeName === "uctiming") {
          rewritten = absoluteReference(ref, manifestBase);
        }
      } else {
        if (!["media", "initialization", "sourceurl", "xlink:href"].includes(attribute)) return match;
        const playlist = attribute === "xlink:href" ? !ref.startsWith("#") : isPlaylistRef(ref);
        rewritten = proxy(ref, base, playlist);
      }
      return rewritten ? `${space}${name}${equals}${quote}${rewritten}${quote}` : match;
    }
  );

  // Tokenize without evaluating XML or adding a runtime dependency. MPD is
  // a small, tag-oriented document; comments/CDATA are kept as opaque text.
  const tokens = source.match(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/g) || [];
  const root = { name: "", open: "", close: "", children: [] };
  const stack = [root];
  for (const token of tokens) {
    const parent = stack[stack.length - 1];
    if (!token.startsWith("<")) {
      parent.children.push({ text: token });
      continue;
    }
    if (/^<\s*\//.test(token)) {
      const name = token.match(/^<\s*\/\s*([^\s>]+)/)?.[1]?.toLowerCase();
      let index = -1;
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].name === name) { index = i; break; }
      }
      if (index >= 0) {
        stack[index].close = token;
        stack.length = index;
      } else parent.children.push({ raw: token });
      continue;
    }
    if (/^<\s*[!?]/.test(token)) {
      parent.children.push({ raw: token });
      continue;
    }
    const name = token.match(/^<\s*([A-Za-z_][\w:.-]*)/)?.[1]?.toLowerCase();
    if (!name) {
      parent.children.push({ raw: token });
      continue;
    }
    const node = { name, open: token, close: "", children: [], selfClosing: /\/\s*>$/.test(token) };
    parent.children.push(node);
    if (!node.selfClosing) stack.push(node);
  }

  const textOf = (node) => (node.children || []).map((child) => child.text ?? textOf(child)).join("");
  if (player) {
    const mpd = root.children.find((child) => child.name === "mpd");
    // Dash.js otherwise uses the proxied response's baseUri for a manifest
    // with no BaseURL. Supply the original manifest directory explicitly;
    // existing root BaseURLs (including multiple alternatives) stay intact.
    if (mpd && !mpd.selfClosing && !mpd.children.some((child) => child.name === "baseurl") && /^https?:\/\//i.test(manifestDirectory)) {
      mpd.children.unshift({
        name: "baseurl",
        open: "<BaseURL>",
        close: "</BaseURL>",
        children: [{ text: escapeXml(manifestDirectory) }],
        selfClosing: false,
      });
    }
  }
  const prepare = (node, parentBase, parentNode = null) => {
    if (node.text !== undefined || node.raw !== undefined) return;
    node.parentNode = parentNode;
    let base = parentBase;
    let chosen = false;
    for (const child of node.children) {
      if (child.name !== "baseurl") continue;
      child.parentNode = node;
      const resolved = absUrl(decodeXml(textOf(child)).trim(), parentBase);
      child.resolvedBase = resolved;
      if (!chosen && /^https?:\/\//i.test(resolved)) {
        base = resolved;
        chosen = true;
      }
    }
    node.base = base;
    for (const child of node.children) if (child.name !== "baseurl") prepare(child, base, node);
  };
  prepare(root, manifestBase);

  const render = (node) => {
    if (node.text !== undefined) return node.text;
    if (node.raw !== undefined) return node.raw;
    if (node.name === "baseurl") {
      if (!player) return "";
      if (node.selfClosing) return node.open;
      // Only MPD-level BaseURLs need absolutising: their parent is the
      // proxied response. Nested relative BaseURLs must stay relative so
      // Dash.js resolves them against the selected parent alternative.
      const rootBase = node.parentNode?.name === "mpd";
      const value = rootBase
        ? node.resolvedBase || decodeXml(textOf(node)).trim()
        : decodeXml(textOf(node)).trim();
      return `${node.open || "<BaseURL>"}${escapeXml(value)}${node.close || "</BaseURL>"}`;
    }
    const open = node.open ? rewriteAttributes(node.open, node.base, node.name) : "";
    if (player && (node.name === "location" || node.name === "patchlocation")) {
      // Manifest refresh locations are resolved by Dash.js against the
      // manifest URL, not against a representation's media BaseURL.
      const rewritten = absoluteReference(textOf(node), manifestBase);
      if (rewritten) return `${open}${rewritten}${node.close || ""}`;
    }
    if (!player && (node.name === "location" || node.name === "patchlocation")) {
      const rewritten = proxy(textOf(node), manifestBase, true);
      if (rewritten) return `${open}${rewritten}${node.close || ""}`;
    }
    return `${open}${(node.children || []).map(render).join("")}${node.close || ""}`;
  };
  return render(root);
}

/** Player mode keeps Dash.js's BaseURL selection and template resolution.
 * The accompanying browser request modifier relays the resulting URLs. */
export function rewriteNtDashForPlayer(text, baseUrl) {
  return rewriteNtDash(text, baseUrl, { player: true });
}

function ntPlayerHeaders(extra = {}) {
  return {
    "User-Agent": UA,
    Accept: "*/*",
    Referer: `${ntBase()}/nexttopper/play.html`,
    Origin: ntBase(),
    ...extra,
  };
}

async function ntPlaylist(req, res, raw, { player = false } = {}) {
  if (!ntProxyAllowed(raw)) {
    res.statusCode = 403;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    return res.end(JSON.stringify({ success: false, error: "That host is not part of the Next Toppers platform." }));
  }
  res.setHeader("Access-Control-Allow-Origin", "*");
  try {
    const upstream = await fetch(raw, {
      headers: ntPlayerHeaders(req.headers?.range ? { Range: req.headers.range } : {}),
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
    });
    if (!upstream.ok && upstream.status !== 206) {
      res.statusCode = upstream.status;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      return res.end(JSON.stringify({ success: false, error: `Upstream playlist answered ${upstream.status}` }));
    }
    const type = upstream.headers.get("content-type") || "";
    const mpdRequested = /\.mpd(?:$|\?)/i.test(raw);
    if (!/video|octet-stream/i.test(type) || /mpegurl/i.test(type) || mpdRequested || /dash\+xml/i.test(type)) {
      const text = await upstream.text().catch(() => "");
      const isMpd = mpdRequested || /dash\+xml/i.test(type) || text.trimStart().startsWith("<MPD");
      if (isMpd) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/dash+xml");
        // Playlists can contain signed segment URLs and inherit the leaf's
        // authorisation. Keep them in this browser only, briefly; never let
        // a shared edge reuse one viewer's playlist for another viewer.
        res.setHeader("Cache-Control", player ? "no-store" : "private, max-age=15, stale-while-revalidate=30");
        res.setHeader("X-NT-Proxy", player ? "dash-player" : "dash-playlist");
        const manifestUrl = upstream.url || raw;
        return res.end(player ? rewriteNtDashForPlayer(text, manifestUrl) : rewriteNtDash(text, manifestUrl));
      }
      if (text.trimStart().startsWith("#EXTM3U") || /mpegurl/i.test(type)) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "private, max-age=15, stale-while-revalidate=30");
        res.setHeader("X-NT-Proxy", "playlist");
        return res.end(rewriteNtPlaylist(text, upstream.url || raw));
      }
    }
    res.statusCode = 302;
    res.setHeader("Location", `/api/media?url=${encodeURIComponent(upstream.url || raw)}`);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-NT-Proxy", "segment-redirect");
    return res.end();
  } catch (err) {
    res.statusCode = 502;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    return res.end(JSON.stringify({ success: false, error: String(err?.message || err).slice(0, 160) }));
  }
}

/** Quality downloads use extensionless CloudFront paths even though they are
 * MP4 files. Keep that fact attached to the URL instead of letting it become
 * a generic direct `file` when a resolver returns it in `file_url`. */
function isNtDownloadUrl(raw) {
  try {
    return /\/file_library\/videos\/download(?:\/|$)/i.test(new URL(String(raw)).pathname);
  } catch {
    return false;
  }
}

/** Their play page's deepFindUrl, server-side: first media-looking string anywhere in the shape. */
function deepFindUrl(node, depth = 0) {
  if (!node || depth > 6) return "";
  if (typeof node === "string") {
    const value = node.trim();
    return /^https?:\/\/\S+\.(?:m3u8|mpd|mp4|pdf)(?:\?\S*)?$/i.test(value) || isNtDownloadUrl(value) ? value : "";
  }
  if (Array.isArray(node)) {
    for (const v of node) {
      const hit = deepFindUrl(v, depth + 1);
      if (hit) return hit;
    }
    return "";
  }
  if (typeof node === "object") {
    for (const key of ["file_url", "url", "m3u8_url", "stream_url", "link"]) {
      const hit = deepFindUrl(node[key], depth + 1);
      if (hit) return hit;
    }
    for (const v of Object.values(node)) {
      const hit = deepFindUrl(v, depth + 1);
      if (hit) return hit;
    }
  }
  return "";
}

function playDownloadShape(url) {
  const shape = playShape(url);
  // Quality download URLs are often extensionless (for example, a path
  // ending in `_240`). They are still MP4 sources, but must go through the
  // media relay rather than becoming a direct `file` request.
  if (shape.kind === "file") {
    return {
      ...shape,
      kind: "mp4",
      proxyUrl: ntProxyAllowed(url) ? `/api/media?url=${encodeURIComponent(url)}` : url,
    };
  }
  return shape;
}

function playShape(url, token = "") {
  if (/youtube\.com|youtu\.be/i.test(url)) return { success: true, kind: "youtube", url };
  if (/\.pdf($|\?)/i.test(url)) return { success: true, kind: "pdf", url, proxyUrl: `/api/media?url=${encodeURIComponent(url)}` };
  if (/\.mp4($|\?)/i.test(url) || isNtDownloadUrl(url)) {
    return {
      success: true,
      kind: "mp4",
      url,
      proxyUrl: ntProxyAllowed(url) ? `/api/media?url=${encodeURIComponent(url)}` : url,
    };
  }
  if (/\.mpd($|\?)/i.test(url)) {
    // VideoCrypt DRM (PallyCon/Widevine) answers as DASH + a license
    // token. Without a token it is a plain DASH; with one, playback
    // needs a Widevine license exchange our player does not do yet —
    // say which one this is instead of handing over a dead manifest.
    if (token) return { success: false, drm: true, error: "This lecture is Widevine-DRM upstream; DRM playback is not wired yet." };
    const allowed = ntProxyAllowed(url);
    return {
      success: true,
      kind: "dash",
      url,
      proxyUrl: allowed ? `/api/nexttopper?view=playlist&u=${encodeURIComponent(url)}` : url,
      ...(allowed ? { playerProxyUrl: `/api/nexttopper?view=playlist&player=1&u=${encodeURIComponent(url)}` } : {}),
    };
  }
  if (/\.m3u8($|\?)/i.test(url)) {
    return { success: true, kind: "hls", url, proxyUrl: ntProxyAllowed(url) ? `/api/nexttopper?view=playlist&u=${encodeURIComponent(url)}` : url };
  }
  return { success: true, kind: "file", url };
}

/**
 * Resolve one content leaf to something the player can load, the
 * way their play.html does (resolveAndPlay, discovered live):
 *   1. vdc_id → GET /nexttopper/api/vc?<vdc_id> → data.data.link
 *      {file_url, token} — in practice a NON-DRM CloudFront HLS.
 *   2. a plain file_url on the leaf itself (m3u8/mp4/YouTube/PDF).
 *   3. otherwise POST /nexttopper/api/content-details and deep-find
 *      the first media URL (how PDFs get their address).
 */
async function ntPlay(params) {
  if (ntLockBlocked(params)) return ntLockedResult(params, "nexthope");
  if (ntDrmBlocked(params)) return ntDrmResult("nexthope");
  const fileUrl = String(params.file || "");
  const vdcId = String(params.vdc || "");
  if (vdcId) {
    if (!/^[\w-]{4,80}$/.test(vdcId)) return { success: false, error: "That video id shape is not recognised." };
    // /vc is GET-native upstream (/api/vc?<vdc_id>) — direct first, then
    // the public relays. A direct success returns immediately, preserving
    // the primary host as the preferred source.
    const direct = `${ntBase()}/nexttopper/api/vc?${encodeURIComponent(vdcId)}`;
    const headers = { "User-Agent": UA, Accept: "application/json, */*", Referer: `${ntBase()}/nexttopper/play.html` };
    const fromResponse = (got) => {
      if (!got.ok) return null;
      const body = got.body;
      const link = body?.data?.data?.link || body?.data?.link || {};
      const found = String(link.file_url || "") || deepFindUrl(body);
      if (!found) return null;
      const result = { ...playShape(found, String(link.token || "")), via: "vc" };
      if (String(link.token || "").trim()) return result;
      return ntPreferExplicitHls(result, params);
    };
    // Do not let a dark direct host consume the whole player startup budget.
    const directResult = await fetchJsonVia(direct, headers, 2500);
    const primary = fromResponse(directResult);
    if (primary) return primary;

    // Once the direct host is challenged/slow, race the relay answers and
    // the challenge-free adapter instead of walking every relay for 20s
    // each. Promise.any resolves on the first usable stream; if every source
    // fails, the browser still gets the exact direct URLs below.
    const candidates = NT_RELAYS.map((relay) => relay(direct)).map(async (url) => {
      const got = await fetchJsonVia(url, headers, 5000);
      const result = fromResponse(got);
      if (result) return result;
      throw new Error(`No playable VDC stream from ${url}`);
    });
    const alternate = (async () => {
      const out = await ntStreamfilesPlay(params, { timeoutMs: 5000 });
      // A refusal is an authorization answer, not a failed transport. Keep
      // it intact so the browser cannot race an explicit file past a DRM or
      // purchase boundary just because the other resolvers were challenged.
      if (out.success || out.drm || out.locked) return out;
      throw new Error(out.error || "Alternate VDC resolver did not answer");
    })();
    const attempts = [...candidates, alternate];
    try {
      const winner = await Promise.any(attempts);
      // An explicitly supplied manifest must not win a race against a lock
      // or DRM answer from another resolver. Only wait for the other bounded
      // attempts in this explicit-file case; ordinary resolver races keep
      // their fast first-answer behavior.
      if (ntExplicitHls(params) && winner?.success && !winner.drm && !winner.locked) {
        const settled = await Promise.allSettled(attempts);
        const refusal = settled
          .map((entry) => entry.status === "fulfilled" ? entry.value : null)
          .find((value) => value?.drm || value?.locked);
        if (refusal) return refusal;
      }
      return winner;
    } catch {
      // The Worker is behind the zone's challenge; a real browser usually
      // is not (verified live: /api/vc answers plain JSON to a residential
      // IP). Hand the browser the exact URL to try itself.
      return {
        success: false,
        vdc: true,
        error: "The video resolver did not hand back a stream for this lecture.",
        needsDirect: true,
        directUrls: [direct, `${ntBase()}/nexttopper/api/content-details?course_id=${encodeURIComponent(String(params.course || ""))}&content_id=${encodeURIComponent(String(params.content || ""))}&parent_course_id=0&vdc_id=${encodeURIComponent(vdcId)}`],
      };
    }
  }
  if (fileUrl) {
    try {
      const u = new URL(fileUrl);
      if (u.protocol !== "https:") throw new Error("not https");
    } catch {
      return { success: false, error: "That file address is not usable." };
    }
    return playShape(fileUrl);
  }
  const contentId = String(params.content || "");
  const courseId = String(params.course || "");
  if (contentId && courseId) {
    const got = await askPost("content-details", {
      course_id: String(splitNtCourseId(courseId).id),
      content_id: String(contentId),
      parent_course_id: "0",
      vdc_id: "",
    });
    const url = got.body ? deepFindUrl(got.body) : "";
    if (got.ok && url) return { ...playShape(url), via: "content-details" };
    const alternate = await ntStreamfilesPlay(params);
    if (alternate.success || alternate.locked) return alternate;
    return { success: false, error: alternate.error || "Upstream did not hand back an address for this content." };
  }
  return { success: false, error: "This content carries no playable address." };
}

/* ---------------- discovery probes (kept, whitelisted) ---------------- */

async function askText(path, timeoutMs = 15000) {
  let last = null;
  for (const base of ntBases()) {
    const url = base + path;
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "text/html,application/json,*/*", Referer: `${base}/nexttopper/` },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      // The dead mirror host does not 404 any more — it answers 200
      // with a stub page that redirects the browser to the new
      // homepage (December 2026). That is not the file we asked for:
      // treat it like a failed hop so the relays get their turn.
      const isStub = /window\.location\.replace/.test(text) && text.length < 2000;
      last = { url, finalUrl: res.url, status: res.status, ok: res.ok && !isStub, type: res.headers.get("content-type") || "", text };
      if (res.ok && !isStub) return last;
    } catch (err) {
      last = { url, finalUrl: "", status: 0, ok: false, type: "", text: "", error: String(err?.message || err).slice(0, 160) };
    }
  }
  // Direct paths are dead (530 / redirect stub) — retry through the
  // public CORS relays with GET, exactly like the API calls above.
  const target = ntBase() + path;
  for (const relay of NT_RELAYS) {
    try {
      const res = await fetch(relay(target), {
        headers: { "User-Agent": UA, Accept: "*/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (res.ok && text && !/^\s*$/.test(text)) {
        return { url: target, finalUrl: res.url, status: 200, ok: true, type: res.headers.get("content-type") || "", text, relayed: true };
      }
      if (res.status) last = { ...(last || {}), status: res.status };
    } catch {
      /* try the next relay */
    }
  }
  return last;
}


/* The alternate public app uses the same eval-packer family as the
 * Vidyakul mirror. These small readers implement the packer's arithmetic
 * directly; no third-party bundle is evaluated by this Worker. */
function ntPackString(text, open) {
  let out = "";
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      const n = text[i + 1];
      if (n === "x") { out += String.fromCharCode(parseInt(text.substr(i + 2, 2), 16)); i += 3; }
      else if (n === "u" && text[i + 2] === "{") { const end = text.indexOf("}", i); out += String.fromCodePoint(parseInt(text.slice(i + 3, end), 16)); i = end; }
      else if (n === "u") { out += String.fromCharCode(parseInt(text.substr(i + 2, 4), 16)); i += 5; }
      else if (n === "n") { out += "\n"; i++; }
      else if (n === "t") { out += "\t"; i++; }
      else if (n === "r") { out += "\r"; i++; }
      else { out += n; i++; }
    } else if (c === text[open]) return { value: out, end: i };
    else out += c;
  }
  return { value: out, end: text.length };
}

function ntPackXorRaw(text, key) {
  let out = "";
  for (let i = 0; i < text.length; i++) out += String.fromCharCode(text.charCodeAt(i) ^ key.charCodeAt(i % key.length));
  return out;
}
function ntPackXor(data, key) {
  try { return ntPackXorRaw(decodeURI(data), key); } catch { return ntPackXorRaw(data, key); }
}
function ntPackHash(source) {
  let h = 1238987759;
  for (let j = 0; j < source.length; j++) h ^= (source.charCodeAt(j) * 2 + source.charCodeAt(j >>> 4)) ^ 1665841007;
  let key = "";
  for (let z = 0; z < 8; z++) {
    const b = h % 28;
    h = Math.floor(h / 27);
    key += String.fromCharCode(b >= 26 ? 65 + (b - 26) : 97 + b);
  }
  return key;
}
function ntPackScore(text) {
  const sample = text.slice(0, 220);
  let printable = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if ((c >= 32 && c <= 126) || c === 10 || c === 13 || c === 9) printable++;
  }
  const ratio = sample.length ? printable / sample.length : 0;
  const hits = ["function", "const", "var ", "let ", "return", "document", "fetch(", "uEFab", "api", "course"].filter((w) => sample.includes(w)).length;
  return ratio * 100 + hits * 8;
}
function ntRecoverPackKey(payload) {
  let decoded = payload;
  try { decoded = decodeURI(payload); } catch { /* keep the raw payload */ }
  const base = "aaaaaaaa";
  const scrambled = ntPackXorRaw(decoded, base);
  const cribs = ["function", "const", "var ", "let ", "return", "document", "fetch(", "uEFab", "https", "api", "course"];
  let best = { score: -1, key: base, head: "", crib: "", at: 0 };
  for (const crib of cribs) {
    const last = Math.min(1200, decoded.length - crib.length);
    for (let at = 0; at < last; at++) {
      const candidate = base.split("");
      for (let i = 0; i < crib.length; i++) {
        const k = (at + i) % base.length;
        candidate[k] = String.fromCharCode(base.charCodeAt(k) ^ scrambled.charCodeAt(at + i) ^ crib.charCodeAt(i));
      }
      const key = candidate.join("");
      const head = ntPackXorRaw(decoded.slice(0, 220), key);
      const score = ntPackScore(head);
      if (score > best.score) best = { score, key, head: head.slice(0, 320), crib, at };
    }
  }
  return best;
}
function ntPackLiterals(plain) {
  const out = [];
  for (let i = 0; i < plain.length && out.length < 6000; i++) {
    if (plain[i] !== '"' && plain[i] !== "'") continue;
    const read = ntPackString(plain, i);
    if (read.end <= i) continue;
    if (read.value.length >= 2 && read.value.length <= 500) out.push(read.value);
    i = read.end;
  }
  return out;
}
function ntPackDiagnostic(text, params = {}) {
  const evalAt = text.indexOf('eval("');
  if (evalAt < 0) return { success: false, error: "packer eval literal not found", bytes: text.length };
  const evalSource = ntPackString(text, evalAt + 5).value.replace(/^\(/, "").replace(/\)$/, "");
  const pctAt = text.search(/(?:%[0-9A-F]{2}){4,}/i);
  if (pctAt < 0) return { success: false, error: "packed payload not found", bytes: text.length };
  const open = text.lastIndexOf('"', pctAt);
  if (open < 0) return { success: false, error: "payload quote not found", bytes: text.length };
  const payload = ntPackString(text, open).value;
  const candidates = [];
  const add = (key, label) => {
    if (!key || !key.length) return;
    const plain = ntPackXor(payload, key);
    const score = ntPackScore(plain);
    candidates.push({ key, label, score, plain });
  };
  add(ntPackHash(evalSource), "hash");
  add("fsiegraa", "fixed");
  const recovered = ntRecoverPackKey(payload);
  add(recovered.key, `crib:${recovered.crib}@${recovered.at}`);
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return { success: false, error: "no packer key candidate", bytes: text.length };
  const plain = best.plain;
  const windows = [];
  const needle = String(params.find || "").toLowerCase();
  if (needle) {
    let at = 0;
    while (windows.length < 4) {
      const i = plain.toLowerCase().indexOf(needle, at);
      if (i < 0) break;
      windows.push(plain.slice(Math.max(0, i - 1000), i + 5000));
      at = i + needle.length;
    }
  }
  const literals = ntPackLiterals(plain);
  const strings = new Set();
  for (const value of literals) {
    if (/^[\x20-\x7e\n\r\t]+$/.test(value)) strings.add(value);
    // This vintage uses more than one single-byte table alphabet (the
    // DOM table and the application table are not the same byte).
    for (const byte of [6, 16, 22]) {
      let decoded = "";
      for (let i = 0; i < value.length; i++) decoded += String.fromCharCode(value.charCodeAt(i) ^ byte);
      if (/^[\x20-\x7e\n\r\t]+$/.test(decoded)) strings.add(decoded);
    }
  }
  const all = [...strings];
  const match = String(params.match || "").toLowerCase();
  const interesting = all.filter((s) => /api|https?:|course|content|folder|video|\.php|\.json|token|url|play|fetch|name|vdc|download|file|parent|page|limit|free/i.test(s) && s.length < 300);
  return {
    success: true,
    view: "raw",
    stage: "packed",
    bytes: text.length,
    evalLength: evalSource.length,
    payloadLength: payload.length,
    key: best.key,
    keySource: best.label,
    score: Math.round(best.score * 10) / 10,
    plainLength: plain.length,
    plainHead: plain.slice(0, 1200),
    windows,
    literalCount: literals.length,
    stringCount: all.length,
    strings: (match ? all.filter((s) => s.toLowerCase().includes(match)) : interesting.length ? interesting : all).slice(0, 400),
    candidates: candidates.slice(0, 5).map(({ key, label, score }) => ({ key, label, score: Math.round(score * 10) / 10 })),
  };
}

export async function ntRaw(params) {
  const path = String(params.path || "/nexttopper/content.html?id=176");
  if (!path.startsWith("/") || path.includes("..") || path.includes("://")) {
    return { success: false, error: "path must be site-absolute, no traversal, no scheme" };
  }
  // `base=` probes one specific mirror (https only) instead of the
  // chain — the reachability sweep when the zone changes its mind.
  const only = String(params.base || "").replace(/\/+$/, "");
  let got;
  if (only) {
    if (!/^https:\/\/[\w.-]+$/.test(only)) return { success: false, error: "base must be a bare https origin" };
    const method = String(params.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") return { success: false, error: "method must be GET or POST" };
    const requestBody = method === "POST" ? String(params.body || "").slice(0, 20000) : undefined;
    try {
      const res = await fetch(only + path, {
        method,
        headers: {
          "User-Agent": UA,
          Accept: "text/html,application/json,*/*",
          ...(method === "POST" ? { "Content-Type": String(params.contentType || "application/json") } : {}),
        },
        body: requestBody,
        redirect: "follow",
        signal: AbortSignal.timeout(12000),
      });
      const text = await res.text();
      got = { url: only + path, finalUrl: res.url, status: res.status, ok: res.ok, type: res.headers.get("content-type") || "", text };
    } catch (err) {
      got = { url: only + path, finalUrl: "", status: 0, ok: false, type: "", text: "", error: String(err?.message || err).slice(0, 160) };
    }
  } else {
    got = await askText(path);
  }
  const html = got.text || "";
  const scripts = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]);
  const inline = [...html.matchAll(/<script(?![^>]+src)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n");
  const calls = [...new Set([...inline.matchAll(/(?:fetch|axios|url\s*[:=]|api[_-]?url\s*[:=])\s*\(?\s*["'`]([^"'`]{3,180})["'`]/gi)].map((m) => m[1]))].slice(0, 60);
  const endpoints = [...new Set([...html.matchAll(/["'`](\/(?:nexttopper|api)\/[^"'`\s<>]{2,160})["'`]/g)].map((m) => m[1]))].slice(0, 80);
  if (params.deobf) return ntPackDiagnostic(html, params);
  // `evalsrc=1`: run the public bundle inside the Worker (Workers allow
  // eval) and hand back a bounded window of the *decoded* source, so the
  // endpoint paths a public app uses can be read instead of guessed.
  // We never ship or reuse a line of it — we only read where it points.
  if (params.evalsrc) {
    try {
      const sandboxed = `${html}\n;return (typeof uEFab!=="undefined"?uEFab:null);`;
      let table = null;
      try {
        // eslint-disable-next-line no-new-func
        table = new Function(sandboxed)();
      } catch (e) {
        return { success: false, view: "raw", stage: "table", error: String(e?.message || e).slice(0, 200), bytes: html.length };
      }
      if (!table) return { success: false, view: "raw", stage: "no-table", bytes: html.length };
      // Every numbered lookup the bundle exposes, resolved to its string.
      const names = Object.getOwnPropertyNames(table).filter((k) => typeof table[k] === "function");
      const decoded = [];
      for (const name of names) {
        for (let i = 0; i < 700; i++) {
          let v;
          try { v = table[name](i); } catch { break; }
          if (typeof v !== "string") continue;
          decoded.push(v);
        }
        if (decoded.length > 4000) break;
      }
      const want = String(params.match || "");
      const uniq = [...new Set(decoded)];
      const picked = want ? uniq.filter((s) => s.toLowerCase().includes(want.toLowerCase())) : uniq;
      return {
        success: true,
        view: "raw",
        stage: "decoded",
        methods: names.slice(0, 40),
        decodedCount: uniq.length,
        matched: picked.length,
        strings: picked.slice(0, 400),
      };
    } catch (err) {
      return { success: false, view: "raw", stage: "eval", error: String(err?.message || err).slice(0, 200) };
    }
  }
  // `strings=1`: every literal string of 4+ chars in the body, deduped,
  // capped — the honest way to read a public bundle's endpoint shapes
  // without pulling the whole file through a small context window.
  if (params.strings) {
    const out = new Set();
    const re = /(["'`])((?:\\.|(?!\1)[\s\S]){4,300}?)\1/g;
    let m;
    while ((m = re.exec(html))) {
      const s = m[2];
      if (/[\n\r]/.test(s) && s.length > 120) continue;
      out.add(s);
      if (out.size >= 700) break;
    }
    const list = [...out];
    const want = String(params.match || "");
    const picked = want ? list.filter((s) => s.toLowerCase().includes(want.toLowerCase())) : list;
    return {
      success: got.ok,
      view: "raw",
      status: got.status,
      finalUrl: got.finalUrl,
      bytes: html.length,
      stringCount: list.length,
      matched: picked.length,
      strings: picked.slice(0, 400),
      error: got.error || "",
    };
  }
  // `slice=<start>:<len>`: one exact window of the body, for reading a
  // large public file in bounded bites (the obfuscated JS above is
  // 186 KB; three slices of 60 KB cover it exactly).
  const sliceSpec = String(params.slice || "");
  if (sliceSpec) {
    const [sRaw, lRaw] = sliceSpec.split(":", 2);
    const s = Math.max(0, Number(sRaw) || 0);
    const l = Math.min(70000, Math.max(100, Number(lRaw) || 60000));
    return {
      success: got.ok,
      view: "raw",
      status: got.status,
      finalUrl: got.finalUrl,
      contentType: got.type,
      bytes: html.length,
      sliceFrom: s,
      sliceLen: l,
      slice: html.slice(s, s + l),
      error: got.error || (got.ok ? "" : `upstream answered ${got.status}`),
    };
  }
  // `find=<needle>`: bounded context windows around every occurrence —
  // how a 100 KB player page's resolver section is read without
  // hauling the whole file through three layers of tooling.
  const needle = String(params.find || "");
  const found = [];
  if (needle) {
    let at = 0;
    while (found.length < 4) {
      const i = html.indexOf(needle, at);
      if (i < 0) break;
      found.push(html.slice(Math.max(0, i - 1200), i + 5000));
      at = i + needle.length;
    }
  }
  return {
    success: got.ok,
    view: "raw",
    status: got.status,
    finalUrl: got.finalUrl,
    contentType: got.type,
    bytes: html.length,
    scripts,
    calls,
    endpoints,
    found,
    inlineScript: inline.slice(0, 24000),
    htmlHead: html.slice(0, 4000),
    error: got.error || (got.ok ? "" : `upstream answered ${got.status}`),
  };
}

const NT_API_ENDPOINTS = new Set(["all-courses", "course-details", "all-content", "check-status", "content-details", "play", "vc"]);

export async function ntApiProbe(params) {
  const endpoint = String(params.endpoint || "");
  if (!NT_API_ENDPOINTS.has(endpoint)) return { success: false, error: "endpoint not whitelisted" };
  // /vc is the one GET in their API: /api/vc?<vdc_id> (no key name).
  if (endpoint === "vc") {
    const vdc = String(params.vdc || "");
    if (!/^[\w-]{4,80}$/.test(vdc)) return { success: false, error: "vdc id shape not recognised" };
    const url = `${ntBase()}/nexttopper/api/vc?${encodeURIComponent(vdc)}`;
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "application/json, */*", Referer: `${ntBase()}/nexttopper/play.html` },
        redirect: "follow",
        signal: AbortSignal.timeout(20000),
      });
      const text = await res.text();
      return { success: res.ok, view: "apiprobe", endpoint, status: res.status, json: text.slice(0, 24000) };
    } catch (err) {
      return { success: false, view: "apiprobe", endpoint, status: 0, error: String(err?.message || err).slice(0, 160) };
    }
  }
  let body = {};
  try {
    body = params.body ? JSON.parse(String(params.body)) : {};
  } catch {
    return { success: false, error: "body must be JSON" };
  }
  const got = await askPost(endpoint, body);
  return {
    success: got.ok,
    view: "apiprobe",
    endpoint,
    status: got.status,
    json: got.body ? JSON.stringify(got.body).slice(0, 24000) : "",
    error: got.error || "",
  };
}

/**
 * Id sweep: course ids are sequential integers and a course can be
 * real yet unlisted on every rail (176 was nearly one). Sweeping
 * course-details over an id range names every batch the upstream
 * actually has. Slices are capped (25 ids ≈ 25 asks) to stay under
 * the subrequest ceiling; sequential with a breath, like the Allen
 * audit, because bursts are how rate-limit walls get built.
 */
export async function ntIdSweep({ from = 1, to = 25 } = {}) {
  const start = Math.max(1, Number(from) || 1);
  const end = Math.min(start + 24, Math.max(start, Number(to) || start));
  const found = [];
  const missing = [];
  for (let id = start; id <= end; id++) {
    const got = await askPost("course-details", { course_id: String(id), parent_course_id: "1" }, 12000, 1);
    const data = got.body?.data ?? got.body;
    let details = null;
    if (Array.isArray(data)) {
      const tab = data.find((d) => d?.type === "overview" || String(d?.title || "").toLowerCase() === "overview") || data[0];
      const section = tab?.data?.find?.((l) => l?.layout_type === "details");
      details = section?.layout_data?.[0] || null;
    }
    if (got.ok && details?.title) {
      found.push(normalizeNtCourse({ id, title: details.title, thumbnail: details.thumbnail }));
    } else {
      missing.push(id);
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  return { success: true, view: "idsweep", from: start, to: end, foundCount: found.length, found, missing };
}

/** Test seam: forget the five-minute catalogue memory. */
export function resetNtCache() {
  cache.clear();
}

/** The /api/nexttopper handler logic (mounted on the batches function). */
export async function nextTopperApi(req, res, params) {
  const view = String(params.view || "batches");
  // Play plans contain signed, short-lived media URLs and authorization
  // state. Never let an edge or browser cache reuse one for another viewer.
  const noStore = new Set(["play", "raw", "apiprobe", "heal", "export", "tree", "idsweep", "relayprobe"]);
  // Folder rows can carry signed file/download URLs and viewer-specific lock
  // state. Keep a short browser-private cache, never a shared edge copy.
  const privateViews = new Set(["content"]);
  const send = (status, payload) => {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    const cacheControl = noStore.has(view)
      ? "no-store"
      : privateViews.has(view)
        ? "private, max-age=30, stale-while-revalidate=60"
        : "public, max-age=30, s-maxage=60, stale-while-revalidate=120";
    res.setHeader("Cache-Control", cacheControl);
    return res.end(JSON.stringify(payload));
  };
  try {
    if (view === "raw") return send(200, await ntRaw(params));
    if (view === "apiprobe") return send(200, await ntApiProbe(params));
    if (view === "heal") {
      // Self-heal report: a browser that DID reach the upstream (its
      // residential IP passes the Cloudflare challenge this Worker
      // fails) posts the live course rows here. We normalise them,
      // merge over whatever the built-in snapshot knew, and re-arm
      // the catalogue memory for everyone. Only sane rows survive —
      // the ids are plain digits, the titles plain text — so a junk
      // or hostile body cannot poison the shared catalogue.
      const raw = String(params.courses || params.data || "").slice(0, 200000);
      let rows = [];
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) rows = parsed;
      } catch {
        return send(200, { success: false, error: "courses must be a JSON array" });
      }
      const clean = [];
      for (const r of rows.slice(0, 400)) {
        const id = String(r?.id ?? "").trim();
        const title = String(r?.title ?? "").trim();
        if (!/^\d{1,10}$/.test(id) || !title || title.length > 200) continue;
        const thumb = String(r?.thumbnail ?? "").trim();
        clean.push({ id, title, thumbnail: /^https:\/\/[\w./%-]+$/.test(thumb) ? thumb : "" });
      }
      if (!clean.length) return send(200, { success: false, error: "no sane course rows in the report" });
      const existing = cache.get("batches");
      const items = [];
      const seen = new Set();
      const add = (c, extra = {}) => {
        if (c && !seen.has(c.id) && seen.add(c.id)) items.push({ ...c, ...extra });
      };
      for (const r of clean) add(normalizeNtCourse(r), { healed: true });
      for (const c of existing?.value?.items || []) if (!seen.has(c.id)) add(c);
      // re-arm the shared memory with the healed list
      const value = { success: true, view: "batches", total: items.length, items, needsDirect: false, directUrls: [], healedAt: Date.now() };
      cache.set("batches", { at: Date.now(), value });
      return send(200, { success: true, view: "heal", accepted: clean.length, total: items.length });
    }
    if (view === "batches") {
      const out = params.source === "streamfiles" ? await ntStreamfilesBatches() : await ntBatches();
      return send(out.success ? 200 : 502, out);
    }
    if (view === "details") {
      const out = params.source === "streamfiles" ? await ntStreamfilesDetails(String(params.course || "")) : await ntDetails(String(params.course || ""));
      return send(out.success ? 200 : 502, out);
    }
    if (view === "content") {
      const out = params.source === "streamfiles" ? await ntStreamfilesContent(String(params.course || ""), String(params.folder || "0")) : await ntContent(String(params.course || ""), String(params.folder || "0"));
      // An empty folder (or an announced, unfilled batch) is a valid
      // answer, not a gateway failure: 200, so caches, the service
      // worker and HTTP-level readers all treat it as the answer it is.
      return send(out.success || out.empty ? 200 : 502, out);
    }
    if (view === "export" || view === "tree") {
      const maxFolders = Math.min(500, Math.max(1, Number(params.max) || 500));
      const out = await ntExportCourse(String(params.course || ""), { maxFolders });
      if (params.summary) {
        // Polling form: advances the same stored walk but returns only the
        // progress counters, so clients can loop without hauling the JSON.
        return send(out.success ? 200 : 502, {
          success: out.success,
          view: "export-summary",
          course: out.course,
          folderCount: out.folderCount,
          itemCount: out.itemCount,
          truncated: out.truncated,
          pending: (out._pending || []).length,
          pendingIds: (out._pending || []).slice(0, 40).map((x) => x.id),
          errors: (out.errors || []).length,
          errorSamples: (out.errors || []).slice(-8),
          generatedAt: out.generatedAt,
        });
      }
      if (params.download) {
        res.setHeader("Content-Disposition", `attachment; filename="nexttopper-${String(params.course || "course").replace(/[^a-z0-9-]/gi, "")}-content-urls.json"`);
      }
      return send(out.success ? 200 : 502, out);
    }
    if (view === "play") return send(200, params.source === "streamfiles" ? await ntStreamfilesPlay(params) : await ntPlay(params));
    if (view === "playlist") return ntPlaylist(req, res, String(params.u || ""), { player: ntFlag(params.player) });
    if (view === "idsweep") {
      return send(200, await ntIdSweep({ from: Number(params.from) || 1, to: Number(params.to) || 25 }));
    }
    if (view === "relayprobe") {
      // Bounded diagnosis: one GET catalogue call through every hop
      // in the chain, with each hop's exact status — the fast way to
      // see which leg is refusing (zone 530 vs relay 521/403).
      const endpoint = String(params.endpoint || "all-courses");
      if (!NT_API_ENDPOINTS.has(endpoint)) return send(200, { success: false, error: "endpoint not whitelisted" });
      const body = { view_type: "1", cat_id: "0", page: "1", limit: "3", is_free: "0" };
      const target = ntGetUrl(ntBase(), endpoint, body);
      const headers = { "User-Agent": UA, Accept: "application/json, */*" };
      const hops = [{ hop: "direct-get", url: target }, ...NT_RELAYS.map((r, i) => ({ hop: i ? "codetabs" : "allorigins", url: r(target) }))];
      const results = [];
      for (const h of hops) {
        const got = await fetchJsonVia(h.url, headers, 12000);
        results.push({ hop: h.hop, status: got.status, ok: got.ok, head: got.body ? JSON.stringify(got.body).slice(0, 200) : (got.error || "").slice(0, 200) });
      }
      return send(200, { success: true, view: "relayprobe", target, results });
    }
    if (view === "probe") {
      const out = await ntBatches();
      return send(200, {
        success: out.success,
        base: ntBase(),
        routes: [{ route: "/nexttopper/api/all-courses", ok: out.success, count: out.total || 0 }],
        sampleCourse: out.items?.[0]?.title || "",
      });
    }
    return send(400, { success: false, error: `unknown Next Toppers view: ${view}` });
  } catch (err) {
    return send(502, { success: false, error: String(err?.message || err).slice(0, 200) });
  }
}
