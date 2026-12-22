import { test } from "node:test";
import assert from "node:assert/strict";
import type { NotificationActionOutcome } from "@polyth/contracts";
import { installNoticeActions, liveNoticeActions, liveNoticeTap, noticeBootParams, openNoticeTarget, performNoticeAction, type NoticeActionHost } from "../src/noticeActions.ts";
import { canOpenNotification } from "../src/notificationCentre.ts";

function rig(answer: NotificationActionOutcome | Error, row: { sessionId: string; projectId: string } | null = { sessionId: "", projectId: "p1" }) {
  const log: string[] = [];
  const host: NoticeActionHost = {
    post: async (nid, aid) => { log.push(`post ${nid} ${aid}`); if (answer instanceof Error) throw answer; return answer; },
    toast: (m) => log.push(`toast ${m}`),
    openSession: async (id) => { log.push(`session ${id}`); },
    openProject: (id) => { log.push(`project ${id}`); },
    record: async () => row ?? undefined,
    deliverIntent: (pkg, intent) => log.push(`intent ${pkg} ${intent.projectId} ${intent.intent}`),
  };
  return { log, off: installNoticeActions(host) };
}

test("done shows the line, then opens the target and hands the package its intent", async () => {
  const t = rig({ status: "done", actionId: "go", message: "Logged", open: { projectId: "p1", packageId: "coach", intent: "practice:1" } });
  const outcome = await performNoticeAction("n1", "go");
  assert.equal(outcome?.status, "done");
  assert.deepEqual(t.log, ["post n1 go", "toast Logged", "project p1", "intent coach p1 practice:1"]);
  t.off();
});

test("answered and stale show the earlier line; a session target opens the session, not the project", async () => {
  for (const status of ["answered", "stale"] as const) {
    const t = rig({ status, actionId: "go", message: "Already", open: { projectId: "p1", sessionId: "s1" } });
    await performNoticeAction("n1", "go");
    assert.deepEqual(t.log, ["post n1 go", "toast Already", "session s1"]);
    t.off();
  }
});

test("a done outcome without a message or target only posts", async () => {
  const t = rig({ status: "done", actionId: "go" });
  await performNoticeAction("n1", "go");
  assert.deepEqual(t.log, ["post n1 go"]);
  t.off();
});

test("expired and unavailable open the notification's own target", async () => {
  for (const status of ["expired", "unavailable"] as const) {
    const t = rig({ status, actionId: "go", message: "ignored" });
    await performNoticeAction("n1", "go");
    assert.deepEqual(t.log, ["post n1 go", "project p1"], "no toast for a notice that cannot be answered");
    t.off();
  }
  const chat = rig({ status: "expired", actionId: "go" }, { sessionId: "s9", projectId: "p1" });
  await performNoticeAction("n1", "go");
  assert.deepEqual(chat.log, ["post n1 go", "session s9"]);
  chat.off();
});

test("a failed request opens the notification's own target and resolves undefined", async () => {
  const t = rig(new Error("offline"));
  assert.equal(await performNoticeAction("n1", "go"), undefined);
  assert.deepEqual(t.log, ["post n1 go", "project p1"]);
  t.off();
  const unknown = rig(new Error("offline"), null);
  assert.equal(await performNoticeAction("n1", "go"), undefined);
  assert.deepEqual(unknown.log, ["post n1 go"]);
  unknown.off();
});

test("an intent needs both the package id and the intent text", async () => {
  const t = rig({ status: "done", actionId: "go" });
  await openNoticeTarget({ projectId: "p1", packageId: "coach" } as never);
  await openNoticeTarget({ projectId: "p1", intent: "x" } as never);
  assert.deepEqual(t.log, ["project p1", "project p1"]);
  t.off();
});

test("without an installed host nothing happens", async () => {
  assert.equal(await performNoticeAction("n1", "go"), undefined);
  await openNoticeTarget({ projectId: "p1" });
});

test("banner buttons: unexpired and undecided only, at most two", () => {
  const actions = [{ id: "a", title: "A", mode: "background" as const }, { id: "b", title: "B", mode: "open" as const }];
  assert.deepEqual(liveNoticeActions({ actions, actionsExpireAt: 2_000 }, 1_000).map((a) => a.id), ["a", "b"]);
  assert.deepEqual(liveNoticeActions({ actions, actionsExpireAt: 1_000 }, 1_000), []);
  assert.deepEqual(liveNoticeActions({ actions, actionsExpireAt: 2_000, acted: { actionId: "a", at: 1 } }, 1_000), []);
  assert.deepEqual(liveNoticeActions({}, 1_000), []);
  assert.deepEqual(liveNoticeActions({ actions, actionsExpireAt: undefined }, 1_000), []);
});

test("boot params are read once and stripped, other params stay", () => {
  assert.deepEqual(noticeBootParams("?notice=n1&noticeAction=go&x=1"), { notice: { notificationId: "n1", actionId: "go" }, cleaned: "?x=1" });
  assert.deepEqual(noticeBootParams("?project=p1"), { projectId: "p1", cleaned: "" });
  assert.deepEqual(noticeBootParams("?notice=n1"), { cleaned: "" }, "a notice without its action does nothing");
  assert.deepEqual(noticeBootParams(""), { cleaned: "" });
});

test("a row naming a project and no chat opens only a project the person can open", () => {
  const row = { sessionId: "", projectId: "p1" };
  assert.equal(canOpenNotification(row, [], new Set(["p1"])), true);
  assert.equal(canOpenNotification(row, [], new Set(["p2"])), false);
  assert.equal(canOpenNotification(row, []), false);
  assert.equal(canOpenNotification({ sessionId: "s1", projectId: "p1" }, [{ id: "s1", projectId: "p1" }]), true);
  assert.equal(canOpenNotification({ sessionId: "", projectId: "" }, []), false);
});

test("liveNoticeTap is the tap while unexpired and undecided; acted, expired or missing -> undefined", () => {
  assert.equal(liveNoticeTap({ noticeTap: "peek", actionsExpireAt: 2_000 }, 1_000), "peek");
  assert.equal(liveNoticeTap({ noticeTap: "peek", actionsExpireAt: 1_000 }, 1_000), undefined);
  assert.equal(liveNoticeTap({ noticeTap: "peek", actionsExpireAt: 2_000, acted: { actionId: "done", at: 1 } }, 1_000), undefined);
  assert.equal(liveNoticeTap({ actionsExpireAt: 2_000 }, 1_000), undefined);
  assert.equal(liveNoticeTap({ noticeTap: "peek" }, 1_000), undefined);
});

test("an answered tap with its fallback target opens it without a toast", async () => {
  const t = rig({ status: "answered", actionId: "done", open: { projectId: "p1" } });
  assert.equal((await performNoticeAction("n1", "peek"))?.status, "answered");
  assert.deepEqual(t.log, ["post n1 peek", "project p1"]);
  t.off();
});
