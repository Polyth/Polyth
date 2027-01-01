import test from "node:test";
import assert from "node:assert/strict";
import { settingsChangePlace, type JsonObject, type RequestAs } from "@polyth/contracts";
import type { SettingsArea } from "@polyth/plugins";
import { createSettingsAreas } from "../src/settingsTree/areas.ts";
import type { SettingsPerson } from "../src/settingsTree/source.ts";
import { createSettingsTree } from "../src/settingsTree/tree.ts";
import { setAt, valueAt } from "../src/settingsTree/values.ts";

const host: SettingsArea = {
  title: "Machines", about: "What agents may read on a machine.", words: "journal host",
  documents: [{
    each: { title: "machine", get: "/machines?of={project}", at: "items" },
    get: "/policy?of={item}", into: "policy", who: "admin",
    fields: {
      logs: { type: "switch", title: "Agents may read logs", at: "access/logs", default: false, risks: ["reads"] },
      metrics: { type: "switch", title: "Agents may read metrics", at: "access/metrics", default: true },
      logSources: { type: "list", title: "Log sources", max: 3, example: "journal", pattern: /^(?:journal|kernel)$/ },
      limit: { type: "number", title: "Memory limit", min: 1, max: 100 },
      checks: { type: "list", title: "Checks", default: [], example: { id: "site", target: "https://example.com" } },
    },
  }, {
    get: "/look", put: "PATCH /look",
    fields: { mode: { type: "choice", title: "Light or dark", default: "system", options: { system: "follows the device", dark: "dark" } } },
  }, ...["system", "dark"].map((mode) => ({
    get: "/look", put: "PATCH /look", when: { mode },
    fields: { contrast: { type: "number", title: "Contrast", at: `${mode}Contrast`, default: 1 } } as const,
  }))],
  rows: {
    servers: {
      title: "Servers", get: "/servers", at: "items", except: "fixed", add: "POST /servers", put: "PATCH /servers/{id}", remove: "DELETE /servers/{id}", required: ["address"],
      fields: {
        address: { type: "text", title: "Address", max: 20 }, color: { type: "choice", title: "Colour", options: ["red", "blue"] },
        on: { type: "switch", title: "On", default: true, notice: "warning" },
      },
    },
  },
};

/** The declarations routes of other shapes need. */
const desk: SettingsArea = {
  title: "Desk", about: "How the desk is laid out.",
  documents: [{
    get: "/desk?of={project}", at: "plans/id={project}", put: "PUT /desk", into: "plan", with: { level: "one", of: "{project}" }, revision: ["at", "seen"],
    fields: {
      theme: { type: "choice", title: "Theme", sets: { calm: { "colors/back": "grey", size: 1 }, loud: { "colors/back": "red", size: 3 } } },
      model: { type: "model", title: "Model", default: null },
      wake: { type: "time", title: "Wake at", at: "wakeMinute", default: null },
    },
  }],
  rows: {
    notes: {
      title: "Notes", get: "/notes", at: "all", name: "text", put: "POST /notes/change", remove: "POST /notes/drop?at={revision}", with: { id: "{id}", pad: "{pad}" },
      fields: { text: { type: "text", title: "Text" } },
    },
  },
};

/** Routes over plain memory, as the packages have them. */
function routes() {
  const state = {
    policy: { revision: 4, logSources: [] as string[], limit: 80, checks: [] } as JsonObject,
    look: {} as JsonObject,
    servers: [{ id: "s0", name: "This one", fixed: true }, { id: "s1", name: "Web", address: "a", color: "red", on: false, warning: { en: "It costs." } }] as JsonObject[],
    plan: { id: "p1", colors: { back: "grey" }, size: 1, wakeMinute: 510 } as JsonObject,
    calls: [] as Array<[string, string, JsonObject | undefined]>,
    /** What saving answers instead, when it refuses. */
    refusal: undefined as { status: number; body: JsonObject } | undefined,
  };
  const request: RequestAs = async (method, path, body) => {
    state.calls.push([method, path, body]);
    if (method !== "GET" && state.refusal) return state.refusal;
    const ok = (answer: unknown) => ({ status: 200, body: structuredClone(answer) });
    const route = `${method} ${path}`;
    if (route === "GET /machines?of=p1") return ok({ items: [{ id: "p1", name: "Home" }, { id: "srv-2", name: "Web server" }] });
    if (path === "/policy?of=p1" || path === "/policy?of=srv-2") {
      if (method === "GET") return ok(state.policy);
      if (body?.expectedRevision !== state.policy.revision) return { status: 409, body: { error: "conflict", message: "changed elsewhere" } };
      state.policy = { ...body!.policy as JsonObject, revision: Number(state.policy.revision) + 1 };
      return ok(state.policy);
    }
    if (path === "/look") return ok(method === "GET" ? state.look : Object.assign(state.look, body));
    if (route === "GET /desk?of=p1") return ok({ at: 7, plans: [{ id: "other" }, state.plan] });
    if (route === "PUT /desk") return ok(state.plan = body!.plan as JsonObject);
    if (route === "GET /notes") return ok({ revision: 3, all: [{ id: "n/1", text: "milk", pad: "kitchen" }] });
    if (path.startsWith("/notes/")) return ok({});
    if (route === "GET /servers") return ok({ items: state.servers });
    if (route === "POST /servers") { state.servers.push({ id: "s2", ...body }); return ok({}); }
    if (route === "PATCH /servers/s1") return ok(Object.assign(state.servers[1]!, body));
    if (route === "DELETE /servers/s1") { state.servers.splice(1, 1); return ok({}); }
    return { status: 404, body: { error: "not-found", message: "no such route" } };
  };
  return { state, person: { request, projectId: "p1" } satisfies SettingsPerson };
}

function tree() {
  const areas = createSettingsAreas();
  areas.add("machines", host);
  areas.add("desk", desk);
  areas.add("skills", { title: "Skills", about: "Skills agents can use.", tool: "skills_manage" });
  return createSettingsTree(areas);
}

test("reading goes from the areas to one setting, with the values as they are", async () => {
  const { person } = routes();
  assert.match(await tree().read("", person), /machines — What agents may read[^]*skills — .* Changed with skills_manage/);
  const page = await tree().read("machines", person);
  assert.match(page, /machines\/logs = off \(on\|off\) — Agents may read logs\./);
  assert.match(page, /machines\/limit = 80 \(1–100\)/);
  assert.match(page, /for the machine Home\. Others: machines\/srv-2 \(Web server\)/);
  assert.match(page, /machines\/servers — Servers\. A list of 1/);
  assert.match(await tree().read("machines/srv-2/limit", person), /^machines\/srv-2\/limit = 80/);
  const servers = await tree().read("machines/servers", person);
  assert.match(servers, /machines\/servers\/s1: Web; address = a; color = red/);
  assert.doesNotMatch(servers, /This one/, "what cannot be changed is not listed");
  const room = { request: ((method, path, body) => person.request(method, path.replace("of=room", "of=p1"), body)) as RequestAs, projectId: "room", roomOf: "p1" };
  assert.match(await tree().read("machines", room), /for the machine Home/, "a private room stands in its project");
  const one = await tree().read("machines/srv-2", person);
  assert.match(one, /for the machine Web server/);
  assert.doesNotMatch(one, /machines\/mode/, "only what each machine has of its own");
  assert.match(await tree().read("machines/limit/srv-2", person), /^machines\/srv-2\/limit = 80/, "either order is understood");
});

test("search finds a setting by its words and says where it is", async () => {
  const { person } = routes();
  assert.match(await tree().find("read the logs", person), /machines\/logs = off/);
  assert.match(await tree().find("desk", person), /desk\/theme = calm[^]*desk\/notes/, "a page named by the words is shown whole");
  assert.match(await tree().find("zzz", person), /Nothing matches[^]*machines — /);
  const visitor = { request: ((method, path, body) => person.request(method, path.replace("of=room", "of=p1"), body)) as RequestAs, projectId: "room" };
  assert.match(await tree().find("read logs", visitor), /machines\/logs, .*: Say which machine: machines\/p1 \(Home\)/);
  assert.match(await tree().find("read logs of the web server", visitor), /for the machine Web server[^]*machines\/srv-2\/logs = off/);
});

test("of one setting kept in several places, the place that counts now is read and saved", async () => {
  const { state, person } = routes();
  await tree().apply({ action: "set", path: "machines/contrast", value: 5 }, person);
  await tree().apply({ action: "set", path: "machines/mode", value: "dark" }, person);
  assert.match(await tree().read("machines", person), /machines\/contrast = 1 [^]*$/);
  assert.match(await tree().apply({ action: "set", path: "machines/contrast", value: 7 }, person), /machines\/contrast = 7/);
  assert.deepEqual(state.look, { systemContrast: 5, mode: "dark", darkContrast: 7 });
});

test("a change is planned first and then saved whole, with the revision it was read at", async () => {
  const { state, person } = routes();
  const edit = { action: "set", path: "machines", value: '{"logs":"on","logSources":"journal"}', why: " Щоб бачити журнал " } as const;
  const card = await tree().plan(edit, person);
  assert.deepEqual(card, {
    area: "machines", page: "Machines", item: "Home",
    why: "Щоб бачити журнал",
    rows: [
      { title: "Agents may read logs", before: false, after: true, risks: ["reads"] },
      { title: "Log sources", before: [], after: ["journal"] },
    ],
  });
  assert.ok(state.calls.every(([method]) => method === "GET"), "asking changes nothing");
  assert.equal(await tree().apply(edit, person, card), "Done. machines/logs = on; machines/logSources = [\"journal\"]");
  // The group the document lacked is saved whole, and nothing else moved.
  assert.deepEqual(state.policy, { revision: 5, access: { logs: true, metrics: true }, logSources: ["journal"], limit: 80, checks: [] });
  assert.deepEqual((await tree().plan(edit, person)).rows, [], "a second time there is nothing to change");
});

test("what was allowed is not done once it would do something else", async () => {
  const { state, person } = routes();
  const edit = { action: "set", path: "machines/limit", value: "90" } as const;
  const card = await tree().plan(edit, person);
  state.policy.limit = 50;
  await assert.rejects(tree().apply(edit, person, card), { code: "conflict" });
  assert.equal(state.policy.limit, 50);
  const paint = { action: "set", path: "machines/servers/s1/color", value: "blue" } as const;
  const shown = await tree().plan(paint, person);
  state.servers[1]!.name = "Billing";
  await assert.rejects(tree().apply(paint, person, shown), { code: "conflict" }, "not the entry the card named");
});

test("changes allowed together are all made, whatever page they are on", async () => {
  const { state, person } = routes();
  const settings = tree();
  await Promise.all([["limit", "90"], ["logs", "on"], ["logSources", "journal"]].map(([name, value]) =>
    settings.apply({ action: "set", path: `machines/${name}`, value: value! }, person)));
  assert.deepEqual([state.policy.limit, state.policy.logSources, state.policy.revision], [90, ["journal"], 7]);
  await assert.rejects(settings.apply({ action: "set", path: "machines/limit", value: "x" }, person));
  assert.match(await settings.apply({ action: "set", path: "machines/limit", value: "70" }, person), /^Done/, "one that failed holds nobody up");
});

test("a place reaches only what the document itself has", () => {
  setAt({}, "__proto__/reached", true);
  assert.equal(valueAt({ here: {} }, "here/reached"), undefined);
  assert.equal("reached" in {}, false);
  assert.equal(valueAt({}, "constructor"), undefined);
});

test("lists take and lose single entries", async () => {
  const { state, person } = routes();
  await tree().apply({ action: "add", path: "machines/logSources", value: "journal, kernel" }, person);
  await tree().apply({ action: "remove", path: "machines/logSources", value: "journal" }, person);
  assert.deepEqual(state.policy.logSources, ["kernel"]);
  await tree().apply({ action: "add", path: "machines/checks", value: '{"id":"site","target":"https://old.test"}' }, person);
  await tree().apply({ action: "add", path: "machines/checks", value: '{"id":"site","target":"https://a.test"}' }, person);
  assert.deepEqual(state.policy.checks, [{ id: "site", target: "https://a.test" }], "the same id takes its place");
  await tree().apply({ action: "remove", path: "machines/checks", value: "site" }, person);
  assert.deepEqual(state.policy.checks, []);
  await assert.rejects(tree().plan({ action: "remove", path: "machines/logSources", value: "journal" }, person), /has no journal/);
  await assert.rejects(tree().plan({ action: "add", path: "machines/limit", value: "3" }, person), /one value, not a list/);
});

test("entries with their own routes are added, changed and removed", async () => {
  const { state, person } = routes();
  await assert.rejects(tree().plan({ action: "add", path: "machines/servers", value: '{"color":"red"}' }, person), /also needs address/);
  const add = { action: "add", path: "machines/servers", value: { address: "b", color: "Blue" } } as const;
  assert.deepEqual((await tree().plan(add, person)).rows, [{ title: "Address", after: "b" }, { title: "Colour", after: "blue", names: { blue: "Blue" } }]);
  await tree().apply(add, person);
  const paint = { action: "set", path: "machines/servers/web/color", value: "blue" } as const;
  assert.equal(settingsChangePlace(await tree().plan(paint, person)), "Machines, Servers, Web");
  await tree().apply(paint, person);
  assert.deepEqual(state.calls.at(-2), ["PATCH", "/servers/s1", { color: "blue" }]);
  assert.deepEqual((await tree().plan({ action: "remove", path: "machines/servers/s1" }, person)).rows, [{ title: "Servers", before: "Web" }]);
  const turn = async (value: string) => (await tree().plan({ action: "set", path: "machines/servers/s1/on", value }, person)).rows;
  assert.deepEqual(await turn("on"), [{ title: "On", before: false, after: true, notice: { en: "It costs." } }], "its own warning is on the card");
  state.servers[1]!.on = true;
  assert.deepEqual(await turn("off"), [{ title: "On", before: true, after: false }]);
  await tree().apply({ action: "remove", path: "machines/servers/s1" }, person);
  assert.deepEqual(state.servers.map((server) => server.id), ["s0", "s2"]);
});

test("values are taken as weak models write them, and a wrong one is told what fits", async () => {
  const { state, person } = routes();
  for (const value of ["on", "TRUE", "yes", true, 1]) {
    assert.equal((await tree().plan({ action: "set", path: "Machines/LOGS", value }, person)).rows[0]!.after, true, String(value));
  }
  await tree().apply({ action: "set", path: "machines.mode", value: "follows the device" }, person);
  await tree().apply({ action: "set", path: "machines/mode", value: "Dark" }, person);
  assert.deepEqual(state.look, { mode: "dark" });
  const fails = (path: string, value: unknown, message: RegExp) =>
    assert.rejects(tree().plan({ action: "set", path, value }, person), message);
  await fails("machines/logs", "maybe", /machines\/logs: It takes on\|off/);
  await fails("machines/limit", "101", /1–100/);
  await fails("machines/logSources", "syslog", /syslog is not an entry of this list, e\.g\. journal/);
  await fails("machines/log", "on", /There is no setting or machine "machines\/log"\. Did you mean machines\/logs, machines\/logSources\?/);
  await fails("machine", "on", /Did you mean machines\?/);
  await fails("machines/srv-9/logs", "on", /There is no setting or machine "machines\/srv-9"/);
  await fails("machines/logs", undefined, /say the value\. It takes on\|off/);
  await fails("skills", "x", /changed with skills_manage/);
});

test("a page reads and saves in the shape its own routes have", async () => {
  const { state, person } = routes();
  const set = (path: string, value: string) => tree().apply({ action: "set", path: `desk/${path}`, value }, person);
  assert.match(await tree().read("desk", person), /desk\/theme = calm \(calm\|loud\)[^]*desk\/model = not set \(provider\/model, or harness::provider\/model, or none\)[^]*desk\/wake = 08:30 \(a time, e\.g\. 08:30, or none\)/);
  await set("theme", "loud");
  assert.deepEqual(state.calls.findLast(([method]) => method === "PUT")![2], {
    level: "one", of: "p1", seen: 7, plan: { id: "p1", colors: { back: "red" }, size: 3, wakeMinute: 510 },
  });
  await set("model", "claude::anthropic/opus");
  await set("wake", "9:05");
  assert.deepEqual([state.plan.model, state.plan.wakeMinute], [{ providerID: "anthropic", modelID: "opus", harnessId: "claude" }, 545]);
  assert.deepEqual((await tree().plan({ action: "set", path: "desk/wake", value: "none" }, person)).rows, [{ title: "Wake at", before: "09:05", after: null }]);
  state.plan.size = 2;
  assert.match(await tree().read("desk/theme", person), /^desk\/theme = custom/, "a mix of its own is none of the choices");
  await assert.rejects(set("wake", "25:00"), /It takes a time/);
  await assert.rejects(set("model", "opus"), /It takes provider\/model/);

  await tree().apply({ action: "set", path: "desk/notes/milk/text", value: "bread" }, person);
  await tree().apply({ action: "remove", path: "desk/notes/milk" }, person);
  assert.deepEqual(state.calls.filter(([method]) => method === "POST"), [
    ["POST", "/notes/change", { id: "n/1", pad: "kitchen", text: "bread", expectedRevision: 3 }],
    ["POST", "/notes/drop?at=3", { id: "n/1", pad: "kitchen" }],
  ]);
});

test("whoever may not change a page is told before anybody is asked", async () => {
  const { person } = routes();
  const member = { ...person, may: () => false };
  await assert.rejects(tree().plan({ action: "set", path: "machines/logs", value: "on" }, member), { code: "forbidden" });
  assert.match(await tree().read("machines", member), /Only an admin of this Space can change this/);
});

test("a refused save is said in the route's own words, whichever shape it refuses in", async () => {
  const { state, person } = routes();
  const refused = (status: number, body: JsonObject, expected: object) => {
    state.refusal = { status, body };
    return assert.rejects(tree().apply({ action: "set", path: "machines/limit", value: "90" }, person), expected);
  };
  await refused(403, { error: "forbidden", message: "not allowed" }, { status: 403, code: "forbidden", message: /\(not allowed\)/ });
  await refused(409, { error: { code: "busy", message: "a run is on" } }, { status: 409, code: "busy", message: "a run is on" });
  await refused(400, { error: "bad-limit" }, { code: "bad-limit", message: "bad-limit" });
  await refused(200, { ok: false, error: "nothing was done" }, { message: "nothing was done" });
  await refused(500, {}, { code: "failed", message: "the request failed (500)" });
});
