// Every settings page agents can reach, tried on a real server: each setting
// takes other values through its own routes and reads them back.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { JsonValue, RequestAs } from "@polyth/contracts";
import type { SettingsField } from "@polyth/plugins";
import { createSettingsAreas } from "../src/settingsTree/areas.ts";
import { filled, listed, type SettingsPerson } from "../src/settingsTree/source.ts";
import { createSettingsTree } from "../src/settingsTree/tree.ts";
import { packageIds, pageOf, root, settingsPages, valuesOf } from "./settingsPagesKit.ts";

/** Packages with a settings page that holds nothing an agent could set. */
const NOTHING_TO_SET: Readonly<Record<string, string>> = {
  "device-debug": "it only starts and stops sharing diagnostics",
};

/** What needs more than this server has, by path or `path=value`. */
const NOT_TRIED: Readonly<Record<string, string>> = {
  "monitoring/servers": "needs a saved SSH connection",
  "updates/automatic": "needs an installed server, not a checkout",
  "web-search/provider=tavily": "needs a stored key",
  "personal-coach": "needs a Coach project that has been set up",
  "ssh/servers/authMode=identity-file": "is saved together with identityFile",
  "ssh/servers/identityFile": "is saved together with authMode",
  "git/mode=custom": "is saved together with commitModel",
  "git/commitModel": "is saved together with mode",
  "image-generation/model": "needs a model that makes images",
  "orchestration/overPaceCeiling=100": "may not pass quotaCeiling",
  "orchestration/quotaCeiling=50": "may not be under overPaceCeiling",
  "backend-claude": "needs Claude Code itself",
  "backend-commandcode": "needs Command Code itself",
  "limit-windows": "needs an account with limits",
  "dictation/fallbackProvider=elevenlabs": "is the engine it would stand in for",
  "judgment-judges/judges/trigger": "each reads and does things of its own, saved together",
  "judgment-judges/judges/routes": "only a judge of limits has them",
  "commands/commands": "an agent beta keeps them as they are",
  "commands/snippets": "an agent beta keeps them as they are",
};

test("a package with a settings page declares it for agents", () => {
  const missing = packageIds.filter((id) => {
    const { polyth } = JSON.parse(readFileSync(join(root, "packages", id, "package.json"), "utf8")) as { polyth?: { descriptor?: { hasSettings?: boolean } } };
    return polyth?.descriptor?.hasSettings && !existsSync(pageOf(id)) && !NOTHING_TO_SET[id];
  });
  assert.deepEqual(missing, [], "add src/settingsPage.ts (packages/plugins/src/settingsTree.ts), or a reason to NOTHING_TO_SET");
});

test("a declaration says what it takes and holds no secret", () => {
  for (const [id, area] of settingsPages) {
    const all = [...(area.documents ?? []), ...Object.values(area.rows ?? {})].flatMap(({ fields }) => Object.entries(fields));
    for (const [name, field] of all) {
      const path = `${id}/${name}`;
      assert.ok(field.type !== "choice" || field.options || field.sets, `${path}: a choice names its options`);
      assert.ok(!["list", "json"].includes(field.type) || field.options || field.example !== undefined, `${path}: a ${field.type} needs an example`);
      assert.doesNotMatch(`${name} ${field.at ?? ""}`, /token(?!s)|secret|password|api.?key/i, `${path}: a secret is not a setting`);
    }
  }
});

let server: ChildProcess | undefined;
let folder = "";
let person: SettingsPerson;

before(async () => {
  folder = mkdtempSync(join(tmpdir(), "polyth-settings-pages-"));
  // Nothing of a server this test may itself run under, nor of whoever runs it:
  // every agent CLI found would be started and asked about itself.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("POLYTH_"))),
    HOME: folder, PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
  };
  server = spawn(process.execPath, ["--experimental-strip-types", "scripts/agent-beta.ts", "--no-build", "--project", folder], {
    cwd: root, env, stdio: ["ignore", "pipe", "ignore"],
  });
  let url = "";
  for await (const line of createInterface({ input: server.stdout! })) {
    assert.doesNotMatch(line, /^POLYTH_AGENT_BETA_FAILED/);
    const ready = /^POLYTH_AGENT_BETA_READY (.*)$/.exec(line);
    if (ready) { url = (JSON.parse(ready[1]!) as { url: string }).url; break; }
  }
  server.stdout!.resume();
  const cookie = (await fetch(`${url}/api/auth/status`)).headers.getSetCookie().map((one) => one.split(";")[0]).join("; ");
  const request: RequestAs = async (method, path, body) => {
    const answer = await fetch(url + path, {
      method,
      headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await answer.text();
    return { status: answer.status, body: text ? JSON.parse(text) : undefined };
  };
  const projects = (await request("GET", "/api/projects")).body as Array<{ id: string }>;
  const projectId = projects[0]!.id;
  person = { request, projectId };
  // What is there once somebody has used this Polyth.
  const capabilityLayout = { version: 1, placements: { git: { tier: "more", rank: 1 } }, seen: { git: true } };
  const { packages: installed } = (await request("GET", "/api/packages")).body as { packages: Array<{ id: string; enabled: boolean }> };
  const ready = await Promise.all([
    ...installed.filter(({ id, enabled }) => !enabled && settingsPages.some(([page]) => page === id))
      .map(({ id }) => request("PATCH", `/api/packages/${id}`, { enabled: true })),
    request("PUT", `/api/projects/${projectId}/settings`, { settings: { capabilityLayout } }),
    request("PUT", "/api/settings/client", { settings: { preferences: { "core.shared-project-interface": { capabilityLayout } } } }),
  ]);
  assert.deepEqual(ready.filter(({ status }) => status >= 400), []);
}, { timeout: 90_000 });

after(async () => {
  if (server && server.exitCode === null) {
    const ended = new Promise((resolve) => server!.once("exit", resolve));
    server.kill("SIGTERM");
    await ended;
  }
  if (folder) rmSync(folder, { recursive: true, force: true });
});

test("every setting is saved by its own routes and read back", { timeout: 300_000 }, async (t) => {
  const areas = createSettingsAreas();
  for (const [id, area] of settingsPages) areas.add(id, area);
  const tree = createSettingsTree(areas);
  /** Sets it, checks that it stays so and says what it was. */
  const set = async (path: string, value: JsonValue): Promise<JsonValue | undefined> => {
    const edit = { action: "set", path, value } as const;
    const was = (await tree.plan(edit, person)).rows[0]?.before;
    await tree.apply(edit, person);
    for (const { before, after } of (await tree.plan(edit, person)).rows) {
      // The server may add to an entry what only it knows.
      assert.partialDeepStrictEqual(before, after, `${path} stays ${JSON.stringify(value)}`);
      assert.equal(Array.isArray(before) && before.length, Array.isArray(after) && after.length, path);
    }
    return was;
  };
  /** Gives it every value, and back what it was: other settings may depend on it. */
  const tryValues = async (path: string, name: string, field: SettingsField): Promise<void> => {
    if (NOT_TRIED[name]) return;
    let first: JsonValue | undefined;
    for (const value of valuesOf(field)) {
      if (NOT_TRIED[`${name}=${String(value)}`]) continue;
      const was = await set(path, value);
      first ??= was;
    }
    if (first !== undefined && first !== null && first !== "custom") await set(path, first);
  };

  // Pages kept in one document take turns; the others run side by side.
  const turns = new Map<string, Promise<void>>();
  for (const [id, { documents = [], rows = {} }] of settingsPages) {
    const key = documents[0]?.get ?? id;
    turns.set(key, (turns.get(key) ?? Promise.resolve()).then(() => t.test(id, { skip: NOT_TRIED[id] }, async () => {
      assert.doesNotMatch(await tree.read(id, person), /the request failed|not-found|\(empty\): /);
      for (const { each, when = {}, fields } of documents) {
        for (const [name, value] of Object.entries(when)) await set(`${id}/${name}`, value);
        const item = each && (await listed(filled({ ...each, fields: {} }, { project: person.projectId }), person.request)).entries[0]!.id;
        for (const [name, field] of Object.entries(fields)) await tryValues([id, item, name].filter(Boolean).join("/"), `${id}/${name}`, field);
      }
      for (const [name, list] of Object.entries(rows)) {
        const path = `${id}/${name}`;
        if (NOT_TRIED[path]) continue;
        const entries = async (): Promise<string[]> => (await tree.read(path, person)).split("\n").flatMap((line) =>
          line.startsWith(`${path}/`) ? [line.slice(path.length + 1, line.indexOf(":"))] : []);
        const tryEntry = async (entry: string): Promise<void> => {
          if (list.put) for (const [one, field] of Object.entries(list.fields)) await tryValues(`${path}/${entry}/${one}`, `${path}/${one}`, field);
        };
        const before = await entries();
        if (!list.add) {
          // Not a package whose own page is being tried right now.
          const one = before.find((entry) => !settingsPages.some(([page]) => page === entry));
          if (one) await tryEntry(one);
          continue;
        }
        const entry = Object.fromEntries((list.required ?? Object.keys(list.fields)).map((one) => [one, valuesOf(list.fields[one]!)[0]!]));
        await tree.apply({ action: "add", path, value: entry }, person);
        const added = (await entries()).find((one) => !before.includes(one));
        assert.ok(added, `${path} has the new entry`);
        await tryEntry(added);
        if (list.remove) {
          await tree.apply({ action: "remove", path: `${path}/${added}` }, person);
          assert.ok(!(await entries()).includes(added), `${path} lost the entry`);
        }
      }
    })));
  }
  await Promise.all(turns.values());
});
