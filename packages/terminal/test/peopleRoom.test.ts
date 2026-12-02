// The terminal package knows nothing of the people room: its `Project.path` is a
// file, so no shell or command has a working folder there.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProjectService, SessionService } from "@polyth/contracts";
import { createProjectService } from "../../server/src/projects.ts";
import { createTerminalService } from "../src/index.ts";
import { terminalRoutes } from "../src/serverEntry.ts";

test("no terminal command runs in the people room's folder", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "polyth-terminal-people-room-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, "spaces", "spc", "people");
  const registry = createProjectService(join(root, "data"));
  const room = await registry.provision({ id: "9d0c6c4e-4a43-4d2b-9a4b-1f1f7f0f5a11", spaceId: "spc", path: folder, name: "People", people: true });
  mkdirSync(join(folder, "_inbox", "chat"), { recursive: true });
  writeFileSync(join(folder, "_inbox", "chat", "secret.txt"), "only us");
  const before = readdirSync(folder, { recursive: true, encoding: "utf8" }).sort();
  assert.notEqual(dirname(room.path), folder);
  assert.deepEqual(readdirSync(dirname(room.path)), ["no-workspace"]);

  const terminals = createTerminalService({ forcePipe: true });
  t.after(() => terminals.closeAll());
  const routes = terminalRoutes({ projects: registry as ProjectService, sessions: {} as SessionService, terminals });
  const command = "touch intruder; cat _inbox/chat/secret.txt";
  const beside = join(dirname(room.path), "x");
  for (const input of [{ cmd: command }, { cmd: command, cwd: folder }, { cmd: command, cwd: room.path }, { cmd: command, cwd: beside }, {}]) {
    let status: number | undefined;
    const refused = await Promise.resolve(routes({
      req: { headers: {} }, res: {}, space: { spaceId: "spc", userId: "u1" }, method: "POST",
      path: "/api/terminals", url: new URL("http://x/api/terminals"),
      body: async () => ({ projectId: room.id, ...input }), json: (code: number) => { status = code; },
    } as never)).then(() => false, () => true);
    assert.ok(refused || (status !== undefined && status >= 400), `${JSON.stringify(input)} answered ${status}`);
  }
  // What a package that trusts `project.path` would ask the service to do.
  await assert.rejects(terminals.create({ projectId: room.id, cwd: room.path, cmd: command }));
  // Beside the file there is no folder: the service may take the request, but
  // no process comes of it.
  const ran = await terminals.run({ projectId: room.id, cwd: beside, cmd: command }, { timeoutMs: 10_000 })
    .catch(() => undefined);
  assert.ok(!ran || (ran.exitCode !== 0 && !ran.timedOut), JSON.stringify(ran));
  assert.doesNotMatch(ran?.output ?? "", /only us/);
  assert.deepEqual(readdirSync(folder, { recursive: true, encoding: "utf8" }).sort(), before);
  assert.deepEqual(readdirSync(dirname(room.path)), ["no-workspace"]);
});
