// The agents' row on the new-chat screen and on top of the project list.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: AgentsRow, agentFaces } = await import("../widgets/AgentsRow.tsx");
const { takeAgentPageRequest } = await import("../widgets/agentsStore.ts");

const agent = (id: string, over: Partial<ScheduleTaskDto> = {}): ScheduleTaskDto => ({
  id, projectId: "home", title: id, prompt: id, kind: "manual", manualOnly: true, enabled: true,
  createdAt: 1, updatedAt: 1, runs: 0, target: { mode: "dedicated-session" }, history: [], ...over,
} as ScheduleTaskDto);
const working = { runId: "r", startedAt: 1, status: "running", trigger: "manual", sessionId: "s" };
const AGENTS = [
  agent("Paused", { enabled: false }),
  agent("Quiet", { createdAt: 2 }),
  agent("Working", { createdAt: 3, history: [working] as ScheduleTaskDto["history"] }),
  agent("News", { createdAt: 4, seenAt: 1, history: [{ runId: "n", startedAt: 5, finishedAt: 9, status: "ok", trigger: "schedule", signal: "update", headline: "Done" }] as ScheduleTaskDto["history"] }),
  agent("Asks", { createdAt: 5, projectId: "polyth", history: [{ ...working, waiting: [{ requestId: "q", kind: "question", since: 1 }] }] as unknown as ScheduleTaskDto["history"] }),
  agent("Message", { target: { mode: "existing-session", sessionId: "s" } } as Partial<ScheduleTaskDto>),
];

test("who waits for the person comes first, then who has news; a paused agent last, a chat's scheduled message never", () => {
  assert.deepEqual(agentFaces(AGENTS).map(({ agent: { id } }) => id), ["Asks", "News", "Quiet", "Working", "Paused"]);
  assert.deepEqual(agentFaces(AGENTS, " wor ").map(({ agent: { id } }) => id), ["Working"], "the project list's search narrows it");
});

test("a tap opens the agent's own conversation at the newest; nobody to show draws nothing", async () => {
  let tasks: ScheduleTaskDto[] = AGENTS;
  globalThis.fetch = (async () => new Response(JSON.stringify({ tasks, loopErrors: [] }), { headers: { "content-type": "application/json" } })) as typeof fetch;
  const opened: unknown[][] = [];
  const host = { navigation: { openPage: (...args: unknown[]) => { opened.push(args); return true; } } } as unknown as WebPackageHost;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const show = async (props: Record<string, unknown> = {}) => {
    const root = createRoot(container);
    await act(async () => { root.render(createElement(AgentsRow, { host, ...props })); await new Promise((done) => setTimeout(done, 20)); });
    return () => act(async () => { root.unmount(); });
  };
  let navigated = 0;
  let close = await show({ onNavigate: () => { navigated += 1; } });
  const faces = [...container.querySelectorAll("button")];
  assert.deepEqual(faces.map((face) => face.textContent), ["Asks", "News", "Quiet", "Working", "Paused"]);
  assert.match(faces[0]!.getAttribute("aria-label") ?? "", /^Open agent Asks\. \S/, "its state is said, not only coloured");
  assert.equal(container.querySelector(".agents-row")!.getAttribute("data-full"), "true", "enough faces to fill a phone's line");
  await act(async () => faces[0]!.click());
  assert.deepEqual(opened, [["agents", "Asks", { projectId: "polyth" }]]);
  assert.deepEqual(takeAgentPageRequest("Asks"), { agentId: "Asks", tab: "conversation", latest: true });
  assert.equal(navigated, 1);
  await close();

  close = await show({ query: "ask", placement: "picker" });
  const narrowed = container.querySelector(".agents-row")!;
  assert.equal(narrowed.hasAttribute("data-full"), false, "a few faces stay a centred group");
  assert.equal(narrowed.getAttribute("data-placement"), "picker", "the project list has a margin of its own");
  await close();

  tasks = [];
  close = await show();
  assert.equal(container.childElementCount, 0);
  await close();
  close = await show({ editing: true });
  assert.equal(container.textContent, "Agents", "while arranging it still has something to hold");
  await close();
});
