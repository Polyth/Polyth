// A pressed notification: nothing may stay in front of what it opens, an
// agent's run is shown by its package, and a chat is shown at its newest.
import { test } from "node:test";
import assert from "node:assert/strict";

const kept = new Map<string, string>();
const storage = {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => { kept.set(key, value); },
  removeItem: (key: string) => { kept.delete(key); },
};
Object.assign(globalThis, { localStorage: storage, sessionStorage: storage });

const { getState, setSidebarOpen } = await import("../src/store.ts");
const { openNotificationRecord, openNotifiedSession } = await import("../src/notificationTarget.ts");
const { openedByPackage, registerNoticeOpener } = await import("../src/noticeLanding.ts");
const { awaitListingClaims, settleListingClaims } = await import("../src/sessionListing.ts");
const { loadTimelineAnchor, saveTimelineAnchor } = await import("../src/timelineAnchor.ts");
const { onTimelineTailRequest } = await import("../src/timelineTail.ts");

const run = { sessionId: "run-1", projectId: "p", origin: { source: "agents", label: "Stock keeper" } };

function opening() {
  const opened: string[] = [];
  return { opened, open: async (id: string) => { opened.push(`${id}${getState().sidebarOpen ? " behind the navigator" : ""}`); } };
}

test("a chat opens in front of the navigator the person had left open, at its newest message", async () => {
  const { opened, open } = opening();
  const asked: string[] = [];
  const off = onTimelineTailRequest((id) => { asked.push(id); });
  saveTimelineAnchor("chat", { id: "m1", offset: 40, atBottom: false });
  setSidebarOpen(true);
  await openNotificationRecord({ sessionId: "chat", projectId: "p" }, open);
  assert.equal(getState().sidebarOpen, false);
  assert.deepEqual(asked, ["chat"], "a chat on screen already goes there at once");
  assert.equal(loadTimelineAnchor("chat")?.atBottom, true, "a chat drawn later opens there");
  // An alert that carries only the session, with no inbox row of it.
  setSidebarOpen(true);
  await openNotifiedSession("other", open);
  assert.deepEqual(opened, ["chat", "other"]);
  off();
});

test("a notice of an agent's run is shown by the package that ran it, else as the session", async () => {
  const { opened, open } = opening();
  const shown: unknown[] = [];
  let takes = true;
  const off = registerNoticeOpener("agents", (notice) => { shown.push(notice); return takes; });
  setSidebarOpen(true);
  await openNotificationRecord(run, open);
  assert.deepEqual([shown, opened, getState().sidebarOpen], [[{ sessionId: "run-1", projectId: "p" }], [], false]);
  takes = false;
  await openNotificationRecord(run, open);
  assert.deepEqual(opened, ["run-1"], "the package does not know this session");
  await openNotificationRecord({ ...run, origin: { source: "monitoring", label: "Host" } }, open);
  assert.equal(shown.length, 2, "another package's session is not asked about");
  assert.equal(opened.length, 2);
  off();
  await openNotificationRecord(run, open);
  assert.equal(opened.length, 3, "the package is gone");
});

test("pressed while Polyth was closed: it waits for the packages, but not for ever", async () => {
  awaitListingClaims();
  const waiting = openedByPackage(run);
  const off = registerNoticeOpener("agents", () => true);
  settleListingClaims();
  assert.equal(await waiting, true);
  off();
  awaitListingClaims();
  assert.equal(await openedByPackage(run, 5), false);
  settleListingClaims();
  const broken = registerNoticeOpener("agents", () => Promise.reject(new Error("offline")));
  assert.equal(await openedByPackage(run), false);
  broken();
});
