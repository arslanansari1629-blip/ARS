import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";

const HTML = await readFile(new URL("../public/nexttopper.html", import.meta.url), "utf8");
const MODULE = new URL("../public/assets/nexttopper.js", import.meta.url).href;
let moduleSequence = 0;

const jsonResponse = (value) => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(value),
});

async function bootBrowser({ cachedItems, fetchImpl, url = "https://nexttopper.test/nexttopper" }) {
  const dom = new JSDOM(HTML, {
    url,
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.scrollTo = () => {};
  const globals = {
    window,
    document: window.document,
    localStorage: window.localStorage,
    location: window.location,
    CustomEvent: window.CustomEvent,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
  };
  const previous = new Map();
  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", { value: fetchImpl, writable: true, configurable: true });
  if (cachedItems) {
    window.localStorage.setItem(
      "arsvibe.nt.tree.v1",
      JSON.stringify({ "264:0": { at: Date.now(), items: cachedItems } })
    );
  }
  await import(`${MODULE}?nested-folder-test=${++moduleSequence}`);
  return {
    window,
    async close() {
      for (const key of Object.keys(globals)) {
        const descriptor = previous.get(key);
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
      if (previousFetch) Object.defineProperty(globalThis, "fetch", previousFetch);
      else delete globalThis.fetch;
      window.close();
    },
  };
}

async function waitFor(window, selector, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const element = window.document.querySelector(selector);
    if (element) return element;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Timed out waiting for ${selector}; content=${window.document.querySelector("#ntContent")?.innerHTML || ""}`
  );
}

async function click(window, selector) {
  const element = await waitFor(window, selector);
  element.dispatchEvent(new window.Event("click", { bubbles: true }));
}

async function runNestedFolderScenario({ numericCachedId }) {
  const requests = [];
  const fetchImpl = async (input) => {
    const url = new URL(String(input), "https://nexttopper.test");
    requests.push(url.search);
    const view = url.searchParams.get("view");
    const folder = url.searchParams.get("folder");
    if (view === "batches") {
      return jsonResponse({ success: true, items: [{ id: "264", title: "Abhay Class 10th", class: "Class 10" }] });
    }
    if (view === "details") {
      return jsonResponse({ success: true, course: { id: "264", title: "Abhay Class 10th", description: "" } });
    }
    if (view === "content" && folder === "0") {
      // Keep the root response in flight while the reader opens Science.
      await new Promise((resolve) => setTimeout(resolve, 500));
      return jsonResponse({
        success: true,
        total: 1,
        items: [{ id: "23265", title: "Science", kind: "folder", counts: { folders: 4 } }],
      });
    }
    if (view === "content" && folder === "23265") {
      return jsonResponse({
        success: true,
        total: 2,
        items: [
          { id: "23538", title: "Lecture", kind: "folder", counts: { videos: 1 } },
          { id: "23266", title: "Notes", kind: "folder", counts: { pdfs: 1 } },
        ],
      });
    }
    if (view === "content" && folder === "23538") {
      return jsonResponse({
        success: true,
        total: 1,
        items: [{ id: "37217", title: "Human Eye L2", kind: "video", duration: "100" }],
      });
    }
    return jsonResponse({ success: false, error: `Unexpected request: ${url}` });
  };
  const session = await bootBrowser({
    cachedItems: [
      {
        id: numericCachedId ? 23265 : "23265",
        title: "Science",
        kind: "folder",
        counts: { folders: 4 },
      },
    ],
    fetchImpl,
  });
  try {
    await click(session.window, '[data-open="264"]');
    await click(session.window, '[data-item="23265"]');
    await click(session.window, '[data-item="23538"]');
    await waitFor(session.window, '[data-item="37217"]');
    // The delayed root response must not overwrite this deeper folder.
    await new Promise((resolve) => setTimeout(resolve, 650));
    assert.ok(session.window.document.querySelector('[data-item="37217"]'));
    assert.equal(session.window.document.querySelector('[data-item="23265"]'), null);
    assert.match(session.window.document.querySelector("#ntContentStatus").textContent, /1 item/);
    assert.ok(requests.some((query) => query.includes("folder=23265")));
    assert.ok(requests.some((query) => query.includes("folder=23538")));
  } finally {
    await session.close();
  }
}

test("nested Next Toppers folders survive numeric cached ids and out-of-order responses", async () => {
  await runNestedFolderScenario({ numericCachedId: true });
  await runNestedFolderScenario({ numericCachedId: false });
});

test("course and folder deep links open Abhay Social Science lectures and notes", async () => {
  const requests = [];
  const fetchImpl = async (input) => {
    const url = new URL(String(input), "https://nexttopper.test");
    requests.push(url.search);
    const view = url.searchParams.get("view");
    const folder = url.searchParams.get("folder");
    if (view === "batches") {
      return jsonResponse({ success: true, items: [{ id: "264", title: "Abhay Class 10th", class: "Class 10" }] });
    }
    if (view === "details") {
      return jsonResponse({ success: true, course: { id: "264", title: "10TH Abhay Batch 2027", description: "" } });
    }
    if (view === "content" && folder === "0") {
      return jsonResponse({
        success: true,
        total: 1,
        items: [{ id: "23182", title: "Social Science", kind: "folder", counts: { folders: 4, videos: 15, pdfs: 24 } }],
      });
    }
    if (view === "content" && folder === "23182") {
      return jsonResponse({
        success: true,
        total: 4,
        items: [
          { id: "24143", title: "PYQs", kind: "folder", counts: { pdfs: 7 } },
          { id: "23998", title: "Homework Solutions", kind: "folder", counts: { pdfs: 7 } },
          { id: "23569", title: "Lecture", kind: "folder", counts: { videos: 15 } },
          { id: "23184", title: "Notes", kind: "folder", counts: { pdfs: 10 } },
        ],
      });
    }
    if (view === "content" && folder === "23569") {
      // The primary Nexthope path can be challenged even though the
      // challenge-free Streamfiles mirror has the same lecture tree.
      if (url.searchParams.get("source") !== "streamfiles") {
        throw new Error("All promises were rejected");
      }
      return jsonResponse({
        success: true,
        total: 1,
        items: [{ id: "37434", title: "Money and Credit L2", kind: "video", duration: "4065", locked: 1, purchased: 0 }],
      });
    }
    if (view === "content" && folder === "23184") {
      return jsonResponse({
        success: true,
        total: 1,
        items: [{ id: "37548", title: "Money and Credit | L2", kind: "pdf" }],
      });
    }
    return jsonResponse({ success: false, error: `Unexpected request: ${url}` });
  };
  const session = await bootBrowser({
    url: "https://nexttopper.test/nexttopper?course=264&folder=23182",
    fetchImpl,
  });
  try {
    await waitFor(session.window, '[data-item="23569"]');
    assert.equal(session.window.document.querySelector("#ntCourse").hidden, false);
    assert.equal(session.window.document.querySelector("#ntCatalogue").hidden, true);
    assert.match(session.window.document.querySelector("#ntCrumbs").textContent, /Social Science/);

    await click(session.window, '[data-item="23569"]');
    await waitFor(session.window, '[data-item="37434"]');
    assert.match(session.window.document.querySelector("#ntContent").textContent, /Money and Credit L2/);
    assert.match(session.window.document.querySelector('[data-item="37434"]').textContent, /locked/i);
    await click(session.window, '[data-item="37434"]');
    await waitFor(session.window, "#ntContentStatus");
    assert.match(session.window.document.querySelector("#ntContentStatus").textContent, /purchase required/i);

    // Return to Social Science, then open Notes through the same tree.
    await click(session.window, '[data-crumb="1"]');
    await waitFor(session.window, '[data-item="23184"]');
    await click(session.window, '[data-item="23184"]');
    await waitFor(session.window, '[data-item="37548"]');
    assert.match(session.window.document.querySelector("#ntContent").textContent, /Money and Credit \| L2/);
    assert.ok(requests.some((query) => query.includes("folder=23182")));
    assert.ok(requests.some((query) => query.includes("folder=23569")));
    assert.ok(requests.some((query) => query.includes("folder=23184")));
    assert.ok(requests.some((query) => query.includes("source=streamfiles")), "a failed primary folder request must try the mirror");
  } finally {
    await session.close();
  }
});
