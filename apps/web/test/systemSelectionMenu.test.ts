// What the installed app hears about its own selection menu: on for a touch on
// a conversation's words, off for a text field and for everything outside, and
// nothing at all where there is no app.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1/" });
Object.assign(globalThis, { window: dom, document: dom.document, Node: dom.Node, Element: dom.Element });
const { keepSystemMenuAway, systemMenuKeptAway } = await import("../src/systemSelectionMenu.ts");

dom.document.body.innerHTML = `
  <main id="talk"><p id="words">Forty cups are left.</p><textarea id="answer"></textarea></main>
  <section id="other"><p id="elsewhere">Second talk.</p></section>
  <footer><textarea id="composer"></textarea></footer>`;
const byId = (id: string): HTMLElement => dom.document.getElementById(id) as unknown as HTMLElement;

type Host = { webkit?: unknown; polythSelectionMenu?: unknown };
const host = globalThis as Host;
const release: Array<() => void> = [];
afterEach(() => {
  release.splice(0).forEach((done) => done());
  dom.document.getSelection()!.removeAllRanges();
  delete host.webkit;
  delete host.polythSelectionMenu;
});

function android(): boolean[] {
  const heard: boolean[] = [];
  host.polythSelectionMenu = { own: (own: boolean) => { heard.push(own); } };
  return heard;
}
const serve = (id: string): void => { release.push(keepSystemMenuAway(() => byId(id))); };
function press(id: string, pointerType = "touch"): void {
  const event = new dom.Event("pointerdown", { bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  byId(id).dispatchEvent(event as never);
}
function select(id: string): void {
  const range = dom.document.createRange();
  range.selectNodeContents(dom.document.getElementById(id)!);
  const selection = dom.document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  dom.document.dispatchEvent(new dom.Event("selectionchange"));
}

test("a touch on a conversation's words keeps the menu away, and one on a field or elsewhere brings it back", () => {
  const heard = android();
  serve("talk");
  press("words");
  press("answer");
  press("words");
  press("composer");
  press("words", "pen");
  press("words", "mouse");
  assert.deepEqual(heard, [true, false, true, false, true, false]);
});

test("every conversation on the page counts, and the menu is back once none has the strip", () => {
  const heard = android();
  serve("talk");
  press("elsewhere");
  serve("other");
  press("elsewhere");
  release.pop()!();
  press("elsewhere");
  press("words");
  release.pop()!();
  press("words");
  assert.deepEqual(heard, [false, true, false, true, false]);
});

test("words selected without a touch the page saw are told once, but never those of a field in the conversation", () => {
  const heard = android();
  serve("talk");
  select("words");
  select("words");
  assert.deepEqual(heard, [true]);
  byId("answer").focus();
  select("words");
  assert.deepEqual(heard, [true, false], "the field has the focus: Paste is only in the system menu");
});

test("iOS hears it over its message handler; a browser and an older app hear nothing", () => {
  assert.equal(systemMenuKeptAway(), false);
  serve("talk");
  press("words");

  const heard: unknown[] = [];
  host.webkit = { messageHandlers: { polythSelectionMenu: { postMessage: (own: unknown) => { heard.push(own); } } } };
  assert.equal(systemMenuKeptAway(), true);
  serve("talk");
  press("words");
  assert.deepEqual(heard, [true]);

  host.webkit = { messageHandlers: {} };
  assert.equal(systemMenuKeptAway(), false, "an app without the handler still shows its own menu");
});
