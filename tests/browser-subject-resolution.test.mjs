import test from "node:test";
import assert from "node:assert/strict";

const BATCH = "6acc6da838f6f1f44a229f61";
const SLUG = "mathematics-414671";
const BATCH_SUBJECT = "6ad3156aef8ad9d3da0f54fd";
const GENERIC_SUBJECT = "642c1fcf91f5780018afa536";
const CHAPTER = "69dc843271d06abbf3869763";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("browser relay resolves a slug and tries the modern subject route", async () => {
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    seen.push(url);
    const path = new URL(url, "https://relay.invalid");
    if (path.pathname === "/api/contents") {
      return json({ success: true, needsProxy: true, auth: false, reason: "server blocked" });
    }
    if (path.pathname === "/api/batch") {
      return json({
        success: true,
        batch: { id: BATCH, name: "Brahmastra" },
        subjects: [{ id: BATCH_SUBJECT, subjectId: GENERIC_SUBJECT, slug: SLUG, name: "Mathematics" }],
      });
    }
    const decoded = decodeURIComponent(url);
    if (decoded.includes("SubjectInfo")) return json({ error: "legacy route unavailable" }, 404);
    if (decoded.includes(`/v2/batches/${BATCH}/subject/${BATCH_SUBJECT}/topics`)) {
      return json({ data: { data: [{ _id: CHAPTER, name: "Units", displayOrder: 1 }] } });
    }
    return json({ error: "not found" }, 404);
  };

  try {
    const { loadChapters } = await import("../public/assets/data.js");
    const out = await loadChapters(BATCH, SLUG);
    assert.equal(out.chapters[0].id, CHAPTER);
  } finally {
    globalThis.fetch = realFetch;
  }

  const decoded = seen.map((url) => decodeURIComponent(url)).join("\n");
  assert.match(decoded, new RegExp(`SubjectId=${GENERIC_SUBJECT}`));
  assert.match(decoded, new RegExp(`/subject/${BATCH_SUBJECT}/topics`));
  assert.ok(!decoded.includes(`/subject/${SLUG}/`), "the slug must not be sent as a route id");
});
