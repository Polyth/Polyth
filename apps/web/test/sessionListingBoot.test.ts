// The first package boot of a page: chats are on screen before the package that
// claims their listing has run. They must wait for it rather than show in the
// ordinary lists and vanish (sessionListing.ts, profileNavigation.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { PackageDescriptorDto } from "@polyth/contracts";
import type { WebPackageHost } from "@polyth/web-sdk";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document as unknown as Document,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "location", { value: dom.location, configurable: true });

const runner: PackageDescriptorDto = {
  id: "runner", name: "Runner", description: "Runs chats of its own.", core: false, enabled: true, hasSettings: false,
};
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  value: async (input: string | URL | Request) => ({
    ok: true,
    status: 200,
    json: async () => String(input).endsWith("/packages-manifest.json")
      ? { packages: [{ id: "runner", module: "/packages/runner/entry.js", styles: [] }] }
      : { packages: [runner] },
    text: async () => "",
  }),
});

const { bootPackages, configureWebPackageLoader, reconcilePackage } = await import("../src/packages/registry.ts");
const { useLaneSessions } = await import("../src/workbench/profileNavigation.ts");
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");

let loadRunner!: () => void;
const runnerModule = new Promise<unknown>((resolve) => {
  loadRunner = () => resolve({
    default: (host: WebPackageHost) => () => host.sessions.claimListing!("runner-job"),
  });
});
configureWebPackageLoader({ document: dom.document as unknown as Document, importModule: () => runnerModule });

const sessions = [
  { id: "chat" },
  { id: "job", purpose: "runner-job" },
  { id: "job-helper", parentId: "job" },
  { id: "node", parentId: "chat", purpose: "workflow" },
  { id: "talk", purpose: "conversation" },
  { id: "note", purpose: "nobody-claims-this" },
];

test("a claimed chat never shows while its package is still loading", async () => {
  let listed: string[] = [];
  function Probe() {
    listed = useLaneSessions(sessions).map((session) => session.id);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => { root.render(createElement(Probe)); });

  let booted!: Promise<void>;
  await act(async () => { booted = bootPackages(); });
  assert.deepEqual(listed, ["chat", "node", "talk"], "a purpose nobody has placed yet waits for the packages");

  await act(async () => { loadRunner(); await booted; });
  assert.deepEqual(listed, ["chat", "node", "talk", "note"], "claimed chats stay out; an unclaimed one arrives");

  // A later sync (Settings installing a package) holds nothing back again.
  await act(async () => { const next = bootPackages(); assert.ok(listed.includes("note")); await next; });

  // Its package off: the claim goes, as before.
  await act(async () => { reconcilePackage({ ...runner, enabled: false }); });
  assert.deepEqual(listed, ["chat", "job", "job-helper", "node", "talk", "note"]);
  await act(async () => root.unmount());
});
