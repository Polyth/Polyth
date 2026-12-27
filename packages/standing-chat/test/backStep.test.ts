import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { useBackStep } from "../widgets/backStep.ts";

const dom = new Window({ url: "http://localhost/p/one/s/under" });
const { window: window_, document: document_ } = globalThis;
Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Place = { depth?: number; polythOver?: string } | null;
const place = (): Place => dom.history.state as Place;

/** What the app does with an address of its own: one step deeper, no mark. */
const chat = (): void => dom.history.pushState({ polyth: true, depth: (place()?.depth ?? 0) + 1 }, "", "/p/one/s/chat");

let clean: (() => Promise<void>) | undefined;
afterEach(async () => { await clean?.(); clean = undefined; });
test.after(() => { dom.close(); Object.assign(globalThis, { window: window_, document: document_ }); });

async function over(): Promise<{ goOn(then: () => void): void; closed: () => number; show(open: boolean): Promise<void>; leave(): Promise<void> }> {
  dom.history.replaceState({ polyth: true, depth: 3 }, "", "/p/one/s/under");
  const root = createRoot(dom.document.createElement("div") as never);
  let goOn: (then: () => void) => void = () => {}, closed = 0, gone = false;
  function Over({ open }: { open: boolean }) {
    goOn = useBackStep(open, () => { closed += 1; });
    return null;
  }
  const show = (open: boolean): Promise<void> => act(async () => { root.render(createElement(Over, { open })); });
  const leave = async (): Promise<void> => { if (!gone) { gone = true; await act(async () => { root.unmount(); }); } };
  clean = leave;
  await show(true);
  return { goOn: (then) => goOn(then), closed: () => closed, show, leave };
}

test("what lies over the page is one step of the history and takes it along when it closes", async () => {
  const view = await over();
  assert.equal(place()?.depth, 4);
  assert.ok(place()?.polythOver);
  await view.show(false);
  await delay(30);
  assert.deepEqual(place(), { polyth: true, depth: 3 });
  assert.equal(view.closed(), 0, "closed already, it is not closed again");
});

test("a chat opened from it is reached from the page itself, so Back leads there", async () => {
  const view = await over();
  let from: Place = null, opened = 0;
  await act(async () => { view.goOn(() => { opened += 1; from = place(); }); await delay(30); });
  assert.deepEqual(from, { polyth: true, depth: 3 });
  assert.equal(view.closed(), 1);
  await act(async () => { await delay(450); });
  assert.equal(opened, 1);
});

test("the page going away because a chat opened takes nothing back from the history", async () => {
  const view = await over();
  await view.leave();
  chat();
  await delay(30);
  assert.equal(dom.location.pathname, "/p/one/s/chat", "the chat keeps the address it was given");
  assert.equal(place()?.depth, 5);
});
