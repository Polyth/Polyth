// A package's own work on the project status mark: sources sum per project,
// update live, leave with their package, and add to the chats' counts.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import type { ProjectStatusContribution } from "@polyth/web-sdk";

register("./tsxHooks.mjs", import.meta.url);
const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { registerProjectStatusSource, useProjectStatusContributions } = await import("../src/projectStatusSources.ts");
const { addProjectStatus, EMPTY_PROJECT_RAIL_STATUS } = await import("../src/sessionStatus.ts");

function source(initial: Record<string, ProjectStatusContribution>) {
  let value = new Map(Object.entries(initial));
  const listeners = new Set<() => void>();
  return {
    read: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set(next: Record<string, ProjectStatusContribution>) { value = new Map(Object.entries(next)); for (const l of listeners) l(); },
    listeners,
  };
}

let seen: ReadonlyMap<string, ProjectStatusContribution> = new Map();
function Probe() {
  seen = useProjectStatusContributions();
  return null;
}
const read = () => { renderToStaticMarkup(createElement(Probe)); return seen; };

test("sources sum per project, follow their changes and leave cleanly", () => {
  const a = source({ p1: { working: 1, results: 2 } });
  const b = source({ p1: { questions: 1, working: -3 }, p2: { failed: 1.7 } });
  const offA = registerProjectStatusSource(a);
  const offB = registerProjectStatusSource(b);
  assert.deepEqual(read().get("p1"), { working: 1, permissions: 0, questions: 1, failed: 0, results: 2 });
  assert.deepEqual(read().get("p2"), { working: 0, permissions: 0, questions: 0, failed: 1, results: 0 }, "no negative or fractional counts");
  a.set({ p1: { working: 2 } });
  assert.equal(read().get("p1")?.working, 2);
  offA();
  offA();
  assert.equal(a.listeners.size, 0, "unregistering unsubscribes");
  assert.equal(read().get("p1")?.working, 0);
  offB();
  assert.equal(read().size, 0);
});

test("a failing source does not blank the others", () => {
  const good = source({ p1: { results: 1 } });
  const offGood = registerProjectStatusSource(good);
  const offBad = registerProjectStatusSource({ read: () => { throw new Error("boom"); }, subscribe: () => () => {} });
  assert.equal(read().get("p1")?.results, 1);
  offBad();
  offGood();
});

test("a contribution adds to the chats' counts and the navigator merges it", () => {
  assert.deepEqual(
    addProjectStatus({ ...EMPTY_PROJECT_RAIL_STATUS, working: 1, results: 1 }, { working: 2, questions: 1, results: 1, failed: Number.NaN }),
    { ...EMPTY_PROJECT_RAIL_STATUS, working: 3, questions: 1, results: 2 },
  );
  const sidebar = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(sidebar, /for \(const \[projectId, part\] of contributedStatuses\) \{[\s\S]*?addProjectStatus\(/);
  const host = readFileSync(new URL("../src/packages/webHost.ts", import.meta.url), "utf8");
  assert.match(host, /contributeProjectStatus: registerProjectStatusSource,/);
  const activation = readFileSync(new URL("../src/packages/activation.ts", import.meta.url), "utf8");
  assert.match(activation, /contributeProjectStatus: \(source\) => \{[\s\S]*?track\(host\.sessions\.contributeProjectStatus!\(source\)\)/, "released with the package");
});
