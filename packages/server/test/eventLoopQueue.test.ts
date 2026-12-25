// A full chat list is one uninterrupted pass. Several asked for together must
// not become one long stall in which the server answers nobody else.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Project, ProjectService } from "@polyth/contracts";
import type { PermissionService } from "@polyth/permissions";
import { createStore } from "@polyth/session";
import { createEventLoopQueue } from "../src/eventLoopQueue.ts";
import { createSessionService } from "../src/sessions.ts";

/** A long pass during which someone else's request comes due. */
function longPass(seen: string[], name: string): void {
  seen.push(name);
  setTimeout(() => { seen.push(`request during ${name}`); }, 1);
  const until = performance.now() + 5;
  while (performance.now() < until);
}

test("others are served between two passes that were asked for together", async () => {
  const ownTurn = createEventLoopQueue();
  const seen: string[] = [];
  await Promise.all(["a", "b", "c"].map(async (name) => {
    await ownTurn();
    longPass(seen, name);
  }));
  assert.deepEqual(seen, ["a", "request during a", "b", "request during b", "c"]);
});

test("chat lists asked for together leave a gap between them, and read the newest rows", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-list-turns-"));
  const store = createStore(join(dir, "sessions.db"));
  t.after(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });
  const project: Project = { id: "p", name: "Project", path: dir, createdAt: 1 };
  const seen: string[] = [];
  const sessions = createSessionService({
    store: {
      ...store,
      projections: (...args: Parameters<typeof store.projections>) => {
        // The service's own startup reads name no project.
        if (args[0] === "p") longPass(seen, "list");
        return store.projections(...args);
      },
    },
    projects: { list: async () => [project], get: async () => project } as unknown as ProjectService,
    permissions: { evaluate: () => "ask", addRule: () => undefined, rules: () => [] } as unknown as PermissionService,
    broadcast: { event: () => undefined, projection: () => undefined },
    queue: store,
    runtimes: { forProject: async () => { throw new Error("no runtime in this test"); } },
  });
  const chat = (id: string) => ({ id, projectId: "p", title: id, status: "idle" as const, createdAt: 1, updatedAt: 1 });
  await store.upsertProjection(chat("before"));
  const lists = Promise.all([sessions.list("p"), sessions.list("p")]);
  await store.upsertProjection(chat("while waiting"));
  for (const rows of await lists) assert.deepEqual(rows.map((row) => row.id), ["before", "while waiting"]);
  assert.deepEqual(seen, ["list", "request during list", "list"]);
});
