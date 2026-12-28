import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@polyth/contracts";
import { browserInstruction, createBrowserAgentTool, projectPageOwner } from "../src/agentTool.ts";
import { createChromiumDriver } from "../src/chromium.ts";
import { createBrowserService, createFakeDriver, type BrowserService } from "../src/index.ts";
import { pageScriptExpression } from "../src/pageScript.ts";
import { createProjectPages, type ProjectPages } from "../src/projectPages.ts";

const DEV = "http://127.0.0.1:5173";
const POLYTH = "http://127.0.0.1:4400";
const SITE = "https://example.com";

interface Rig {
  cwd: string;
  browser: BrowserService;
  pages: ProjectPages;
  events: Array<{ type: string; data: JsonObject }>;
  call(action: string, parameters?: JsonObject): Promise<Record<string, any>>;
}

/** A project folder, the service as the package wires it, and the tool. */
const withRig = async (run: (rig: Rig) => Promise<void>, engine: { native?: boolean } = {}): Promise<void> => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "polyth-agent-pages-")));
  await mkdir(join(cwd, "app"));
  await writeFile(join(cwd, "app", "index.html"), "<!doctype html><title>App</title>");
  const pages = createProjectPages();
  const events: Rig["events"] = [];
  const browser = createBrowserService({
    driver: { ...createFakeDriver({
      pages: {
        [`${DEV}/`]: { title: "Dev", errorsOnLoad: ["boom"] }, [`${POLYTH}/`]: { title: "Polyth" }, [`${SITE}/`]: { title: "Site" },
      },
      script: (script) => script === "nothing" ? undefined : JSON.stringify({ ran: script }),
    }), ...engine },
    allowPublicOrigins: true,
    privateNetwork: "allow",
    resolve: async () => ["93.184.216.34"],
    scriptablePage: (origin) => pages.origins().includes(origin) ? "project" : origin === DEV ? "local" : undefined,
    append: async (_id, type, data) => { events.push({ type, data }); },
  });
  const execute = createBrowserAgentTool(browser, undefined, pages).execute!;
  const context = { spaceId: "s", projectId: "p", sessionId: "chat", cwd };
  try {
    await run({
      cwd, browser, pages, events,
      call: async (action, parameters = {}) => JSON.parse((await execute({ action, parameters }, context)).output),
    });
  } finally {
    await browser.closeAll();
    await pages.close();
    await rm(cwd, { recursive: true, force: true });
  }
};

test("an agent opens an HTML file of its project by path, in the size it asks for", () => withRig(async ({ cwd, browser, pages, call }) => {
  const opened = await call("browser.open", { file: "app/index.html", width: 412, height: 915 });
  assert.match(opened.url, /^http:\/\/project-[0-9a-f]{32}\.localhost:\d+\/index\.html$/);
  assert.deepEqual(opened.viewport, { width: 412, height: 915 });
  assert.ok(pages.origins().includes(new URL(opened.url).origin));
  const again = await call("browser.open", { url: `file://${cwd}/app/index.html` });
  assert.deepEqual([again.url, again.browserSessionId], [opened.url, opened.browserSessionId], "a file: address is the same page in the same tab");
  assert.equal(projectPageOwner(browser.get(opened.browserSessionId)!), "p:chat");

  await assert.rejects(call("browser.open", { file: "app/index.html", url: SITE }), /not both/);
  await assert.rejects(call("browser.open", {}), /needs url, or file/);
  await assert.rejects(call("browser.open", { url: "file:///etc/hosts" }), /outside this project/);
  await assert.rejects(call("browser.open", { file: "../index.html" }), /No file/);
  await assert.rejects(call("browser.resize", { width: 412 }), /both width .* and height/);
  await assert.rejects(call("browser.resize", { viewport: "mobile", width: 412, height: 915 }), /not both/);
  assert.equal(browser.list().length, 1, "a refused page leaves no empty tab behind");
}));

test("scripts run on the agent's own pages and nowhere a person may be signed in", () => withRig(async ({ browser, events, call }) => {
  const { browserSessionId: tab } = await call("browser.open", { file: "app/index.html" });
  assert.deepEqual((await call("browser.evaluate", { script: "1" })).value, { ran: "1" });
  assert.match((await call("browser.evaluate", { script: "nothing" })).note, /returned nothing/);
  await call("browser.open", { url: `${DEV}/` });
  assert.deepEqual((await call("browser.evaluate", { script: "2" })).value, { ran: "2" });
  for (const url of [`${SITE}/`, `${POLYTH}/`]) {
    await call("browser.open", { url });
    await assert.rejects(call("browser.evaluate", { script: "3" }), /only on your own pages/, url);
  }
  assert.doesNotMatch(JSON.stringify(events), /"ran"|\b3\b.*script/, "neither the script nor its answer enters the session log");

  // Once a person has used the tab, a local service in it may hold their sign-in.
  await call("browser.open", { url: `${DEV}/` });
  browser.pauseAgent(tab, true);
  await assert.rejects(call("browser.evaluate", { script: "4" }), /paused/);
  browser.pauseAgent(tab, false);
  await assert.rejects(call("browser.evaluate", { script: "4" }), /A person used this tab/);
  const fresh = await call("browser.open", { url: `${DEV}/`, newTab: true });
  assert.deepEqual((await call("browser.evaluate", { script: "5", browserSessionId: fresh.browserSessionId })).value, { ran: "5" });
  await browser.action(fresh.browserSessionId, { kind: "insert-text", text: "x" }, "user");
  await assert.rejects(call("browser.evaluate", { script: "5", browserSessionId: fresh.browserSessionId }), /A person used this tab/);
  await call("browser.open", { file: "app/index.html" });
  assert.deepEqual((await call("browser.evaluate", { script: "6" })).value, { ran: "6" }, "a project file has no sign-in to protect");
  browser.protectSecret(tab, "hunter2");
  await assert.rejects(call("browser.evaluate", { script: "7" }), /Credential Vault/);
}));

test("on Desktop, where a person types into the live page unseen, only project files are scriptable", () => withRig(async ({ call }) => {
  const opened = await call("browser.open", { file: "app/index.html" });
  assert.match(opened.note, /works only in this tab/, "its address is no link to hand out");
  assert.deepEqual((await call("browser.evaluate", { script: "1" })).value, { ran: "1" });
  const { browserSessionId } = await call("browser.open", { url: `${DEV}/`, newTab: true });
  await assert.rejects(call("browser.evaluate", { script: "2", browserSessionId }), /On Polyth Desktop scripts run only on project files/);
}, { native: true }));

test("without a rule for scriptable pages no script runs", async () => {
  const browser = createBrowserService({ driver: createFakeDriver({ pages: {}, script: () => "1" }), allowedOrigins: () => [DEV] });
  try {
    const { id } = await browser.create({ projectId: "p", url: `${DEV}/` });
    await assert.rejects(browser.evaluate(id, "1"), /only on your own pages/);
  } finally { await browser.closeAll(); }
});

test("a run does its steps on one tab and says how far it came", () => withRig(async ({ browser, call }) => {
  await call("browser.open", { url: `${SITE}/` });
  const done = await call("browser.run", { steps: [
    { action: "browser.open", parameters: { file: "app/index.html", newTab: true, viewport: "mobile" } },
    { action: "evaluate", parameters: { script: "a" } },
    { action: "browser.type", parameters: { selector: "#note", value: "kept" } },
    { action: "browser.reload" },
    { action: "browser.capture", parameters: { fullPage: true, label: "phone" } },
  ] });
  assert.deepEqual(done.steps.map((step: JsonObject) => step.action), ["browser.open", "browser.evaluate", "browser.type", "browser.reload", "browser.capture"]);
  assert.deepEqual(done.steps[1], { action: "browser.evaluate", value: { ran: "a" } });
  assert.match(done.steps[4].path, /^\.polyth\/screenshots\/phone-/);
  assert.equal(done.viewport.width, 390);
  assert.equal(done.failed, undefined);
  assert.equal(browser.list().length, 2, "the steps after newTab stay on the new tab");

  const partial = await call("browser.run", { steps: [
    { action: "browser.evaluate", parameters: { script: "b" } }, { action: "browser.type", parameters: { value: "no selector" } }, { action: "browser.reload" },
  ] }).catch((error: Error) => error);
  // The default tab is the site, where scripts are off: nothing ran.
  assert.match((partial as Error).message, /only on your own pages/);
  const stopped = await call("browser.run", { steps: [
    { action: "browser.reload", parameters: { browserSessionId: done.browserSessionId } }, { action: "browser.type", parameters: { value: "no selector" } }, { action: "browser.reload" },
  ] });
  assert.deepEqual(stopped.steps.map((step: JsonObject) => step.action), ["browser.reload"]);
  assert.deepEqual(stopped.failed, { step: 2, action: "browser.type", error: "selector is required for browser.type", code: "invalid-input", notRun: 1 });
  const before = browser.get(done.browserSessionId)!.revision;
  await assert.rejects(call("browser.run", { steps: [{ action: "browser.reload" }, { action: "browser.relod" }] }), /Unsupported browser action/);
  await assert.rejects(call("browser.run", { steps: [{ action: "browser.run" }] }), /cannot contain/);
  await assert.rejects(call("browser.run", { steps: [] }), /1 to 30/);
  assert.equal(browser.get(done.browserSessionId)!.revision, before, "a mistake in the plan runs nothing");
}));

test("answers carry new page errors and missing files once, a snapshot all of the open page", () => withRig(async ({ call }) => {
  assert.deepEqual((await call("browser.open", { url: `${DEV}/` })).errors, ["boom"]);
  assert.equal((await call("browser.scroll", { direction: "down" })).errors, undefined);
  assert.deepEqual((await call("browser.snapshot")).errors, ["boom"]);
  await call("browser.open", { file: "app/index.html" });
  assert.equal((await call("browser.snapshot")).errors, undefined, "an earlier page's errors are not this page's");
}));

test("typed values stay out of history inside a run as they do in a single call", () => {
  const { descriptor } = createBrowserAgentTool(createBrowserService({ driver: null }));
  const schema = (descriptor.kind === "tool" ? descriptor.inputSchema : {}) as any;
  const parameters = schema.properties.parameters.properties;
  assert.equal(parameters.value.writeOnly, true);
  assert.equal(parameters.steps.items.properties.parameters.properties.value.writeOnly, true);
});

test("every agent is told about the browser before it looks for one", () => {
  const { descriptor } = browserInstruction;
  assert.equal(descriptor.kind, "instruction");
  const text = descriptor.kind === "instruction" ? descriptor.text : "";
  assert.match(text, /polyth_browser/);
  assert.match(text, /not in your tool list, call it through polyth_more_tools/, "a Space may keep the tool out of the list");
  assert.match(text, /\$POLYTH_CHROMIUM_PATH/);
  assert.ok(text.length < 520, "it is in every prompt");
});

test("a script is one expression or statements, and is checked against the page's address first", () => {
  const origin = "http://project-x.localhost:1";
  assert.match(pageScriptExpression("document.title;", origin), /return \(document\.title\n\);/);
  assert.match(pageScriptExpression("const a = 1; return a", origin), /\nconst a = 1; return a\n/);
  assert.match(pageScriptExpression("({ a: 1 })", origin), /return \(\(\{ a: 1 \}\)\n\);/);
  assert.match(pageScriptExpression("await fetch('/x').then((r) => r.ok) // note", origin), /return \(await/);
  assert.throws(() => pageScriptExpression("const = 1", origin), /does not parse/);
  assert.ok(pageScriptExpression("1", origin).startsWith(`if (location.origin !== "${origin}") throw`));
});

test("a long run of semicolons in a script does not stall the server", () => {
  const started = performance.now();
  assert.throws(() => pageScriptExpression(`${";".repeat(49_999)}(`, "http://project-x.localhost:1"), /does not parse/);
  assert.ok(performance.now() - started < 1_000);
  assert.match(pageScriptExpression("document.title;;;", "http://project-x.localhost:1"), /return \(document\.title\n\);/);
});

test("the app bridge goes inside the head, and a page of unclosed tags does not stall the server", () => withRig(async ({ cwd, call }) => {
  const served = async (html: string): Promise<string> => {
    await writeFile(join(cwd, "app", "bridge.html"), html);
    const { url } = await call("browser.open", { file: "app/bridge.html" });
    const { port, host, pathname } = new URL(url);
    return new Promise((resolve, reject) => {
      get({ host: "127.0.0.1", port, path: pathname, headers: { host } }, (response) => {
        let body = "";
        response.setEncoding("utf8").on("data", (chunk) => { body += chunk; }).on("end", () => resolve(body)).on("error", reject);
      }).on("error", reject);
    });
  };
  const use = "<script>polyth.storage.keys()</script>";
  assert.match(await served(`<!doctype html><html lang="en"><head data-a="b">${use}`), /<head data-a="b"><script>\(\(\)=>/);
  const started = performance.now();
  for (const tag of ["<head ", "<html ", "<!doctype "]) {
    assert.ok((await served(`${tag.repeat(200_000 / tag.length)}${use}`)).startsWith("<script>(()=>"));
  }
  assert.ok(performance.now() - started < 3_000);
}));

test("a browser that vanished while the server runs is looked for again, and named when there is none", async () => {
  let looked = 0;
  const driver = createChromiumDriver("/nonexistent/chromium", { locate: async () => { looked += 1; return null; } });
  const open = () => driver.open({ width: 800, height: 600, deviceScaleFactor: 1, colorScheme: "light", guardNavigation: async () => {} });
  await assert.rejects(open(), (error: Error & { code?: string }) =>
    error.code === "unavailable" && /gone from \/nonexistent\/chromium/.test(error.message) && /POLYTH_CHROMIUM_PATH/.test(error.message));
  await assert.rejects(open());
  assert.equal(looked, 2, "each open looks again: no restart is needed after an install");
});
