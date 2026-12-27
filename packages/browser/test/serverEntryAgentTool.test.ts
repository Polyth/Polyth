import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentCapabilityContribution,
  AgentCapabilityContributionRegistry,
} from "@polyth/contracts";
import type { BrowserService } from "../src/index.ts";
import registerBrowserPackage from "../src/serverEntry.ts";
import {
  SERVER_APPLICATION_SURFACE,
  serverServiceKey,
  type ServerPackage,
  type ServerPackageHost,
} from "@polyth/plugins";

const APPLICATION_URL = "http://127.0.0.1:4400";

test("hosted Browser contribution follows the live self-origin seam only", async () => {
  const previousFakeBrowser = process.env.POLYTH_FAKE_BROWSER;
  process.env.POLYTH_FAKE_BROWSER = "1";
  const contributions = new Map<string, AgentCapabilityContribution>();
  let pkg: ServerPackage | undefined;
  let selfOrigins: string[] = [APPLICATION_URL];
  const services = new Map<string, unknown>();
  const capabilities: AgentCapabilityContributionRegistry = {
    register(_owner, next) {
      contributions.set(next.descriptor.id, next);
      return { dispose: () => { contributions.delete(next.descriptor.id); } };
    },
    list: () => [...contributions.values()],
    resolve: () => [...contributions.values()].map((c) => c.descriptor),
    contribution: (id) => contributions.get(id),
    executor: (id) => contributions.get(id)?.execute,
  };
  const contribution = () => contributions.get("browser.polyth-browser");
  services.set(serverServiceKey("harness.capabilities").id, capabilities);
  services.set(SERVER_APPLICATION_SURFACE.id, {
    controlledBrowserSelfOrigins: () => selfOrigins,
  });
  const host = {
    deployment: "multi-tenant-sandboxed",
    pluginId: "browser",
    storageDir: mkdtempSync(join(tmpdir(), "polyth-browser-")),
    events: {
      append: async (sessionId: string, type: string, data: object) => ({
        id: `${sessionId}:${type}`,
        sessionId,
        seq: 1,
        time: Date.now(),
        type,
        data,
        v: 1,
      }),
    },
    services: {
      provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); },
      get: (key: { id: string }) => services.get(key.id),
      require: (key: { id: string }) => {
        if (!services.has(key.id)) throw new Error(`missing service ${key.id}`);
        return services.get(key.id);
      },
      ids: () => [...services.keys()],
    },
  } as unknown as ServerPackageHost;

  try {
    pkg = await registerBrowserPackage(host);
    await pkg.onEnable?.();
    const tool = contribution();
    assert.ok(tool, "browser tool must be registered");
    assert.equal(tool.descriptor.id, "browser.polyth-browser");
    assert.ok(tool.execute);
    assert.equal(typeof tool.autoApprove, "function");
    assert.equal(tool.descriptor.kind, "tool");
    if (tool.descriptor.kind !== "tool") throw new Error("Browser contribution must be a tool");
    assert.match(tool.descriptor.description, /Take control/);
    assert.match(tool.descriptor.description, /return control to the agent/);
    assert.match(tool.descriptor.description, /reply when it is ready/);
    assert.match(tool.descriptor.description, /Never request credentials/);
    // Deployment skill: available in every project, not a project-owned managed skill.
    const skill = contributions.get("browser.skill.polyth-browser");
    assert.ok(skill, "browser deployment skill must be registered");
    assert.equal(skill.descriptor.kind, "skill");
    assert.equal(skill.descriptor.scope, "deployment");
    assert.match(skill.descriptor.instructions, /polyth_browser/);
    assert.equal(contributions.get("browser.policy.polyth-browser")?.descriptor.kind, "instruction", "every chat is told about the browser");

    const opened = JSON.parse((await tool.execute({
      action: "browser.open",
      parameters: { url: `${APPLICATION_URL}/` },
    }, {
      spaceId: "space-a",
      projectId: "project-a",
      sessionId: "session-a",
      cwd: process.cwd(),
    })).output) as { browserSessionId: string; url: string };
    assert.equal(opened.url, `${APPLICATION_URL}/`);

    const browser = services.get(serverServiceKey<BrowserService>("browser").id) as BrowserService;
    await assert.rejects(
      () => browser.navigate(opened.browserSessionId, "http://127.0.0.1:9999/", "agent"),
      (error: Error & { code?: string }) => error.code === "blocked-private",
    );
    await assert.rejects(
      () => browser.navigate(opened.browserSessionId, "http://169.254.169.254/latest/meta-data", "agent"),
      (error: Error & { code?: string }) => error.code === "blocked-private",
    );
    // The declared canonical origin joins the self-origin allowlist even when
    // it resolves privately; other private destinations stay blocked.
    selfOrigins = [APPLICATION_URL, "https://192.168.1.20"];
    const canonical = await browser.navigate(opened.browserSessionId, "https://192.168.1.20/", "agent");
    assert.equal(canonical.url, "https://192.168.1.20/");
    // Scripts run on files of the chat's own project. On a hosted server no
    // address of the machine qualifies, Polyth's own least of all.
    await browser.navigate(opened.browserSessionId, `${APPLICATION_URL}/`, "agent");
    await assert.rejects(browser.evaluate(opened.browserSessionId, "1"), { code: "script-refused" });
    const cwd = mkdtempSync(join(tmpdir(), "polyth-browser-project-"));
    writeFileSync(join(cwd, "page.html"), "<title>Mine</title>");
    const own = JSON.parse((await tool.execute({ action: "browser.open", parameters: { file: "page.html" } }, {
      spaceId: "space-a", projectId: "project-a", sessionId: "session-b", cwd,
    })).output) as { browserSessionId: string; url: string };
    assert.match(own.url, /^http:\/\/project-[0-9a-f]{32}\.localhost:\d+\/page\.html$/);
    await browser.evaluate(own.browserSessionId, "1");
    selfOrigins = [];
    await assert.rejects(
      () => browser.navigate(opened.browserSessionId, `${APPLICATION_URL}/after-auth-policy-change`, "agent"),
      (error: Error & { code?: string }) => error.code === "blocked-private",
    );
  } finally {
    await pkg?.onDisable?.();
    if (previousFakeBrowser === undefined) delete process.env.POLYTH_FAKE_BROWSER;
    else process.env.POLYTH_FAKE_BROWSER = previousFakeBrowser;
  }
});

test("local-trusted Browser can inspect loopback and private dev origins", async () => {
  const previousFakeBrowser = process.env.POLYTH_FAKE_BROWSER;
  process.env.POLYTH_FAKE_BROWSER = "1";
  let pkg: ServerPackage | undefined;
  const contributions = new Map<string, AgentCapabilityContribution>();
  const services = new Map<string, unknown>();
  const capabilities: AgentCapabilityContributionRegistry = {
    register(_owner, next) {
      contributions.set(next.descriptor.id, next);
      return { dispose: () => { contributions.delete(next.descriptor.id); } };
    },
    list: () => [...contributions.values()],
    resolve: () => [...contributions.values()].map((c) => c.descriptor),
    contribution: (id) => contributions.get(id),
    executor: (id) => contributions.get(id)?.execute,
  };
  services.set(serverServiceKey("harness.capabilities").id, capabilities);
  let ownPort: number | null = Number(new URL(APPLICATION_URL).port);
  services.set(SERVER_APPLICATION_SURFACE.id, {
    controlledBrowserSelfOrigins: () => [APPLICATION_URL],
    listenerPort: () => ownPort,
  });
  const host = {
    deployment: "local-trusted",
    pluginId: "browser",
    storageDir: mkdtempSync(join(tmpdir(), "polyth-browser-")),
    events: {
      append: async (sessionId: string, type: string, data: object) => ({
        id: `${sessionId}:${type}`,
        sessionId,
        seq: 1,
        time: Date.now(),
        type,
        data,
        v: 1,
      }),
    },
    services: {
      provide: (key: { id: string }, value: unknown) => { services.set(key.id, value); },
      get: (key: { id: string }) => services.get(key.id),
      require: (key: { id: string }) => {
        if (!services.has(key.id)) throw new Error(`missing service ${key.id}`);
        return services.get(key.id);
      },
      ids: () => [...services.keys()],
    },
  } as unknown as ServerPackageHost;

  try {
    pkg = await registerBrowserPackage(host);
    await pkg.onEnable?.();
    const tool = contributions.get("browser.polyth-browser");
    assert.ok(tool?.execute);
    const opened = JSON.parse((await tool.execute({
      action: "browser.open",
      parameters: { url: `${APPLICATION_URL}/` },
    }, {
      spaceId: "space-a",
      projectId: "project-a",
      sessionId: "session-a",
      cwd: process.cwd(),
    })).output) as { browserSessionId: string };
    const browser = services.get(serverServiceKey<BrowserService>("browser").id) as BrowserService;
    const local = await browser.navigate(opened.browserSessionId, "http://127.0.0.1:39101/", "agent");
    assert.equal(local.url, "http://127.0.0.1:39101/");
    const privateTarget = await browser.navigate(opened.browserSessionId, "http://10.1.2.3/", "agent");
    assert.equal(privateTarget.url, "http://10.1.2.3/");

    // Scripts run on a development server of this machine: not on another
    // machine, and not on Polyth's own port under any name.
    const scriptAt = async (url: string) => {
      await browser.navigate(opened.browserSessionId, url, "agent");
      return browser.evaluate(opened.browserSessionId, "1");
    };
    await scriptAt("http://127.0.0.1:39101/");
    await scriptAt("http://localhost:39101/");
    for (const url of ["http://10.1.2.3/", `${APPLICATION_URL}/`, "http://localhost:4400/", "http://[::1]:4400/"]) {
      await assert.rejects(scriptAt(url), { code: "script-refused" }, url);
    }
    ownPort = null;
    await assert.rejects(scriptAt("http://127.0.0.1:39101/"), { code: "script-refused" }, "an unknown own port allows no local page");
  } finally {
    await pkg?.onDisable?.();
    if (previousFakeBrowser === undefined) delete process.env.POLYTH_FAKE_BROWSER;
    else process.env.POLYTH_FAKE_BROWSER = previousFakeBrowser;
  }
});
