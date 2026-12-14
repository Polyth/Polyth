// Moved from apps/web/test/modelSelectionUnification.test.ts: the schedule
// Agent editor's model selection belongs with the package.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (relative: string) => readFile(new URL(relative, import.meta.url), "utf8");

test("the Agent editor renders the shared model picker", async () => {
  const source = await read("../widgets/AgentEditor.tsx");
  assert.ok(source.includes('from "@polyth/models/model-picker"'),
    "AgentEditor.tsx must import the canonical picker from its declared workspace export");
  assert.match(source, /<ModelPicker\b/, "AgentEditor.tsx must render <ModelPicker>");
  assert.doesNotMatch(source, /packages\/models\/widgets\/ModelPicker\.tsx/,
    "AgentEditor.tsx must not deep-import the picker implementation");
});

// The composer of an agent's page is where the person starts a run, so the
// route it will take is chosen there too — the same picker, not a second list.
test("the Agent composer renders the shared model picker on the agent itself", async () => {
  const composer = await read("../widgets/AgentComposer.tsx");
  const chip = await read("../widgets/AgentModelChip.tsx");
  assert.match(composer, /<AgentModelChip\b/, "AgentComposer.tsx must render the agent's model chip");
  assert.ok(chip.includes('from "@polyth/models/model-picker"'),
    "AgentModelChip.tsx must import the canonical picker from its declared workspace export");
  assert.match(chip, /<ModelPicker\b/, "AgentModelChip.tsx must render <ModelPicker>");
  assert.doesNotMatch(chip, /packages\/models\/widgets\/ModelPicker\.tsx/,
    "AgentModelChip.tsx must not deep-import the picker implementation");
  // A pick is the agent's route from then on, so it is saved on the agent.
  assert.match(chip, /api\.scheduleUpdate\(/, "a picked model must be saved on the agent");
});
