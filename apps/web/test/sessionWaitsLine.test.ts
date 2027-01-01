// The waits line above the composer and the navigator's waiting mark: a
// polyth_wait timer reads as the time left and the clock it continues at,
// never its raw "14400 seconds" label, and every awaiting surface draws the
// same waiting clock.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { SessionWait } from "@polyth/contracts";

const dom = new Window();
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
// No motion: the notice row opens in the same frame.
document.documentElement.dataset.reduceAnimations = "true";

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { renderToStaticMarkup } = await import("react-dom/server");
const {
  default: SessionWaitsLine, sessionWaitText, waitClockText, waitRemainingText,
} = await import("../src/components/SessionWaitsLine.tsx");
const { MobileStatusIcon } = await import("../src/components/mobile/MobileStatusIcon.tsx");

// ICU separates "AM"/"PM" with a narrow no-break space; compare plain spaces.
const plain = (text: string) => text.replace(/\s/g, " ");
const at = (days: number, hours: number, minutes: number) => {
  const date = new Date(2026, 10, 27 + days, hours, minutes, 0, 0);
  return date.getTime();
};
const NOW = at(0, 9, 20);
const timer = (deadline: number): SessionWait => ({ id: "w1", kind: "seconds", label: "14400 seconds", since: NOW, deadline });

test("time left reads in whole minutes, rounded up, and seconds only in the last minute", () => {
  assert.equal(waitRemainingText(14_400_000), "4h");
  assert.equal(waitRemainingText(14_399_000), "4h");
  assert.equal(waitRemainingText(3 * 3_600_000 + 51 * 60_000 + 10_000), "3h 52m");
  assert.equal(waitRemainingText(12 * 60_000), "12m");
  assert.equal(waitRemainingText(59_500), "1m");
  assert.equal(waitRemainingText(45_000), "45s");
});

test("the clock has no leading zero and names a day that is not today", () => {
  assert.equal(plain(waitClockText(at(0, 13, 20), NOW)), "1:20 PM");
  assert.equal(plain(waitClockText(at(1, 9, 5), NOW)), "tomorrow 9:05 AM");
  assert.match(plain(waitClockText(at(3, 9, 5), NOW)), /^[A-Z][a-z]{2} 9:05 AM$/);
  assert.match(plain(waitClockText(at(10, 9, 5), NOW)), /^Dec 7, 9:05 AM$/);
});

test("a timer names the time left, then that it continues now; other waits keep their label", () => {
  const lead = sessionWaitText(timer(NOW + 14_400_000), [], NOW);
  assert.equal(lead.text, "Continues in 4h");
  assert.equal(lead.object, "4h");
  assert.equal(sessionWaitText(timer(NOW + 14_400_000), [], NOW + 8 * 60_000 + 30_000).text, "Continues in 3h 52m");
  assert.equal(sessionWaitText(timer(NOW), [], NOW + 1000).text, "Continues now");
  const process: SessionWait = { id: "w2", kind: "pid", label: "process 42 (node)", since: NOW, deadline: NOW + 7_200_000 };
  assert.equal(sessionWaitText(process, [], NOW).text, "Continues after process 42 (node)");
});

test("the mounted line shows a timer as time left and its clock, with the waiting clock mark", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  const deadline = Date.now() + 14_400_000;
  await act(async () => {
    root.render(createElement(SessionWaitsLine, { waits: [timer(deadline)], idle: true }));
  });
  const text = plain(host.querySelector(".session-waits-row")?.textContent ?? "");
  assert.equal(text.includes("seconds"), false, text);
  assert.equal(host.querySelector(".session-waits-object")?.textContent, "4h");
  const meta = [...host.querySelectorAll(".session-waits-meta")].map((node) => plain(node.textContent ?? ""));
  assert.deepEqual(meta, [plain(waitClockText(deadline))]);
  assert.equal(host.querySelector("svg.session-waits-mark")?.getAttribute("class")?.includes("lucide-clock-fading"), true);
  await act(async () => { root.unmount(); });
  host.remove();
});

test("a bounded wait that is not a timer still gives up until its clock", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  const deadline = Date.now() + 2 * 3_600_000;
  const wait: SessionWait = { id: "w3", kind: "pid", label: "process 42 (node)", since: Date.now(), deadline };
  await act(async () => {
    root.render(createElement(SessionWaitsLine, { waits: [wait], idle: true }));
  });
  const meta = [...host.querySelectorAll(".session-waits-meta")].map((node) => plain(node.textContent ?? ""));
  assert.deepEqual(meta, [`until ${plain(waitClockText(deadline))}`]);
  await act(async () => { root.unmount(); });
  host.remove();
});

test("a file wait names the file, and keeps the whole path for the tooltip", async () => {
  const path = "/data/projects/infra/.polyth-wait/merge-gamedata.done";
  const wait: SessionWait = { id: "w4", kind: "file", label: `file ${path}`, since: NOW, deadline: NOW + 3_600_000 };
  const lead = sessionWaitText(wait, [], NOW);
  assert.equal(lead.text, "Continues when merge-gamedata.done appears");
  assert.equal(lead.object, "merge-gamedata.done");
  assert.equal(lead.path, path);
  assert.equal(sessionWaitText({ ...wait, label: "file C:\\work\\out\\done.flag" }, [], NOW).object, "done.flag");
  // A label in another shape stays as it came.
  assert.equal(sessionWaitText({ ...wait, label: "marker" }, [], NOW).text, "Continues after marker");

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  await act(async () => {
    root.render(createElement(SessionWaitsLine, { waits: [{ ...wait, since: Date.now(), deadline: Date.now() + 3_600_000 }], idle: true }));
  });
  const row = host.querySelector(".session-waits-row");
  assert.equal(host.querySelector(".session-waits-object")?.textContent, "merge-gamedata.done");
  assert.equal(row?.textContent?.includes("/data/projects"), false, row?.textContent ?? "");
  assert.equal(row?.getAttribute("title")?.split("\n")[1], path);
  await act(async () => { root.unmount(); });
  host.remove();
});

test("a notice row's one column is the dock's width, never its unwrapped words", async () => {
  // An auto column grows to a nowrap row's min-content, so a long wait label
  // pushed the line and its time past the phone's edge.
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/composerAdaptive.css", import.meta.url), "utf8");
  const rule = /\.composer-notice-row \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(rule, /grid-template-columns:\s*minmax\(0,\s*1fr\)/, rule);
});

test("the navigator's awaiting mark is the waiting clock", () => {
  const markup = renderToStaticMarkup(createElement(MobileStatusIcon, { kind: "awaiting" }));
  assert.equal(markup.includes("lucide-clock-fading"), true, markup);
  assert.equal(markup.includes("lucide-hourglass"), false, markup);
});

test("+N opens the other waits as rows with their own text and deadline; a second click or Escape folds", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  const soon = Date.now() + 2 * 3_600_000;
  const waits: SessionWait[] = [
    timer(Date.now() + 14_400_000),
    { id: "w2", kind: "pid", label: "process 42 (node)", since: Date.now(), deadline: soon },
    { id: "w3", kind: "pid", label: "process 77 (npm)", since: Date.now() },
  ];
  await act(async () => { root.render(createElement(SessionWaitsLine, { waits, idle: true })); });
  const toggle = () => host.querySelector<HTMLButtonElement>(".session-waits-more")!;
  assert.equal(host.querySelector(".session-waits-line")?.getAttribute("role"), "status");
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  assert.equal(host.querySelectorAll(".session-waits-item").length, 0);
  assert.ok(plain(toggle().textContent ?? "").includes("+2"));
  await act(async () => { toggle().click(); });
  assert.equal(toggle().getAttribute("aria-expanded"), "true");
  const items = [...host.querySelectorAll(".session-waits-item")].map((node) => plain(node.textContent ?? ""));
  assert.equal(items.length, 2);
  assert.ok(items[0]!.includes("process 42 (node)") && items[0]!.includes(plain(waitClockText(soon))), items[0]);
  assert.ok(items[1]!.includes("process 77 (npm)"), items[1]);
  await act(async () => { toggle().click(); });
  assert.equal(host.querySelectorAll(".session-waits-item").length, 0, "a second click folds");
  await act(async () => { toggle().click(); });
  assert.equal(host.querySelectorAll(".session-waits-item").length, 2);
  await act(async () => {
    host.querySelector(".session-waits-item")!.dispatchEvent(new (dom as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  assert.equal(host.querySelectorAll(".session-waits-item").length, 0, "Escape folds");
  // The press never takes focus from the composer's caret.
  const down = new (dom as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent("mousedown", { bubbles: true, cancelable: true });
  toggle().dispatchEvent(down);
  assert.equal(down.defaultPrevented, true);
  await act(async () => { root.unmount(); });
  host.remove();
});

/** Three waits over a composer input, with the server's answer in the test's hands. */
async function cancellable() {
  const dock = document.createElement("div");
  dock.setAttribute("data-pending-stack", "");
  dock.innerHTML = "<div></div><textarea data-composer-input></textarea>";
  document.body.appendChild(dock);
  const root = createRoot(dock.firstElementChild!);
  const waits = [[42, "node"], [77, "npm"], [90, "tsc"]].map(([pid, name]): SessionWait =>
    ({ id: `w${pid}`, kind: "pid", label: `process ${pid} (${name})`, since: NOW }));
  const asked: string[] = [];
  let answer: (done: boolean) => void = () => {};
  const onCancel = (id: string) => { asked.push(id); return new Promise<boolean>((resolve) => { answer = resolve; }); };
  const crosses = () => [...dock.querySelectorAll<HTMLButtonElement>(".session-waits-cancel")];
  return {
    dock, asked, crosses,
    render: (onCancelWait?: typeof onCancel) =>
      act(async () => { root.render(createElement(SessionWaitsLine, { waits, idle: true, onCancel: onCancelWait })); }),
    onCancel,
    expand: () => act(async () => { dock.querySelector<HTMLButtonElement>(".session-waits-more")!.click(); }),
    press: (index: number) => act(async () => { crosses()[index]!.click(); }),
    answer: (done: boolean) => act(async () => { answer(done); }),
    shown: () => [...dock.querySelectorAll(".session-waits-object")].map((node) => /\((.*)\)/.exec(node.textContent ?? "")?.[1]),
    close: async () => { await act(async () => { root.unmount(); }); dock.remove(); },
  };
}

test("× cancels its own wait, which leaves at the press and comes back if the server kept it", async () => {
  const line = await cancellable();
  await line.render();
  assert.equal(line.crosses().length, 0, "who cannot cancel sees no ×");
  await line.render(line.onCancel);
  assert.equal(line.crosses().length, 1);
  assert.equal(line.crosses()[0]!.getAttribute("aria-label"), "Cancel wait: Continues after process 42 (node)");
  assert.equal(line.crosses()[0]!.title, "Cancel wait");
  assert.equal(line.crosses()[0]!.closest("[role='status']"), null, "× is no part of what the line announces");

  await line.expand();
  assert.equal(line.crosses().length, 3, "one × per wait");
  await line.press(1);
  assert.deepEqual(line.asked, ["w77"]);
  assert.deepEqual(line.shown(), ["node", "tsc"]);
  await line.answer(false);
  assert.deepEqual(line.shown(), ["node", "npm", "tsc"]);

  // The next wait takes the first row, and the rest stay open.
  await line.press(0);
  await line.answer(true);
  assert.deepEqual(line.asked, ["w77", "w42"]);
  assert.deepEqual(line.shown(), ["npm", "tsc"]);
  await line.close();
});

test("a press on × leaves the composer's caret and the phone's keyboard; the keyboard's focus never falls off the page", async () => {
  const line = await cancellable();
  await line.render(line.onCancel);
  const down = new (dom as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent("mousedown", { bubbles: true, cancelable: true });
  line.crosses()[0]!.dispatchEvent(down);
  assert.equal(down.defaultPrevented, true);
  for (const button of [line.crosses()[0]!, line.dock.querySelector(".session-waits-more")!]) {
    assert.ok(button.hasAttribute("data-keep-keyboard"), `${button.className} keeps the keyboard (mobileViewport.ts)`);
  }

  await line.press(0);
  assert.equal(document.activeElement, document.body, "a pointer's press moves no focus");
  await line.expand();
  line.crosses()[1]!.focus();
  await line.press(1);
  assert.equal(document.activeElement, line.crosses()[0]);
  await line.press(0);
  assert.equal(document.activeElement, line.dock.querySelector("textarea"));
  assert.deepEqual(line.asked, ["w42", "w90", "w77"]);
  await line.close();
});
