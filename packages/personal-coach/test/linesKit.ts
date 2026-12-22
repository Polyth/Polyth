// The coach's set words over a real store and the package's real routes; only the chats are pretended.
import { join } from "node:path";
import type { RouteHandler, SessionProjection, SpaceContext } from "@polyth/contracts";
import { personalCoachStandingRoutes, bookRecords } from "../src/book.ts";
import { createCoachStore, type CoachLine } from "../src/index.ts";
import { personalCoachPlanStartRoute } from "../src/planStart.ts";
import { createCoachProposalReviewStore } from "../src/proposals.ts";
import { createCoachSessionFlow } from "../src/sessionFlow.ts";
import { personalCoachTalkRoutes } from "../src/talkRoutes.ts";
import { COACH_PROJECT, coachRow } from "./projectHarness.ts";
import { tempDir } from "./tempDir.ts";

export const NOW = Date.parse("2026-12-21T09:00:00Z"); // a Monday
export const DAY = 86_400_000;
export interface Sent { id: string; text: string; displayText?: string; clientOperationId?: string }

export function linesKit(input: { locale?: string; now?: number; complete?: boolean } = {}) {
  let clock = input.now ?? NOW;
  const file = join(tempDir("coach-lines-"), "coach.db");
  const store = createCoachStore(file, { now: () => clock });
  const review = createCoachProposalReviewStore(file, { now: () => clock });
  if (input.complete) store.updateProfile({ timeZone: "UTC", onboardingState: "complete" });
  const space: SpaceContext = { spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner", deployment: "local-trusted", storageDir: "/nowhere" };
  const rows: SessionProjection[] = [];
  const sent: Sent[] = [];
  const chat = { fails: false, wait: undefined as Promise<void> | undefined };
  const sessions = {
    list: async () => rows,
    create: async ({ projectId, title }: { projectId: string; title?: string }) => {
      const id = `t${rows.length + 1}`;
      rows.push({ id, projectId, spaceId: space.spaceId, createdAt: 1, updatedAt: 1, status: "idle", title: title ?? "" } as SessionProjection);
      return { id };
    },
    send: async (id: string, message: Omit<Sent, "id">) => {
      await chat.wait;
      if (chat.fails) throw new Error("offline");
      sent.push({ id, ...message });
      return { turnId: "x" };
    },
  } as never;
  const coachProject = async (_space: SpaceContext, projectId: unknown) => {
    if (projectId !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
    return coachRow(COACH_PROJECT, space.spaceId);
  };
  const service = {
    coachProject, forProject: async (s: SpaceContext, id: unknown) => { await coachProject(s, id); return store; }, reviewForProject: async () => review, close() {},
  } as never;
  const flow = createCoachSessionFlow({ store: async () => store, sessions: () => sessions, prepare: () => {}, context: async () => {}, now: () => clock });
  const handlers: RouteHandler[] = [
    personalCoachTalkRoutes(service, flow, () => clock),
    personalCoachPlanStartRoute({ coach: service, ensureCapabilities: () => {}, now: () => clock }),
    personalCoachStandingRoutes({ coach: service, sessions: () => ({ ...(sessions as object), said: async () => ({ messages: [], before: null }), saidDays: async () => [], searchSaid: async () => ({ hits: [], total: 0, before: null }) }) as never, now: () => clock }),
  ];
  const call = async (method: string, path: string, body: Record<string, unknown> = {}, projectId: string = COACH_PROJECT): Promise<{ code: number; value: any }> => {
    let answer: { code: number; value: unknown } | undefined;
    const url = new URL(`http://local${path}`);
    if (method === "GET") url.searchParams.set("projectId", projectId);
    const request = {
      req: {}, res: {}, path: url.pathname, method, url, space, requireCapability() {}, ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
      body: async () => ({ ...body, projectId }), json: (code: number, value: unknown) => { answer = { code, value }; },
    } as never;
    for (const handler of handlers) if (await handler(request)) break;
    if (!answer) throw new Error(`no route for ${path}`);
    return answer;
  };
  let ids = 0;
  const locale = input.locale ?? "uk";
  const talk = async (what: string, body: Record<string, unknown> = {}) => (await call("POST", `/api/personal-coach/talk/${what}`, { locale, ...body })).value as { id: string; day: string };
  const lines = (): CoachLine[] => store.listLinesBetween(0, clock + DAY);
  const openLine = (): CoachLine => {
    const line = store.openLine();
    if (!line) throw new Error(`nothing is asked; last: ${store.lastLine()?.text}`);
    return line;
  };
  return {
    store, review, sent, chat, rows, flow, space, sessions, file, call, talk, lines, open: openLine,
    now: () => clock, at: (next: number) => { clock = next; },
    begin: (body: Record<string, unknown> = {}) => talk("begin", { timeZone: "UTC", ...body }),
    /** A ready answer to what is asked now. */
    pick: (reply: string) => talk("answer", { line: openLine().id, reply, clientId: `c${++ids}` }),
    write: (text: string) => talk("answer", { line: openLine().id, text, clientId: `c${++ids}` }),
    said: (): string[] => lines().map(({ side, text }) => `${side}: ${text}`),
    last: (): CoachLine => store.lastLine()!,
    labels: (): string[] => ((store.openLine()?.data.replies ?? []) as Array<{ label: string }>).map(({ label }) => label),
    book: () => bookRecords(store, "UTC", 0, clock + 7 * DAY),
    async toPlan() {
      await this.begin();
      for (const reply of ["move", "walk", "nothing", "15", "morning"]) await this.pick(reply);
    },
    offerPlan() {
      const goal = store.createProposal({ type: "goal", payload: { title: "Walk 10 km", targetAt: NOW + 80 * DAY } });
      const daily = store.createProposal({ type: "routine", payload: { title: "Balance", cadence: { kind: "daily" }, preferredMinuteOfDay: 480, minutes: 5 } });
      const walk = store.createProposal({ type: "routine", payload: { title: "Flat walk", cadence: { kind: "weekly", days: [2, 4, 0] }, minutes: 15 } });
      return [goal.id, daily.id, walk.id];
    },
    start: async (proposalIds: string[]) => (await call("POST", "/api/personal-coach/plan/start", { proposalIds, inTalk: true, locale })).value,
    close() { review.close(); store.close(); },
  };
}
