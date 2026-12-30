import test from "node:test";
import assert from "node:assert/strict";
import { fitBlocks, inline, parseBlocks } from "../src/blocks.ts";

const kinds = (markdown: string) => parseBlocks(markdown).blocks.map((block) => block.k);

test("prose, headings, quotes and rules", () => {
  assert.deepEqual(parseBlocks("# Done **now**\n\nFirst line\nsecond line\n\n> a quote\n> goes on\n\n---\nlast").blocks, [
    { k: "h", t: "Done **now**" },
    { k: "p", t: "First line\nsecond line" },
    { k: "q", t: "a quote\ngoes on" },
    { k: "hr", t: "" },
    { k: "p", t: "last" },
  ]);
});

test("lists keep depth, numbers, task state and wrapped lines", () => {
  assert.deepEqual(parseBlocks("- one\n  wrapped\n  - inner\n    - deepest\n- two\n\n3. third\n4) fourth\n\n- [x] shipped\n- [ ] open").blocks, [
    { k: "li", t: "one\nwrapped", d: 1 },
    { k: "li", t: "inner", d: 2 },
    { k: "li", t: "deepest", d: 3 },
    { k: "li", t: "two", d: 1 },
    { k: "li", t: "third", d: 1, n: 3 },
    { k: "li", t: "fourth", d: 1, n: 4 },
    { k: "li", t: "shipped", d: 1, done: true },
    { k: "li", t: "open", d: 1, done: false },
  ]);
});

test("code keeps its text and language; an unclosed fence still ends", () => {
  assert.deepEqual(parseBlocks("```ts\nconst a = `x`;\n\n  b();\n```\nafter").blocks, [
    { k: "code", t: "const a = `x`;\n\n  b();", lang: "ts" }, { k: "p", t: "after" },
  ]);
  assert.deepEqual(kinds("text\n```\nnever closed"), ["p", "code"]);
  const long = parseBlocks(`\`\`\`\n${"x".repeat(5000)}\n\`\`\``).blocks[0]!;
  assert.ok(long.t.length <= 1500 && long.t.endsWith("…"));
});

test("a table becomes one row per line, each value under its header", () => {
  assert.deepEqual(parseBlocks("| Name | Price | Note |\n|:--|--:|---|\n| Air | $999 | a \\| b |\n| XPS | | |").blocks, [
    { k: "row", t: "Air", c: ["Price: $999", "Note: a | b"] },
    { k: "row", t: "XPS" },
  ]);
  assert.deepEqual(kinds("a | b is prose"), ["p"]);
});

test("pictures, diagrams and pages are named, not drawn", () => {
  assert.deepEqual(parseBlocks("![A chart](shots/a.png)\n\n```mermaid\ngraph TD\n```\n\n```page Checkout mockup from=_out/a.html\n<b>x</b>\n```").blocks, [
    { k: "skip", t: "image", c: ["A chart"] },
    { k: "skip", t: "diagram" },
    { k: "skip", t: "page", c: ["Checkout mockup"] },
  ]);
});

test("inline: links that lead nowhere become words, code is untouched, tags go", () => {
  assert.equal(inline("see [the file](src/a.ts#L3) and [site](https://x.y/z)"), "see the file and [site](https://x.y/z)");
  assert.equal(inline("[@Chat](polyth://session/abc)"), "[@Chat](polyth://session/abc)");
  assert.equal(inline("`Array<b>` is <b>bold</b> ![pic](a.png)<br>next"), "`Array<b>` is bold pic\nnext");
  assert.equal(inline("Map<string, number> stays"), "Map<string, number> stays");
  assert.equal(inline("[page](src/(app)/page.tsx) ![x](shots/(a)/b.png) [wiki](https://x.y/A_(b))"), "page x [wiki](https://x.y/A_(b))");
});

test("a tag or a comment put together from the rest of another goes too", () => {
  assert.equal(inline("<<b>b>bold</<b>b> a<<p>br>b"), "bold ab");
  assert.deepEqual(parseBlocks("one <!<!-- x -->-- hidden --> two\n\n<!-- not closed").blocks, [
    { k: "p", t: "one  two" }, { k: "p", t: "<!-- not closed" },
  ]);
});

test("a long message of unfinished marks is read in no time", () => {
  for (const mark of ["<b ", "<!--", "[", "![a](", "[a](", "<<b>", "`", "<br "]) {
    const from = performance.now();
    parseBlocks(mark.repeat(200_000 / mark.length));
    assert.ok(performance.now() - from < 1500, `${JSON.stringify(mark)} took ${Math.round(performance.now() - from)} ms`);
  }
});

test("a ui fence is read as rows, steps and numbers", () => {
  const cards = parseBlocks("```ui\ncards Laptops · pick=many\n- https://x.y/a.jpg | Air 13 | M3 | $999 | ★4.8 | https://x.y/a\n- [x] shots/b.png | XPS | | $1200 | tone=success\n> Compare = Compare {sel}\n```");
  assert.deepEqual(cards.blocks, [
    { k: "h", t: "Laptops" },
    { k: "row", t: "Air 13", c: ["M3", "$999", "★4.8"] },
    { k: "row", t: "XPS", c: ["$1200"] },
  ]);
  assert.equal(cards.replies, undefined, "a button about selected rows has nothing to say here");
  assert.deepEqual(parseBlocks("```ui steps Release\n- done | Build | 3 min\n- doing | Deploy\n```").blocks, [
    { k: "h", t: "Release" },
    { k: "li", t: "Build — 3 min", d: 1, done: true },
    { k: "li", t: "Deploy", d: 1, done: false },
  ]);
  assert.deepEqual(parseBlocks("```ui\nstats\n- Tests | 214 | +3 | 1,2,3\n```").blocks, [{ k: "row", t: "214", c: ["Tests", "+3"] }]);
  assert.deepEqual(parseBlocks("```ui\ntable Bugs\n- Title | Severity\n- Crash | high\n```").blocks.at(-1), { k: "row", t: "Crash", c: ["Severity: high"] });
  assert.deepEqual(parseBlocks("```ui\nchart Visits · from=_out/v.csv\n```").blocks, [{ k: "skip", t: "chart", c: ["Visits"] }]);
  assert.deepEqual(parseBlocks("```ui\nunknown thing\n- a\n```").blocks, []);
});

test("a choice offers its options in the web card's own words", () => {
  assert.deepEqual(parseBlocks("Pick:\n\n```ui\nchoice Which colour?\n- Blue | calm\n- Red\n```").replies, {
    title: "Which colour?",
    options: [
      { label: "Blue", detail: "calm", send: "Which colour? — Blue" },
      { label: "Red", send: "Which colour? — Red" },
    ],
  });
  assert.equal(parseBlocks("```ui\nchoice Which? · pick=many\n- A\n- B\n```").replies, undefined);
  assert.deepEqual(parseBlocks("```ui\nlist Runs\n- a.png | One\n> Run again = Run it again\n```").replies?.options, [{ label: "Run again", send: "Run it again" }]);
});

test("fitBlocks stops at a block border and never answers nothing", () => {
  const blocks = parseBlocks("one two\n\nthree four\n\nfive six").blocks;
  assert.deepEqual(fitBlocks(blocks, 18), { blocks: blocks.slice(0, 2), used: 2 });
  const long = fitBlocks(parseBlocks("x".repeat(500)).blocks, 100);
  assert.equal(long.blocks[0]!.t.length, 100);
});

test("closing marks, table rules and page titles read as before", () => {
  assert.deepEqual(parseBlocks("## Plan  ## \n\n# C#\n\n#  \n\n~~~~ts\n\n a \n\n~~~~").blocks, [
    { k: "h", t: "Plan" }, { k: "h", t: "C" }, { k: "code", t: " a", lang: "ts" },
  ]);
  assert.deepEqual(parseBlocks("a | b\n :-- | --: \n1 | 2").blocks, [{ k: "row", t: "1", c: ["b: 2"] }]);
  assert.deepEqual(kinds("a | b\n-- | x\n"), ["p"]);
  assert.deepEqual(parseBlocks("```page My chart · from=x.html\n```").blocks, [{ k: "skip", t: "page", c: ["My chart"] }]);
});

test("a hostile answer is read in linear time", () => {
  const gap = " ".repeat(100_000);
  const hostile: Record<string, string> = {
    heading: `# a${gap}b`,
    hashes: `# a${"#".repeat(100_000)}b`,
    separator: `- ${gap}a\u2028b`,
    task: `- [x] ${gap}a\u2028b`,
    rule: `|a\n|--${gap}x`,
    code: `\`\`\`\na${gap}b\n\`\`\``,
    page: `\`\`\`page a${gap}b\n\`\`\``,
    fence: `~~~${gap}\``,
    tildes: `${"~".repeat(100_000)}\``,
    options: `\`\`\`ui list ${"a=b ".repeat(25_000)}\n- x\n\`\`\``,
  };
  for (const [name, markdown] of Object.entries(hostile)) {
    const from = performance.now();
    parseBlocks(markdown);
    const took = performance.now() - from;
    assert.ok(took < 1000, `${name} took ${Math.round(took)} ms`);
  }
});
