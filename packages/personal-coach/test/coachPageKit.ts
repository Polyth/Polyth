// The coach's page mounted for real over the package's own routes and a store
// of its own: what a test presses is written down by the server's code, and
// what it reads back is what the page would show.
import { mock } from "node:test";
import { join } from "node:path";
import type { AttachmentRef, RouteHandler, SaidMessage, SessionProjection, SpaceContext } from "@polyth/contracts";
import { fakeSessions } from "../../standing-chat/test/fakeSaid.ts";
import { personalCoachAboutRoutes } from "../src/aboutRoutes.ts";
import { personalCoachStandingRoutes } from "../src/book.ts";
import { personalCoachConversationRoutes } from "../src/conversations.ts";
import { personalCoachHoldRoutes } from "../src/holdRoutes.ts";
import { createCoachMatters } from "../src/matters.ts";
import { openMatters } from "@polyth/standing-chat/server";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { personalCoachOutreachRoutes } from "../src/outreachRoutes.ts";
import { createCoachProposalReviewStore } from "../src/proposals.ts";
import { personalCoachProposalRoutes } from "../src/proposalRoutes.ts";
import { personalCoachReminderRoutes } from "../src/reminderRoutes.ts";
import { personalCoachResultRoutes } from "../src/resultRoutes.ts";
import { personalCoachRoutes } from "../src/routes.ts";
import { personalCoachSessionRoute } from "../src/sessionRoute.ts";
import { personalCoachTalkRoutes } from "../src/talkRoutes.ts";
import { personalCoachTaskReminderRoutes } from "../src/taskReminderRoutes.ts";
import { personalCoachWeekRoutes } from "../src/weekRoutes.ts";
import { act, createElement, type ReactNode } from "react";
import { click, create, mount, named, settle, text, ui, write } from "./pagesFake.ts";
import { COACH_PROJECT, coachRow } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";

const { createCoachApi } = await import("../widgets/api.ts");
const { createCoachJourneyApi } = await import("../widgets/journeyApi.ts");
const { createCoachScope } = await import("../widgets/coachScope.ts");
const { default: CoachPage } = await import("../widgets/CoachPage.tsx");

/** A sheet shows what it holds while it is open; a menu's list always stands open. */
const pageUi = {
  ...ui,
  Menu: (props: Record<string, unknown>) => (props.renderContent
    ? props.open ? createElement("div", { role: "dialog", "aria-label": props.label as string }, (props.renderContent as (tools: object) => ReactNode)({ close() {}, sheet: true })) : null
    : ui.Menu(props as never)),
};

export const TODAY = "2026-12-21";
/** That hour of a day in December, UTC. */
export const at = (hhmm: string, day = TODAY): number => Date.parse(`${day}T${hhmm}:00Z`);
export interface Call { method: string; path: string; body: Record<string, unknown> }
export interface Person {
  store: CoachStore; review: ReturnType<typeof createCoachProposalReviewStore>;
  /** The store's clock: what is written next is written at this moment. */
  clock(moment: number): void;
  say(role: "user" | "assistant", words: string, when: number): void;
}

export const STEPS = [{ title: "Warm up", minutes: 2 }, { title: "Step up", sets: 1, reps: 10 }, { title: "Balance", minutes: 3 }];
/** A goal, a practice at 13:00 with an easier version, a task with an hour and one without. */
export function ordinary({ store }: Person) {
  const goal = store.createGoal({ title: "Walk 10 km", priority: 3, measure: { label: "walk", unit: "km", baseline: 2, target: 10 } });
  const stairs = store.createRoutine({ goalId: goal.id, title: "Stairs", cadence: { kind: "daily" }, preferredMinuteOfDay: 780, minutes: 12, steps: STEPS, easy: { minutes: 5, summary: "Only balance" } });
  const band = store.createCommitment({ title: "Buy a band", dueAt: at("17:30") });
  const route = store.createCommitment({ title: "Plan the route", plannedFor: at("12:00") });
  return { goal, stairs, band, route };
}

export async function open<T>(prepare: (person: Person) => T, options: {
  now?: number; onboarding?: "complete" | "new"; resource?: string;
  /** Requests that fail while this says so. */
  down?(call: Call): boolean;
  calendar?: boolean;
  /** The host's `useWindowBack`. */
  windowBack?(handler: (() => void) | null): boolean;
  /** A request that is answered only after this. */
  wait?(call: Call): Promise<void> | undefined;
} = {}) {
  const now = options.now ?? at("12:40");
  mock.timers.enable({ apis: ["Date"], now });
  localStorage.clear();
  let clock = at("09:00", "2026-12-01");
  const file = join(tempDir("coach-page-"), "coach.db");
  const store = createCoachStore(file, { now: () => clock });
  const review = createCoachProposalReviewStore(file);
  store.updateProfile({ timeZone: "UTC", ...(options.onboarding === "new" ? {} : { onboardingState: "complete" as const, rhythm: "active" as const }) });
  const thread = "s-thread";
  store.kvSet("thread:user", thread);
  const messages: SaidMessage[] = [];
  const say = (role: "user" | "assistant", words: string, when: number, extra: Partial<SaidMessage> = {}): SaidMessage => {
    const said: SaidMessage = { id: `m${messages.length + 1}`, sessionId: thread, seq: messages.length + 1, role, text: words, time: when, ...extra };
    messages.push(said);
    return said;
  };
  const made = prepare({ store, review, say, clock: (moment) => { clock = moment; } });
  clock = now;

  const space: SpaceContext = { spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner", deployment: "local-trusted", storageDir: "/nowhere" };
  const row = (id: string, title: string, when: number) => ({ id, projectId: COACH_PROJECT, spaceId: space.spaceId, createdAt: when, updatedAt: when, status: "idle", title }) as SessionProjection;
  const rows = [row(thread, "Coach", now), row("old-1", "How to start walking", at("10:00", "2026-11-02"))];
  const sessions = {
    ...fakeSessions(messages), list: async () => rows, get: async (id: string) => rows.find((one) => one.id === id), events: async () => [], snapshot: async (id: string) => rows.find((one) => one.id === id), archive: async () => undefined,
    create: async (input: { purpose?: string; title?: string }) => {
      if (!input.purpose) return { id: thread };
      const id = `s-matter-${rows.length}`;
      rows.push({ ...row(id, input.title ?? "", now), purpose: input.purpose, status: "working" });
      return { id };
    },
    send: async (id: string, input: { text: string; displayText?: string; clientOperationId?: string; attachments?: AttachmentRef[] }) => {
      say("user", input.displayText ?? input.text, now, {
        ...(id === thread ? {} : { sessionId: id }),
        ...(input.clientOperationId ? { clientOperationId: input.clientOperationId } : {}), ...(input.attachments ? { attachments: input.attachments } : {}),
      });
      return { turnId: "t" };
    },
  };
  const service = { coachProject: async () => coachRow(COACH_PROJECT, space.spaceId, "Coach"), forProject: async () => store, reviewForProject: async () => review, mattersForProject: async () => openMatters(file.replace(/coach\.db$/, "matters.json")), close() {} } as never;
  const host = { pluginId: "personal-coach", forSpace: () => ({ projects: {}, sessions }), events: { append: async () => ({}) }, services: { get: () => undefined } } as never;
  const ready = { coach: service, ensureCapabilities: async () => {}, migrate: async () => undefined } as never;
  const tick = (): number => clock;
  const handlers: RouteHandler[] = [
    personalCoachSessionRoute(host, ready), personalCoachWeekRoutes(service, (async () => ({ status: 200, body: { sessionId: thread } })) as never, tick),
    personalCoachAboutRoutes(service), personalCoachStandingRoutes({ coach: service, sessions: () => sessions as never, matters: createCoachMatters({ coach: service, sessions: () => sessions as never, log: { latestSeq: async () => 0, events: async () => [] }, now: tick }).mattersOf, now: tick }), personalCoachHoldRoutes(service),
    personalCoachTalkRoutes(service, { planInThread: async () => ({ sessionId: thread }) }, tick),
    personalCoachOutreachRoutes(service, tick), personalCoachReminderRoutes(ready), personalCoachProposalRoutes(service), personalCoachResultRoutes(service),
    personalCoachTaskReminderRoutes(service), personalCoachConversationRoutes(service, host), personalCoachRoutes(service, tick),
  ];
  const calls: Call[] = [];
  const ask = async (method: string, path: string, body: Record<string, unknown> = {}): Promise<unknown> => {
    const call = { method, path, body };
    calls.push(call);
    await options.wait?.(call);
    if (options.down?.(call)) throw new Error("offline");
    if (path.includes("/calendar-events")) return { day: TODAY, timeZone: "UTC", events: [{ id: "e1", calendarId: "c", title: "Dentist", start: "2026-12-21T15:00:00Z", end: "2026-12-21T16:00:00Z", allDay: false, status: "confirmed", busy: true }] };
    const url = new URL(path, "http://coach.test");
    let answer: { code: number; value: unknown } | undefined;
    const request = {
      req: {}, res: {}, url, path: url.pathname, method, space, body: async () => body, json: (code: number, value: unknown) => { answer = { code, value }; },
      requireCapability: () => {}, ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
    } as never;
    for (const handler of handlers) if (await handler(request)) break;
    if (!answer || answer.code >= 400) throw Object.assign(new Error(`${method} ${path} ${answer?.code}`), { status: answer?.code, body: answer?.value });
    const value = JSON.parse(JSON.stringify(answer.value ?? null));
    return options.calendar && url.pathname.endsWith("/home") ? { ...value, calendar: { enabled: true } } : value;
  };
  const transport = {
    get: (path: string) => ask("GET", path), delete: (path: string) => ask("DELETE", path),
    post: (path: string, body?: unknown) => ask("POST", path, body as never), put: (path: string, body?: unknown) => ask("PUT", path, body as never), patch: (path: string, body?: unknown) => ask("PATCH", path, body as never),
  } as never;
  const opened: string[] = [];
  const scope = createCoachScope({
    makeApi: (id) => createCoachJourneyApi(createCoachApi(id, transport), id, transport), makeTransport: () => transport,
    openSession: async (id) => { opened.push(id); }, friendlyError: (action) => action, isCoachProject: () => true,
  });
  const entry = scope.entry(COACH_PROJECT);
  const settings: string[] = [];
  const page = (resource?: string) => create(CoachPage, { entry, ui: pageUi, friendlyError: (action: string) => action, openSettings: () => settings.push("open"), ...(options.windowBack ? { useWindowBack: options.windowBack } : {}), ...(resource ? { resource, onResourceDone: () => {} } : {}) });
  void entry.client.refresh().catch(() => undefined);
  const view = await mount(page(options.resource));
  await settle(); await settle();
  const press = async (name: string | RegExp, within: ParentNode = view.root): Promise<void> => { await click(named(within, name)); await settle(); };
  const sheet = (): HTMLElement => document.body;
  return {
    get root() { return view.root; }, made, store, review, calls, opened, settings, entry, press, sheet,
    text: (): string => text(view.root), stream: (): string => text(view.root.querySelector(".standing-scroll")),
    did: (method: string, path: RegExp): Call[] => calls.filter((call) => call.method === method && path.test(call.path)),
    offer: () => view.root.querySelector<HTMLElement>(".coach-offer"),
    async menu(name: string) { await click(view.root.querySelector(".standing-actions")!.lastElementChild!); await settle(); await click(named(document.body, name, "[role=menuitem]")); await settle(); },
    /** An entry of the row's own menu, whose list always stands open here. */
    async row(title: string, id: string) { await click(view.root.querySelector(`[data-menu*="${title}"] [data-entry="${id}"]`)!); await settle(); },
    async send(words: string) {
      const field = view.root.querySelector("textarea")!;
      await write(field, words);
      await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
      await settle(); await settle();
    },
    /** Picked with the composer's own button; the project's inbox is answered here. */
    async attach(name: string, mime: string) {
      const real = globalThis.fetch;
      globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, kind: "file", size: 3, mime }), { headers: { "content-type": "application/json" } })) as typeof fetch;
      try {
        const field = view.root.querySelector<HTMLInputElement>('input[type="file"]')!;
        Object.defineProperty(field, "files", { configurable: true, value: [new File(["abc"], name, { type: mime })] });
        await act(async () => { field.dispatchEvent(new Event("change", { bubbles: true })); });
        await settle(); await settle();
      } finally { globalThis.fetch = real; }
    },
    /** Asked for from outside, as the navigator and a notification do. */
    async ask(resource: string) { await view.unmount(); const next = await mount(page(resource)); view.root = next.root; view.unmount = next.unmount; view.render = next.render; await settle(); await settle(); },
    /** The same, while the page stands open. */
    async hear(resource: string) { await view.render(page(resource)); await settle(); await settle(); },
    /** Time passes while the page stands open. */
    at(moment: number) { clock = moment; mock.timers.setTime(moment); },
    async close() { await view.unmount(); document.body.innerHTML = ""; review.close(); store.close(); mock.timers.reset(); },
  };
}
