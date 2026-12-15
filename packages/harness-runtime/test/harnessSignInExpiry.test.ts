import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { Window } from "happy-dom";
import type { HarnessSnapshot } from "@polyth/contracts";
import type { WebPackageHost } from "@polyth/web-sdk";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);
const { en: enMessages } = await import("../src/i18n/en.ts");
const enTranslate = (key: string, values: Record<string, string | number> = {}) =>
  ((enMessages as Record<string, string>)[key] ?? key).replace(/\{(\w+)\}/g, (_: string, name: string) => String(values[name] ?? `{${name}}`));

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  requestAnimationFrame: (callback: FrameRequestCallback) => { callback(0); return 1; },
  cancelAnimationFrame: () => {},
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HOUR = 3_600_000;
const requests: string[] = [];
let answer: HarnessSnapshot[] = [];

globalThis.fetch = (async (input) => {
  const url = new URL(String(input), "http://localhost:3000");
  requests.push(`${url.pathname}${url.search}`);
  if (url.pathname === "/api/harnesses/snapshots") return new Response(JSON.stringify(answer));
  return new Response("not found", { status: 404 });
}) as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: HarnessSignInExpiry } = await import("../widgets/HarnessSignInExpiry.tsx");
const { peekHarnessSnapshots, readHarnessSnapshots } = await import("@polyth/models/runtime-catalog");

const flush = async (rounds = 8) => {
  for (let index = 0; index < rounds; index++) await act(async () => { await Promise.resolve(); });
};

const host = {
  ui: { locale: { get: () => "en", translate: enTranslate } },
  navigation: { openSettingsPage: () => {} },
  errors: { friendly: (_action: string, cause: unknown) => String(cause) },
} as unknown as WebPackageHost;

const claude = (authExpiresAt: number | undefined): HarnessSnapshot => ({
  identity: { id: "claude", name: "Claude Code", integration: "claude protocol", version: "1.0" },
  policy: { enabled: true, priority: 1, autoSelect: true },
  availability: { harnessId: "claude", state: "ready", installed: true, healthy: true, authenticated: true, checkedAt: 1, ...(authExpiresAt === undefined ? {} : { authExpiresAt }) },
  context: { spaceId: "space-a", projectId: "expiry-project", cwd: "/project", revision: "r1", fetchedAt: 1 },
});

test("a guided sign-in refreshes the cached expiry, drops the warning and confirms the sign-in", async () => {
  const options = { projectId: "expiry-project", spaceId: "space-a" };
  answer = [claude(Date.now() + 20 * HOUR)];
  await readHarnessSnapshots(options);
  assert.ok(peekHarnessSnapshots(options));
  sessionStorage.setItem("polyth.harnesses.pending-sign-in", JSON.stringify({ harnessId: "claude", harnessName: "Claude Code", kind: "sign-in-again", startedAt: Date.now() }));
  // What the server answers once the person has signed in again.
  answer = [claude(Date.now() + 30 * 24 * HOUR)];
  requests.length = 0;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(HarnessSignInExpiry, { host, ...options, resolvedHarnessId: "claude" })); });
    await flush();
    assert.ok(requests.some((path) => path.startsWith("/api/harnesses/snapshots") && path.includes("force=1")), requests.join("\n"));
    const text = container.textContent ?? "";
    assert.doesNotMatch(text, /sign-in ends|signed out|ended/i);
    assert.match(text, /Claude Code is signed in/);
    assert.match(text, /Polyth confirmed it/);
    assert.ok(container.querySelector('[data-level]') === null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    sessionStorage.clear();
  }
});
