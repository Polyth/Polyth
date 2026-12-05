import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";

/** The style budget (docs/dev/styles.md, "Style budget"). Each number is the
 *  count in the host's own stylesheets today, and it only goes down: lower it
 *  in the change that removes an override, and give the reason in the change
 *  that needs one more. */
const IMPORTANT: Readonly<Record<string, number>> = {
  "styles.css": 34,
  "surfaceMotion.css": 32,
  // Rail corners and edges the dock motion (and the attachment pill's edge the
  // leave motion) also animates: an animation beats a normal declaration.
  "shellLooks.css": 10,
  "stackNavigation.css": 4,
  "components/mobile/MobileNavigator.css": 3,
  "components/SessionActivityDetails.css": 3,
  "notify/notify.css": 3,
  "railDrag.css": 3,
  "workspaceGallery.css": 3,
  "workspacePanelEditor.css": 3,
  "components/ProjectCompositionEditor.css": 2,
  // Light effects' one switch that turns off every backdrop blur, however
  // specific the rule that declares it (as reduced motion does in styles.css).
  "deviceTier.css": 2,
  "shellLayout.css": 2,
  "components/PendingStackSpine.css": 1,
  "components/StatusBar.css": 1,
  "components/workspace/SessionSplitView.css": 1,
  "motion.css": 1,
};

/** A rule that depends on the interface style belongs to the look layer
 *  (shellLooks.css). These are the selectors that name it anywhere else. */
const LOOK_SELECTORS_OUTSIDE_THE_LOOK_LAYER: Readonly<Record<string, number>> = {
  "styles.css": 8,
  "shellLayout.css": 2,
};

/** The look layer in lines: a ceiling, not a target. */
const LOOK_LAYER_LINES = 1695;

const SRC = new URL("../src/", import.meta.url);
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

async function hostStylesheets(): Promise<Map<string, string>> {
  const names = (await readdir(SRC, { recursive: true })).filter((name) => name.endsWith(".css"));
  const sheets = new Map<string, string>();
  for (const name of names.sort()) {
    sheets.set(name.replaceAll("\\", "/"), await readFile(new URL(name, SRC), "utf8"));
  }
  return sheets;
}

function compare(actual: Map<string, number>, budget: Readonly<Record<string, number>>, what: string): string[] {
  const problems: string[] = [];
  for (const [file, found] of actual) {
    const allowed = budget[file] ?? 0;
    if (found > allowed) problems.push(`${file}: ${found} ${what}, the budget is ${allowed}`);
    if (found < allowed) problems.push(`${file}: ${found} ${what}, lower its budget from ${allowed}`);
  }
  for (const file of Object.keys(budget)) {
    if (!actual.has(file)) problems.push(`${file}: no longer has any ${what}, remove it from the budget`);
  }
  return problems;
}

test("!important stays within the style budget and the budget stays current", async () => {
  const actual = new Map<string, number>();
  for (const [file, css] of await hostStylesheets()) {
    const found = count(stripComments(css), /!\s*important/g);
    if (found > 0) actual.set(file, found);
  }
  assert.deepEqual(compare(actual, IMPORTANT, "!important"), []);
});

test("rules that depend on the interface style stay in the look layer", async () => {
  const actual = new Map<string, number>();
  for (const [file, css] of await hostStylesheets()) {
    if (file === "shellLooks.css") continue;
    const found = count(stripComments(css), /\[data-shell-look/g);
    if (found > 0) actual.set(file, found);
  }
  assert.deepEqual(compare(actual, LOOK_SELECTORS_OUTSIDE_THE_LOOK_LAYER, "interface-style selectors"), []);
});

test("the look layer does not grow", async () => {
  const lines = (await readFile(new URL("shellLooks.css", SRC), "utf8")).split("\n").length - 1;
  assert.ok(lines <= LOOK_LAYER_LINES, `shellLooks.css has ${lines} lines, the ceiling is ${LOOK_LAYER_LINES}`);
});
