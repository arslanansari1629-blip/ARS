import test from "node:test";
import assert from "node:assert/strict";

process.env.PW_UPSTREAM_BASE = "pw";

const BATCH = "6acc6da838f6f1f44a229f61";
const SLUG = "mathematics-414671";
const BATCH_SUBJECT = "6ad3156aef8ad9d3da0f54fd";
const GENERIC_SUBJECT = "642c1fcf91f5780018afa536";
const CHAPTER = "69dc843271d06abbf3869763";
const LECTURE = "69dce295b4ecb06768828339";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("slug links resolve to the batch-subject id for chapter and lecture routes", async () => {
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    seen.push(url);
    if (/generate_token/.test(url)) return new Response("guest-token", { status: 200 });
    if (/\/BatchInfo\?|\/v3\/batches\/.*\/details/.test(url)) {
      return json({
        data: {
          _id: BATCH,
          name: "Brahmastra",
          subjects: [
            {
              _id: BATCH_SUBJECT,
              subjectId: GENERIC_SUBJECT,
              subject: "Mathematics",
              slug: SLUG,
              displayOrder: 1,
              lectureCount: 20,
              tagCount: 15,
            },
          ],
        },
      });
    }
    if (url.includes("/topics?")) {
      return json({ data: url.includes("page=2") ? [] : [{ _id: CHAPTER, name: "Units", displayOrder: 1 }] });
    }
    if (url.includes("/contents?")) {
      return json({
        data: url.includes("page=2")
          ? []
          : [{ _id: LECTURE, topic: "Units lecture", videoDetails: { name: "Units lecture", status: "Ready" } }],
      });
    }
    return json({ error: "not found" }, 404);
  };

  try {
    const { fetchChapters, fetchChapterContents } = await import("../lib/api-data.mjs");
    const chapters = await fetchChapters(BATCH, SLUG);
    assert.equal(chapters.ok, true, chapters.error);
    assert.equal(chapters.chapters[0].id, CHAPTER);

    const contents = await fetchChapterContents(BATCH, SLUG, CHAPTER, "videos");
    assert.equal(contents.ok, true, contents.error);
    assert.equal(contents.items[0].id, LECTURE);
  } finally {
    globalThis.fetch = realFetch;
  }

  const chapterCalls = seen.filter((url) => /\/v[12]\/batches\/.*\/topics/.test(url));
  const contentCalls = seen.filter((url) => url.includes("/v2/batches/") && url.includes("/contents?"));
  assert.ok(chapterCalls.some((url) => url.includes(`/v1/batches/${BATCH}/subject/${BATCH_SUBJECT}/topics`)), seen.join("\n"));
  assert.ok(contentCalls.some((url) => url.includes(`/subject/${BATCH_SUBJECT}/contents`)), seen.join("\n"));
  assert.ok(!chapterCalls.some((url) => url.includes(`/subject/${SLUG}/`)), "the slug must not be sent as an id");
});
