import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import {
  isProjectContributionRelevant,
  parseProjectAffinity,
  type ProjectAffinity,
  type ProjectComposition,
} from "@polyth/contracts/project-composition";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

type Registration = { id: string; projectAffinity?: ProjectAffinity };

async function registrations(): Promise<Map<string, Registration>> {
  const { default: entry } = await import("../widgets/index.tsx");
  const seen = new Map<string, Registration>();
  const record = (kind: string) => (value: Registration) => {
    seen.set(`${kind}:${value.id}`, value);
    return () => {};
  };
  const host = {
    ui: { locale: { translate: (key: string) => key } },
    store: { getSnapshot: () => ({ activeSessionId: null }) },
    preferences: { register: () => () => {} },
    sessions: { subscribeEvents: () => () => {} },
    navigation: { openWorkspacePane: () => {} },
    settings: { registerPage: record("settings") },
    slots: { register: record("slot") },
    surfaces: { register: record("surface") },
    capabilities: { register: record("capability") },
    widgets: { registerPlugin: record("plugin") },
  };
  const dispose = (entry as unknown as (h: typeof host) => () => () => void)(host)();
  dispose();
  return seen;
}

const descriptor = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  .polyth.descriptor as { id?: string; enabled: boolean; projectAffinity: unknown };
const pkg = { id: "browser", enabled: true, projectAffinity: parseProjectAffinity(descriptor.projectAffinity) };
const project = (directions: ProjectComposition["directions"], packageOverrides: ProjectComposition["packageOverrides"] = {}) =>
  ({ version: 1, directions, packageOverrides }) satisfies ProjectComposition;

// The package is direction-universal so agents get polyth_browser everywhere
// (packages/plugins/test/projectCompositionMetadata.test.ts). Its chrome must
// not follow it into every project.
test("browser chrome keeps the engineering/research scope while agents get the browser everywhere", async () => {
  const seen = await registrations();
  for (const key of ["slot:browser.message-links", "surface:browser", "capability:browser", "plugin:browser"]) {
    const affinity = seen.get(key)?.projectAffinity;
    assert.ok(affinity, `${key} is registered with its own scope`);
    assert.equal(isProjectContributionRelevant(project(["wellbeing"]), pkg, affinity), false, `${key} hidden in wellbeing`);
    assert.equal(isProjectContributionRelevant(project(["home", "operations"]), pkg, affinity), false, `${key} hidden in home`);
    assert.equal(isProjectContributionRelevant(project(["research"]), pkg, affinity), true, `${key} shown in research`);
    assert.equal(isProjectContributionRelevant(project(["engineering"]), pkg, affinity), true, `${key} shown in engineering`);
    assert.equal(isProjectContributionRelevant(project([]), pkg, affinity), true, `${key} shown in general`);
    assert.equal(isProjectContributionRelevant(project(["wellbeing"], { browser: "include" }), pkg, affinity), true,
      `${key} shown where the project includes the browser`);
    assert.equal(isProjectContributionRelevant(project(["engineering"], { browser: "exclude" }), pkg, affinity), false,
      `${key} hidden where the project excludes the browser`);
  }
});

test("the Vault-fill approval card reaches every project an agent can use the browser in", async () => {
  const card = (await registrations()).get("slot:browser.credential-fill-approval");
  assert.ok(card, "approval card registered");
  assert.equal(card.projectAffinity, undefined);
  for (const directions of [["wellbeing"], ["home"], ["finance"], ["operations"], ["research"], []] as const) {
    assert.equal(isProjectContributionRelevant(project([...directions]), pkg, card.projectAffinity), true,
      `approval card shown in ${directions.join(",") || "general"}`);
  }
});
