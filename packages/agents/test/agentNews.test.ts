// The cards the Agents package announces, and which agent their guides open.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import { agentsNews } from "../src/agentNews.ts";

register("./tsxHooks.mjs", import.meta.url);
const { TOUR_ART_NAMES, TOUR_ICONS } = await import("../../../apps/web/src/components/tourIcons.ts");
const { guideAgent } = await import("../widgets/agentGuidePlaces.ts");

const PLACES = new Set(["agents/talk", "agents/plan", "agents/memory", "agents/settings", "agents/model"]);

test("every card has a drawing, a glyph, a place and both languages", () => {
  assert.ok(agentsNews.length <= 12, "Start reads twelve items of a package at most");
  assert.equal(new Set(agentsNews.map(({ id }) => id)).size, agentsNews.length);
  for (const item of agentsNews) {
    assert.ok(item.icon && TOUR_ICONS[item.icon], `${item.id}: glyph ${item.icon}`);
    assert.ok(item.media?.kind === "pattern" && TOUR_ART_NAMES.has(item.media.pattern), `${item.id}: drawing`);
    const words = [item.title, item.body, item.where!, ...(item.spotlight ?? []).flatMap((step) => [step.title, step.body])];
    for (const text of words) assert.ok(typeof text === "object" && text.en && text.uk, `${item.id}: en and uk`);
    assert.ok(item.spotlight?.length, `${item.id}: a guide`);
    assert.ok(item.spotlight[0]!.place, `${item.id}: its guide opens the page it is about`);
    for (const { place } of item.spotlight) if (place) assert.ok(PLACES.has(place), `${item.id}: ${place}`);
  }
});

test("a guide points at hooks the agent's page has", () => {
  const widgets = new URL("../widgets/", import.meta.url);
  const composers = new URL("../../../apps/web/src/components/", import.meta.url);
  const source = [
    ...readdirSync(widgets).filter((name) => name.endsWith(".tsx")).map((name) => new URL(name, widgets)),
    ...["ThreadComposer.tsx", "ComposerAddMenu.tsx"].map((name) => new URL(name, composers)),
  ].map((file) => readFileSync(file, "utf8")).join("\n");
  const hooks = new Set(agentsNews.flatMap(({ spotlight }) => spotlight ?? []).flatMap(({ anchors }) => anchors ?? [])
    .map((anchor) => /data-guide="([^"]+)"/.exec(anchor)?.[1]).filter((hook) => hook && /^(agent:|field)/.test(hook)));
  assert.ok(hooks.size > 5);
  for (const hook of hooks) assert.ok(source.includes(`"${hook}"`), `no control carries ${hook}`);
});

test("a guide opens the agent on screen, else a running one of the open project", () => {
  const agent = (id: string, projectId: string, enabled = true) => ({ id, projectId, enabled }) as ScheduleTaskDto;
  const list = [agent("off", "a", false), agent("b1", "b"), agent("a1", "a")];
  assert.equal(guideAgent(list, "off", "b")?.id, "off");
  assert.equal(guideAgent(list, null, "a")?.id, "a1");
  assert.equal(guideAgent(list, null, "c")?.id, "b1");
  assert.equal(guideAgent([list[0]!], null, "c")?.id, "off");
  assert.equal(guideAgent([], null, "a"), null);
});
