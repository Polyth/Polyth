// The chart of results over real days, and the field for one result by hand.
import test from "node:test";
import assert from "node:assert/strict";
import { byDay, chartLayout, nearest, unusual, type ChartInput, type ChartLabel } from "../widgets/measureModel.ts";
import { click, create, focus, mount, press, settle, submit, text, write } from "./pagesFake.ts";

const { MeasureChart } = await import("../widgets/MeasureChart.tsx");
const { MeasureLog } = await import("../widgets/MeasureLog.tsx");

const day = (n: number): string => new Date(Date.UTC(2026, 9, 1 + n)).toISOString().slice(0, 10);
const input = (over: Partial<ChartInput>): ChartInput => ({
  points: [{ day: day(0), value: 4 }, { day: day(10), value: 5 }], width: 296, height: 136, text: 14.7, small: 12,
  measure: (words, size) => words.length * size * 0.58, value: (value) => `${value} km`, goal: "goal 10 km", target: 10, date: (key) => `${Number(key.slice(8))} month`, month: () => "October", ...over,
});
const box = (label: ChartLabel, size: number) => {
  const wide = label.text.length * size * 0.58;
  const left = label.anchor === "start" ? label.x : label.anchor === "end" ? label.x - wide : label.x - wide / 2;
  return { left, right: left + wide, top: label.y - size, bottom: label.y };
};

test("days are real: a gap is as wide as it lasted, and time never goes back", () => {
  const { points } = chartLayout(input({ points: [{ day: day(0), value: 1 }, { day: day(1), value: 2 }, { day: day(11), value: 3 }] }))!;
  const [a, b, c] = points.map(({ x }) => x) as [number, number, number];
  assert.ok(Math.abs((c - b) / (b - a) - 10) < 0.01, `${b - a} and ${c - b}`);
});

test("no label lies over another or leaves the drawing, at any size of text and in every hard case", () => {
  const many = Array.from({ length: 60 }, (_, i) => ({ day: day(i), value: 12 + i / 4 + 4 * Math.sin(i) }));
  const cases: Record<string, Partial<ChartInput>> = {
    two: {}, one: { points: [{ day: day(0), value: 4 }] }, sixty: { points: many, target: 25 }, equal: { points: [0, 10, 20].map((n) => ({ day: day(n), value: 7 })), target: 7 },
    falling: { points: [{ day: day(0), value: 74.2 }, { day: day(30), value: 68.4 }], target: 65, until: day(120), ahead: { day: day(150), value: 65 } },
    beyond: { points: [{ day: day(0), value: 8 }, { day: day(20), value: 12.5 }] }, near: { points: [{ day: day(0), value: 9 }, { day: day(20), value: 9.9 }] }, neighbours: { points: [{ day: day(0), value: 4 }, { day: day(1), value: 4.5 }], until: day(200) },
  };
  for (const [name, over] of Object.entries(cases)) for (const scale of [1, 1.5]) for (const width of [272, 400, 630]) {
    const size = { text: 14.7 * scale, small: 12 * scale };
    const layout = chartLayout(input({ ...over, ...size, width, height: 136 * scale }))!;
    const labels = [[layout.first, size.text], [layout.last, size.text], [layout.goal, size.small], ...layout.dates.map((label) => [label, size.small])].filter(([label]) => label) as Array<[ChartLabel, number]>;
    const boxes = labels.map(([label, of]) => ({ text: label.text, ...box(label, of) }));
    for (const one of boxes) assert.ok(one.left >= -1 && one.right <= width + 1, `${name} ×${scale} at ${width}: "${one.text}" from ${one.left} to ${one.right}`);
    for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) {
      assert.ok(Math.min(a.right, b.right) - Math.max(a.left, b.left) <= 0 || Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= 1, `${name} ×${scale} at ${width}: "${a.text}" over "${b.text}"`);
    }
  }
});

test("nothing to draw is nothing; one result a day, the last one written; the nearest day is picked", () => {
  assert.equal(chartLayout(input({ points: [] })), null);
  assert.deepEqual(byDay([{ day: day(2), value: 3 }, { day: day(1), value: 1 }, { day: day(2), value: 4 }]), [{ day: day(1), value: 1 }, { day: day(2), value: 4 }]);
  assert.equal(nearest([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 50, y: 0 }], 32), 2);
});

test("the chart is an image with its summary, one stop for the keyboard, and a picked day leads to its day", async () => {
  const opened: string[] = [];
  const view = await mount(create(MeasureChart, { points: [{ day: "2026-10-20", value: 4 }, { day: "2026-11-17", value: 5 }, { day: "2026-12-05", value: 6.5 }], unit: "km", target: 10, summary: "From 4 to 6.5 km", onDay: (key: string) => opened.push(key) }));
  try {
    assert.equal(view.root.querySelector("svg")!.getAttribute("role"), "img");
    assert.equal(view.root.querySelector("svg")!.getAttribute("aria-label"), "From 4 to 6.5 km");
    const days = [...view.root.querySelectorAll<HTMLElement>(".coach-chart-days button")];
    assert.deepEqual(days.map((button) => button.tabIndex), [-1, -1, 0]);
    assert.match(days[1]!.getAttribute("aria-label")!.replace(/\u00a0/g, " "), /17.*5 km\. Go to that day/);
    await focus(days[2]!); await settle();
    await press("ArrowLeft"); await settle();
    assert.equal(document.activeElement, days[1]);
    assert.match(text(view.root.querySelector(".coach-chart-day")), /17.*5 km/);
    await press("Home"); await settle();
    assert.equal(document.activeElement, days[0]);
    await click(view.root.querySelector(".coach-chart-day button")!);
    assert.deepEqual(opened, ["2026-10-20"]);
  } finally { await view.unmount(); }
});

const goal = { id: "g1", title: "Walk", measure: { label: "Longest walk", unit: "km", baseline: 4, target: 10, current: 6.5 } };

test("a result by hand: comma or dot, one question about an unusual jump, words kept when it was not saved", async () => {
  const saved: number[] = [];
  let refuse = false;
  const view = await mount(create(MeasureLog, { goal, onSave: async (value: number) => { if (refuse) throw new Error("offline"); saved.push(value); }, onCancel: () => saved.push(-1) }));
  const save = (): Promise<void> => submit(view.root);
  try {
    const field = view.root.querySelector("input")!;
    assert.equal(document.activeElement, field);
    await write(field, "7,2"); await save();
    await write(field, "7.4"); await save();
    assert.deepEqual(saved, [7.2, 7.4]);
    await write(field, "72"); await save();
    assert.equal(saved.length, 2, "asked first");
    assert.ok(view.root.querySelector("[role=status]"));
    await save();
    assert.equal(saved[2], 72, "never refused");
    refuse = true;
    await write(field, "8"); await save();
    assert.equal(field.value, "8");
    assert.ok(view.root.querySelector(".standing-mishap"));
    await write(field, "about eight"); await save();
    assert.equal(field.getAttribute("aria-invalid"), "true");
    await press("Escape", field);
    assert.equal(saved.at(-1), -1);
  } finally { await view.unmount(); }
});

test("unusual means half the known range beyond it, in either direction; one known value says nothing", () => {
  assert.equal(unusual(13, [4, 10]), false);
  assert.equal(unusual(13.1, [4, 10]), true);
  assert.equal(unusual(0.9, [4, 10]), true);
  assert.equal(unusual(500, [4, undefined]), false);
});

test("the way to the goal has its own direction: up for a number that grows, down for one that falls", () => {
  const heights = (from: number, to: number, target: number): number[] => {
    const { points, ahead } = chartLayout(input({ points: [{ day: day(0), value: from }, { day: day(20), value: to }], target, until: day(60), ahead: { day: day(60), value: target } }))!;
    return [points[0]!.y, points[1]!.y, Number(ahead!.match(/[\d.]+$/)![0])];
  };
  const [a, b, c] = heights(8, 12, 20) as [number, number, number];
  assert.ok(a > b && b > c, "higher on the page is less y");
  const [d, e, f] = heights(90, 86, 80) as [number, number, number];
  assert.ok(d < e && e < f);
});
