// The block, the dialog, the row word and the header line, mounted in Happy DOM
// against a stubbed server. Assertions compare strings only: a failing diff of
// DOM objects exhausts the test process.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { SessionEvent } from "@polyth/contracts";
import type { ConversationStartRequest, WebPackageHost } from "@polyth/web-sdk";
import type { TeamTask } from "../src/model.ts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event, CustomEvent: dom.CustomEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.assign(globalThis, {
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
});

const task: TeamTask = {
  id: "t1", conversationId: "chat", sourceSeqs: [2], title: "Fix login", brief: "The button does nothing.",
  createdBy: "ann", builder: "bea", projectId: "prj", stage: "brief", createdAt: 1, updatedAt: 1, history: [],
};
let me = "bea";
let served: TeamTask[] = [task];
const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  if (init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    posts.push({ path, body });
    return json({ task: { ...task, updatedAt: 2, stage: "build", sessionId: "agent" } });
  }
  if (path.includes("/mention-candidates")) {
    return json({ items: [{ userId: "ann", name: "Ann", access: "manage" }, { userId: "bea", name: "Bea", access: "collaborate" }].filter((p) => p.userId !== me) });
  }
  if (path.startsWith("/api/team-tasks?")) return json({ tasks: served, me });
  throw new Error(`unstubbed request: ${path}`);
}) as typeof fetch;

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: TaskBlock } = await import("../widgets/TaskBlock.tsx");
const { default: NewTaskLayer } = await import("../widgets/NewTaskDialog.tsx");
const { TaskHeaderLine, TaskRowStage } = await import("../widgets/TaskMarks.tsx");
const { openNewTask } = await import("../widgets/dialogStore.ts");
const { acceptTasks, resetTeamTasks } = await import("../widgets/client.ts");

const event = (seq: number, type: string, data: object, sessionId = "chat"): SessionEvent =>
  ({ id: `e${seq}`, sessionId, seq, time: seq, type, data, v: 1 }) as SessionEvent;
const created = event(3, "team-task/created", { task });
const log: Record<string, SessionEvent[]> = {
  chat: [event(2, "person/message", { text: "Fix login please", author: { userId: "ann" }, mentions: [] }), created],
};
const starts: ConversationStartRequest[] = [];
const opened: Array<[string, unknown]> = [];
const host = {
  sessions: { events: (id: string) => log[id] ?? [], subscribe: () => () => {}, get: () => undefined },
  conversation: {
    openConversationStart: (request: ConversationStartRequest) => { starts.push(request); return true; },
    openSession: async (id: string, options?: unknown) => { opened.push([id, options]); },
  },
  errors: { friendly: (action: string) => action },
} as unknown as WebPackageHost;

const settle = async () => {
  for (let round = 0; round < 6; round += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};
async function mount(element: ReturnType<typeof createElement>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(element));
  await settle();
  return {
    text: () => container.textContent ?? "",
    buttons: () => [...container.querySelectorAll("button")].map((button) => button.textContent ?? ""),
    press: async (label: string) => {
      const button = [...document.querySelectorAll("button")].find((item) => item.textContent === label);
      assert.ok(Boolean(button), `a "${label}" button`);
      await act(async () => button!.click());
      await settle();
    },
    unmount: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

test("the builder sees the block and starts it with the task prefilled", async () => {
  resetTeamTasks();
  const view = await mount(createElement(TaskBlock, { host, event: created }));
  assert.match(view.text(), /Task.*by Ann.*Fix login.*The button does nothing\..*Builds — You.*Reviews — Nobody yet/);
  assert.match(view.text(), /BriefPlanBuildReviewRelease/);
  assert.deepEqual(view.buttons(), ["Start", "Move to…"]);
  await view.press("Start");
  const request = starts.at(-1)!;
  assert.deepEqual(
    [request.sessionId, [...request.sourceSeqs], request.title, request.prompt, request.projectId],
    ["chat", [2], "Fix login", "The button does nothing.", "prj"],
  );
  assert.deepEqual([request.participants, request.clientOperationId], ["none", "team-task-start:t1"]);
  await act(async () => request.onStarted!("agent"));
  await settle();
  assert.deepEqual(posts.at(-1), { path: "/api/team-tasks/t1/start", body: { sessionId: "agent" } });
  // The stored answer replaces the card from history at once.
  assert.deepEqual(view.buttons(), ["Open task chat", "Move to…"]);
  await view.press("Open task chat");
  assert.deepEqual(opened, [["agent", { back: true }]], "with Back to the chat the task stands in");
  await view.unmount();
});

test("a reader who is not on the task has no actions", async () => {
  resetTeamTasks();
  me = "dan";
  served = [task];
  const view = await mount(createElement(TaskBlock, { host, event: created }));
  assert.match(view.text(), /by Ann.*Builds — Bea/);
  assert.deepEqual(view.buttons(), []);
  await view.unmount();
});

test("the row word and the header line name the stage of a task's chat only", async () => {
  resetTeamTasks();
  acceptTasks([{ ...task, stage: "review", sessionId: "agent", updatedAt: 5 }]);
  const row = await mount(createElement("div", null,
    createElement(TaskRowStage, { sessionId: "agent" }),
    createElement(TaskRowStage, { sessionId: "chat" })));
  assert.equal(row.text(), "Review");
  await row.unmount();
  resetTeamTasks();
  log.agent = [event(1, "team-task/updated", { task: { ...task, stage: "build", sessionId: "agent" } }, "agent")];
  const header = await mount(createElement(TaskHeaderLine, { host, sessionId: "agent" }));
  assert.equal(header.text(), "Task · Build");
  await header.unmount();
});

test("the New task dialog creates from the chosen messages with the default people", async () => {
  resetTeamTasks();
  me = "bea";
  served = [];
  posts.length = 0;
  let done = 0;
  const view = await mount(createElement(NewTaskLayer, { host }));
  await act(async () => openNewTask({ conversationId: "chat", seqs: [2], done: () => { done += 1; } }));
  await settle();
  assert.match(document.body.textContent ?? "", /New task.*Title.*Brief.*Builds.*Reviews.*Create task/);
  assert.equal(document.querySelector("input")?.value, "Fix login please");
  await view.press("Create task");
  const sent = posts.at(-1)!;
  assert.equal(sent.path, "/api/team-tasks");
  const { clientOperationId, ...body } = sent.body;
  assert.equal(typeof clientOperationId, "string");
  assert.deepEqual(body, {
    conversationId: "chat", sourceSeqs: [2], title: "Fix login please", brief: "Fix login please",
    builder: "ann", reviewer: "bea",
  });
  assert.equal(done, 1);
  assert.equal(document.querySelector("input"), null);
  await view.unmount();
});
