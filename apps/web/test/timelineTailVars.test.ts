// The transcript writes the lengths of its spacers as custom properties, while
// a turn streams and while a finger scrolls. Every change has to reach the
// spacers, and nothing below the rows: a property that inherits restyles each
// element that takes it on, the whole transcript on every write.
import test from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8");
const styles = read("../src/styles.css");
const timeline = read("../src/components/Timeline.tsx");

/** The custom properties a stylesheet registers, and whether they inherit. */
const registered = (css: string): Map<string, boolean> =>
  new Map([...css.matchAll(/@property (--[\w-]+)\s*\{[^}]*?inherits:\s*(true|false)/g)].map((match) => [match[1]!, match[2] === "true"]));

test("every length the transcript writes is handed to its spacers and ends at the rows", () => {
  const written = [...new Set([...timeline.matchAll(/style\.setProperty\("(--[a-z0-9-]+)"/g)].map((match) => match[1]!))];
  assert.ok(written.includes("--timeline-turn-sheet-space") && written.includes("--timeline-extent-floor") && written.includes("--timeline-touch-hold"));
  const inherits = registered(styles);
  const rows = /\.timeline > :not\(\.timeline-extent-floor\)\s*\{([^}]*)\}/.exec(styles)?.[1] ?? "";
  // The runways are read by the same spacers, and changed by every resize of
  // the dock and by a keyboard.
  for (const name of [...written, "--timeline-pad-top", "--timeline-pad-bottom"]) {
    assert.equal(inherits.get(name), true, `${name} reaches the spacers`);
    assert.match(rows, new RegExp(`${name}:\\s*0px;`), `${name} goes no further than a row`);
  }
  assert.equal(inherits.get("--timeline-mask"), false, "read on the scroller itself");
});

test("the spacers read them", () => {
  assert.match(styles, /\.timeline::before\s*\{\s*flex-basis:\s*var\(--timeline-pad-top\);[^}]*margin-block-start:\s*var\(--timeline-touch-hold\)/);
  assert.match(styles, /\.timeline::after\s*\{\s*flex-basis:\s*calc\(var\(--timeline-pad-bottom\) \+ var\(--timeline-turn-sheet-space, 0px\)\)/);
  assert.match(styles, /\.timeline > \.timeline-extent-floor\s*\{[^}]*block-size:\s*var\(--timeline-extent-floor\)/);
});

test("nothing asks for a non-inherited registered property with `inherit`", () => {
  // Safari resolves that once and never again (WebKit bug 325900, up to 26.5
  // at least): the layout an iPhone's transcript held under a finger was
  // written this way, and the rows moved by all of it.
  const root = resolve(import.meta.dirname, "../../..");
  const sheets = globSync(["apps/web/src/**/*.css", "packages/*/widgets/**/*.css"], { cwd: root }).map((path) => ({ path, css: readFileSync(resolve(root, path), "utf8") }));
  assert.ok(sheets.length > 20);
  const inherits = new Map(sheets.flatMap(({ css }) => [...registered(css)]));
  const asked = sheets.flatMap(({ path, css }) => [...css.matchAll(/(--[\w-]+):\s*inherit\b/g)]
    .filter((match) => inherits.get(match[1]!) === false).map((match) => `${path}: ${match[1]}`));
  assert.deepEqual(asked, []);
});

test("prompt visibility writes <body> and notifies only on a change", async () => {
  const dom = new Window({ url: "http://127.0.0.1:4400/" });
  Object.assign(globalThis, { window: dom, document: dom.document, CustomEvent: dom.CustomEvent });
  const { PROMPT_VISIBILITY_EVENT, promptIsVisible, publishPromptVisibility } = await import("../src/promptVisibility.ts");
  let events = 0;
  let records = 0;
  dom.addEventListener(PROMPT_VISIBILITY_EVENT, () => { events += 1; });
  const observer = new dom.MutationObserver((batch) => { records += batch.length; });
  observer.observe(dom.document.body, { attributes: true });
  publishPromptVisibility(true);
  publishPromptVisibility(true);
  publishPromptVisibility(true);
  publishPromptVisibility(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  records += observer.takeRecords().length;
  observer.disconnect();
  assert.equal(events, 2);
  assert.equal(records, 2, "a repeated value is not written again");
  assert.equal(promptIsVisible(), false);
});
