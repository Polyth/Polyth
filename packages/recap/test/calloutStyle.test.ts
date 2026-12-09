// The approved quiet callout list: the idle recap caption comes first under the
// answer and the "Before you continue" callouts follow it as a plate-less list,
// whose urgent rows show their next step without a pointer. Source and CSS
// contracts, because a mounted strip cannot show either.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8");

/** The body of the block at `start`, counting nested braces. */
function blockBody(css: string, start: number): string {
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  return "";
}

test("the idle recap caption renders before the callouts list in the timeline tail", () => {
  const entry = read("../widgets/index.tsx");
  const orderOf = (id: string) => {
    const block = entry.match(new RegExp(`id: "${id}",\\s*order: (\\d+)`));
    assert.ok(block, `${id} is registered`);
    return Number(block[1]);
  };
  // SlotHost lists a slot by ascending order, then id.
  assert.ok(orderOf("recap.session-tail") < orderOf("recap.callouts"), "recap first, callouts below it");
  assert.ok(
    entry.indexOf('id: "recap.session-tail"') < entry.indexOf('id: "recap.callouts"'),
    "declaration order matches the rendered order",
  );
});

test("the callouts strip is a plate-less list, not a card", () => {
  const css = read("../widgets/styles.css");
  const strip = css.match(/\.callout-strip \{([^}]*)\}/)?.[1] ?? "";
  assert.match(strip, /max-inline-size: min\(100%, 72ch\);/);
  assert.doesNotMatch(strip, /\bbackground:/, "no plate fill");
  assert.doesNotMatch(strip, /box-shadow:/, "no card lift");
  assert.doesNotMatch(strip, /border-radius:/, "no card corners");
  assert.doesNotMatch(strip, /(^|[\s;])padding:/, "no card padding");
  assert.match(strip, /--callout-lh: calc\(var\(--font-meta\) \* 1\.5\);/);
  // The heading reads as a quiet section label.
  const title = css.match(/\.callout-title \{([^}]*)\}/)?.[1] ?? "";
  assert.match(title, /font-size: var\(--font-meta\);/);
  assert.match(title, /font-weight: 500;/);
  assert.match(title, /color: var\(--muted\);/);
  const text = css.match(/\.callout-text \{([^}]*)\}/)?.[1] ?? "";
  assert.match(text, /font-size: var\(--font-meta\);/);
  // A card's entry translate would be odd on a bare list; only a fade remains.
  const enter = css.match(/@keyframes callout-strip-in \{([^}]*)\}/)?.[1] ?? "";
  assert.doesNotMatch(enter, /transform:/);
  assert.doesNotMatch(css, /!important/);
});

test("only a tickable row gets the ring, and the urgency dot lives in that column", () => {
  const source = read("../widgets/CalloutStrip.tsx");
  assert.match(source, /export const TICKABLE = new Set<CalloutKind>\(\["action", "credential"\]\);/);
  assert.match(source, /TICKABLE\.has\(item\.kind\) && current && state\.done\.has\(item\.id\)/, "isDone ignores other kinds");

  const css = read("../widgets/styles.css");
  // The kind tag lost its duplicate urgent dot; the folded tally keeps its own.
  assert.doesNotMatch(css, /\.callout\[data-urgent\] \.callout-kind::before/);
  assert.match(css, /\.callout-count\[data-urgent\]::before \{/, "the tally dot stays");
  // The marker sits in the ring's column, so every sentence keeps its text edge.
  const mark = css.match(/\n\.callout-mark \{([^}]*)\}/)?.[1] ?? "";
  assert.match(mark, /grid-area: check;/);
  assert.match(mark, /justify-self: center;/);
  assert.match(mark, /block-size: var\(--callout-lh\);/, "centred on the first line");
  const dot = css.match(/\.callout-mark::before \{([^}]*)\}/)?.[1] ?? "";
  assert.match(dot, /border-radius: 50%;/);
  assert.match(dot, /background: var\(--faint\);/);
  assert.match(css, /\.callout-strip \.callout\[data-urgent\] \.callout-mark::before \{ background: var\(--callout-tone\); \}/);
  // Decorative: no hit target and no hover state.
  assert.doesNotMatch(css, /\.callout-mark[^,{]*:hover/);
  assert.doesNotMatch(css, /\.callout-mark[^,{]*cursor:/);
  // Done styling only reaches a tickable row, which has no kind dot to fade.
  assert.doesNotMatch(css, /\.callout\[data-done\][^\n{]*\.callout-kind::before/);
  assert.doesNotMatch(css, /!important/);
});

test("urgent rows show their next step without a pointer", () => {
  const css = read("../widgets/styles.css");
  const urgent = css.indexOf(".callout[data-urgent][data-next] .callout-act { opacity: 1; }");
  assert.ok(urgent > 0, "urgent rows pin their step visible");
  const media = css.lastIndexOf("@media (hover: hover)", urgent);
  const pointer = blockBody(css, media);
  assert.match(pointer, /\.callout\[data-urgent\]\[data-next\] \.callout-act \{ opacity: 1; \}/);
  assert.match(
    pointer,
    /\.callout\[data-urgent\]\[data-next\] \.callout-kind \{ opacity: 0; \}/,
    "the tag stays for assistive technology only",
  );
  // Other kinds keep the pointer reveal.
  assert.match(pointer, /\.callout-act \{ opacity: 0; \}/);
  assert.match(pointer, /\.callout:is\(:hover, :focus-within\) \.callout-act \{ opacity: 1; \}/);
  // The narrow placement still lays the trail under the sentence.
  assert.match(css, /@container callout-strip \(max-width: 480px\) \{[\s\S]*?grid-template-areas: "check text" "\. trail";/);
});

test("a row's inline padding matches the list's overhang at every width", () => {
  const css = read("../widgets/styles.css");
  const list = css.match(/\.callout-list \{([^}]*)\}/)?.[1] ?? "";
  assert.match(list, /margin-inline: calc\(var\(--space-2\) \* -1\);/);
  const row = css.match(/\n\.callout \{([^}]*)\}/)?.[1] ?? "";
  assert.match(row, /padding: calc\(var\(--space-1\) \* 1\.5\) var\(--space-2\);/);
  // Without a card's padding to absorb it, a narrower inline padding here
  // pushed the ring and the text past the text edge (clipped at 420px).
  const narrow = blockBody(css, css.indexOf("@container callout-strip (max-width: 480px)"));
  const narrowRow = narrow.match(/\.callout \{([^}]*)\}/)?.[1] ?? "";
  assert.doesNotMatch(narrowRow, /(^|[\s;])padding(-inline)?:/, "narrow rows change only block padding");
  assert.match(narrowRow, /padding-block: var\(--space-2\);/);
});

test("Find more is quieter than the ghost button it is built from", () => {
  const css = read("../widgets/styles.css");
  const start = css.indexOf(".callout-more .ui-btn.callout-find {");
  assert.ok(start >= 0, "scoped past html[data-theme-style] .ui-btn--ghost");
  const body = blockBody(css, start);
  assert.match(body, /color: var\(--muted\)/);
  assert.match(body, /font-size: var\(--font-meta\)/);
});
