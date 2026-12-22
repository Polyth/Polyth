import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SessionProjection, SpaceContext } from "@polyth/contracts";
import { createCoachStore } from "../src/index.ts";
import { personalCoachSessionRoute } from "../src/sessionRoute.ts";
import type { PersonalCoachService } from "../src/service.ts";
import { COACH_PROJECT, coachRow } from "./projectHarness.ts";

const ctx: SpaceContext = { spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner", deployment: "local-trusted", storageDir: "/tmp/space-a" };

test("the browser submission id reaches sessions.send and the same id twice makes one message", async () => {
  const store = createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-send-")), "coach.db"));
  const rows: SessionProjection[] = [];
  const sent: Array<{ id: string; text: string; displayText?: string; clientOperationId?: string }> = [];
  const seen = new Set<string>();
  const sessions = {
    list: async () => rows,
    create: async (input: { projectId: string; title?: string }) => {
      const id = `t${rows.length + 1}`;
      rows.push({ id, projectId: input.projectId, spaceId: ctx.spaceId, createdAt: 1, updatedAt: 1, status: "idle", title: input.title ?? "" } as SessionProjection);
      return { id };
    },
    send: async (id: string, input: { text: string; displayText?: string; clientOperationId?: string }) => {
      if (input.clientOperationId) {
        if (seen.has(input.clientOperationId)) return { turnId: "same" };
        seen.add(input.clientOperationId);
      }
      sent.push({ id, ...input });
      return { turnId: "t" };
    },
  } as never;
  const host = {
    pluginId: "personal-coach",
    forSpace: () => ({ projects: {} as never, sessions }),
    events: { append: async () => ({}) as never },
  } as never;
  const coach = {
    coachProject: async () => coachRow(COACH_PROJECT, ctx.spaceId),
    forProject: async () => store,
    close: () => {},
  } as unknown as PersonalCoachService;
  const call = async (route: RouteHandler, body: Record<string, unknown>) => {
    let value: unknown;
    const url = new URL("http://local/api/personal-coach/session");
    await route({
      req: {} as never, res: {} as never, path: url.pathname, method: "POST", url,
      ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
      space: ctx, requireCapability: () => {}, body: async () => ({ ...body, projectId: COACH_PROJECT }),
      json: (_code: number, payload: unknown) => { value = payload; },
    } as never);
    return value;
  };
  const first = personalCoachSessionRoute(host, { coach, ensureCapabilities: async () => {} });
  await call(first, { thread: true, text: "Привіт", clientId: "sub-1" });
  await call(first, { thread: true, text: "Привіт", clientId: "sub-1" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.clientOperationId, "sub-1");
  // Even a fresh route handler (a restart) with the same submission id does not duplicate the message at the session layer.
  const second = personalCoachSessionRoute(host, { coach, ensureCapabilities: async () => {} });
  await call(second, { thread: true, text: "Привіт", clientId: "sub-1" });
  assert.equal(sent.length, 1);
  // The day route carries it too.
  await call(second, { day: true, text: "Денне", clientId: "sub-2" });
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.clientOperationId, "sub-2");
  store.close();
});
