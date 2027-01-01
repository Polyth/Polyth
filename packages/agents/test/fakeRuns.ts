// The package with its server half running against a fake host: every run is
// one turn that ends at once. What a test needs of it beyond that it passes in.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreateSessionInput, JsonObject, SessionEvent, SessionProjection } from "@polyth/contracts";
import { RUNTIME_SYSTEM_PRINCIPAL_ID, serverServiceKey } from "@polyth/plugins";
import type { ScheduleService } from "../src/index.ts";
import registerPackage from "../src/serverEntry.ts";

export async function runHarness(t: { after(fn: () => void | Promise<void>): void }, opts: {
  /** Added to the fake session service, or put in place of its own methods. */
  sessions?: Record<string, unknown>;
  services?: Record<string, unknown>;
  /** What the agent answers in a run; nothing by default. */
  answer?(text: string): string | undefined;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-agent-runs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const project = { id: "prj", path: dir, name: "P", createdAt: 1, spaceId: "spc" };
  const logs = new Map<string, SessionEvent[]>();
  const rows = new Map<string, SessionProjection>();
  const created: CreateSessionInput[] = [];
  const sent: Array<{ sessionId: string; text: string }> = [];
  const append = (sessionId: string, type: string, data: JsonObject): SessionEvent => {
    const log = logs.get(sessionId) ?? [];
    logs.set(sessionId, log);
    const event = { id: `${sessionId}-${log.length + 1}`, seq: log.length + 1, sessionId, type, data, time: Date.now() } as unknown as SessionEvent;
    log.push(event);
    return event;
  };
  const sessions = {
    async create(input: CreateSessionInput) {
      created.push(input);
      const id = `ses${created.length}`;
      logs.set(id, []);
      rows.set(id, {
        id, projectId: input.projectId, title: input.title ?? "", status: "idle", createdAt: Date.now(), updatedAt: Date.now(),
        // A conversation whose size is known goes on without its charter repeated.
        contextWindow: { source: "native", updatedAt: 1, fraction: 0.1, usedTokens: 20_000, limitTokens: 200_000 },
        ...(input.origin ? { origin: input.origin } : {}), ...(input.purpose ? { purpose: input.purpose } : {}),
      });
      return { id };
    },
    async snapshot(id: string) { return rows.get(id); },
    async send(sessionId: string, input: { text: string }) {
      sent.push({ sessionId, text: input.text });
      append(sessionId, "turn/started", {});
      const said = opts.answer?.(input.text);
      if (said) append(sessionId, "assistant/message", { text: said });
      append(sessionId, "turn/stopped", { reason: "completed" });
      return { turnId: "t" };
    },
    ...opts.sessions,
  };
  const services = new Map<string, unknown>(Object.entries(opts.services ?? {}).map(([id, value]) => [serverServiceKey(id).id, value]));
  const host = {
    pluginId: "agents",
    deployment: "local-trusted",
    storageDir: join(dir, "shared"),
    projects: { list: async () => [project], get: async (id: string) => id === project.id ? project : undefined },
    systemSpaceContext: (spaceId: string) => ({ spaceId, userId: RUNTIME_SYSTEM_PRINCIPAL_ID, storageDir: join(dir, spaceId) }),
    spaceStorage: (ctx: { spaceId: string }) => ({
      root: join(dir, ctx.spaceId),
      packageDir: (id: string) => join(dir, ctx.spaceId, "packages", id),
      path: (relative: string) => join(dir, ctx.spaceId, relative),
    }),
    forSpace: () => ({ projects: host.projects, sessions }),
    store: {
      projection: async (id: string) => rows.get(id),
      patchProjection: async (id: string, patch: (row: SessionProjection) => SessionProjection) => {
        const row = rows.get(id);
        if (row) rows.set(id, patch(row));
        return rows.get(id);
      },
      events: async (id: string, afterSeq = 0) => (logs.get(id) ?? []).filter((event) => event.seq > afterSeq),
    },
    events: { append: async (id: string, type: string, data: JsonObject) => append(id, type, data) },
    services: {
      provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); },
      get: (key: { id: string }) => services.get(key.id),
    },
  };
  const pkg = registerPackage(host as never, { compactQuietMs: 0 });
  await pkg.onEnable!();
  t.after(() => pkg.onDisable!());
  const agents = services.get(serverServiceKey<ScheduleService>("agents").id) as ScheduleService;
  const settled = async (id: string) => {
    for (let i = 0; i < 200 && agents.runsOf(id)[0]?.status === "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setImmediate(resolve));
  };
  const call = async (path: string, method: string, body: Record<string, unknown> = {}) => {
    let payload: Record<string, unknown> = {};
    let status = 0;
    await pkg.routes!({
      path, method, url: new URL(`http://x${path}`), body: async () => body,
      json: (code: number, value: Record<string, unknown>) => { status = code; payload = value; },
      space: { spaceId: "spc", userId: "u", role: "owner" },
    } as never);
    return { status, payload };
  };
  return { agents, created, sent, rows, logs, append, settled, call, pkg };
}
