import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { COMPACT_MAX_WIDTH } from "../src/responsiveShell.ts";

const read = (relative: string) => readFile(new URL(relative, import.meta.url), "utf8");

/** Top-level rules of a comment-free stylesheet, as selector + body. */
function topLevelRules(css: string): Array<{ selector: string; body: string }> {
  const rules: Array<{ selector: string; body: string }> = [];
  let depth = 0;
  let prelude = "";
  let start = 0;
  for (let at = 0; at < css.length; at += 1) {
    const character = css[at];
    if (character === "{") {
      if (depth === 0) {
        rules.push({ selector: prelude.replace(/\s+/g, " ").trim(), body: "" });
        start = at + 1;
      }
      prelude = "";
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0 && rules.length > 0) rules[rules.length - 1]!.body = css.slice(start, at);
      prelude = "";
    } else if (depth === 0) {
      prelude += character;
    }
  }
  return rules;
}

test("the core token contract is isolated, imported first, and fully documented", async () => {
  const [tokens, styles, guide] = await Promise.all([
    read("../src/tokens.css"),
    read("../src/styles.css"),
    read("../../../docs/dev/styles.md"),
  ]);
  const cssWithoutComments = tokens.replace(/\/\*[\s\S]*?\*\//g, "").trim();
  const rules = topLevelRules(cssWithoutComments);

  // One vocabulary: the :root declaration plus the declared type-surface rules
  // that re-resolve it inside a conversation (see "Type surfaces" in
  // docs/dev/styles.md). Any other top-level selector here would be a second
  // place that defines shell-wide values.
  // `[dir="rtl"]`/`[dir="ltr"]` only set the direction token (`--stack-dir`),
  // wherever `dir` is set: <html> for the locale, shell frames for a mirrored
  // shell (shellDirection.ts).
  assert.deepEqual(rules.map((rule) => rule.selector), [
    ":root",
    // A phone's one side margin.
    "@media (max-width: 620px), (max-height: 480px) and (pointer: coarse)",
    '[dir="rtl"]',
    '[dir="ltr"]',
    ":root, .focus-conversation, .widget-conversation, .activity-group, .agent-status-dock, .subagent-island, .prompt-nav-panel",
    ".focus-conversation, .widget-conversation",
    ".activity-group, .agent-status-dock, .subagent-island, .prompt-nav-panel",
    "@media (pointer: coarse)",
  ]);
  assert.equal(rules[0]!.body.includes("{"), false, ":root declares values only");
  assert.match(styles, /^@import "\.\/tokens\.css";/);
  assert.doesNotMatch(styles, /(^|\n)\s*:root\s*\{/);

  // A token is declared once per surface. Only the surface bindings may repeat
  // one, and only in a declared type-surface rule.
  const surfaceRules = new Set(rules.slice(1).map((rule) => rule.selector));
  for (const selector of ['[dir="rtl"]', '[dir="ltr"]']) {
    const directionRule = rules.find((rule) => rule.selector === selector);
    assert.deepEqual([...(directionRule?.body ?? "").matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]), ["--stack-dir"]);
  }
  const declaredIn = new Map<string, string[]>();
  for (const rule of rules) {
    for (const match of rule.body.matchAll(/^\s*(--[\w-]+)\s*:/gm)) {
      const token = match[1];
      if (token === undefined) continue;
      declaredIn.set(token, [...(declaredIn.get(token) ?? []), rule.selector]);
    }
  }
  for (const [token, selectors] of declaredIn) {
    assert.equal(new Set(selectors).size, selectors.length, token + " is declared once per rule");
    for (const selector of selectors.slice(1)) {
      assert.ok(surfaceRules.has(selector), token + " is re-declared only on a type surface: " + selector);
    }
    assert.ok(guide.includes("`" + token + "`"), token + " is documented in the style guide");
  }
});

test("radius compatibility names only alias the canonical semantic scale", async () => {
  const tokens = await read("../src/tokens.css");

  for (const [legacy, canonical] of [
    ["--radius", "--radius-control"],
    ["--radius-sm", "--radius-control"],
    ["--radius-md", "--radius-card"],
    ["--radius-lg", "--radius-card"],
    ["--radius-xl", "--radius-surface"],
  ]) {
    assert.match(tokens, new RegExp(`${legacy}:\\s*var\\(${canonical}\\)`));
  }
  for (const token of ["control", "card", "surface", "sheet"]) {
    assert.match(tokens, new RegExp(`--radius-${token}:\\s*calc\\([^;]*var\\(--corner-radius-scale\\)`));
  }
});

test("settings right pane uses the active theme surface", async () => {
  const styles = await read("../src/styles.css");

  assert.match(styles, /\.settings-pane\s*\{[^}]*background:\s*var\(--bg\)/s);
});

test("runtime CSS does not introduce unscaled radius literals", async () => {
  const [core, mobile, entries] = await Promise.all([
    read("../src/styles.css"),
    read("../../mobile/src/styles.css"),
    readdir(new URL("../../../packages/", import.meta.url), { withFileTypes: true }),
  ]);
  const packages = await Promise.all(entries
    .filter((entry) => entry.isDirectory())
    .map(async (entry) => {
      try {
        return await read(`../../../packages/${entry.name}/widgets/styles.css`);
      } catch {
        return "";
      }
    }));
  const css = [core, mobile, ...packages].join("\n");
  // Local radius aliases (e.g. `--desktop-chrome-radius: var(--radius-sheet)`)
  // count as semantic tokens.
  const aliases = [...css.matchAll(/(--[\w-]*radius[\w-]*)\s*:\s*var\(--radius[\w-]*\)/g)].map((match) => match[1]!);
  for (const match of css.matchAll(/border(?:-[\w-]+)?-radius\s*:\s*([^;]+)/g)) {
    const value = match[1]!.trim();
    if (/^(?:0(?:\s+0)*|50%|inherit)(?:\s*!important)?$/.test(value)) continue;
    assert.ok(
      value.includes("var(--radius") || value.includes("var(--corner-radius-scale)")
        || aliases.some((alias) => value.includes(`var(${alias})`)),
      `radius must use a semantic token or the shared scale: ${value}`,
    );
  }
});

test("Corner rounding: square at 0, a style's own shape at 5, fully rounded at 10, in even steps", async () => {
  const { cornerRadiusScale, cornerFullness, CORNER_NATIVE_NOTCH } = await import("../src/uiPrefs.ts");
  assert.equal(CORNER_NATIVE_NOTCH, 5);
  assert.equal(cornerRadiusScale(0), 0);
  assert.equal(cornerRadiusScale(5), 1.8, "the middle notch draws every style's native radii");
  assert.equal(cornerFullness(10), 1, "the last notch is the fully rounded shape");
  // Up to the middle a native radius grows by the same share per notch. Past
  // it the multiplier holds and the blend toward the full shape takes the
  // same share per notch, so no notch is a dead step and none is a jump.
  for (let r = 1; r <= 5; r += 1) {
    assert.ok(Math.abs(cornerRadiusScale(r) - cornerRadiusScale(r - 1) - 0.36) < 0.001, `notch ${r - 1} → ${r}`);
    assert.equal(cornerFullness(r), 0, `notch ${r} is still the style's own shape, scaled`);
  }
  for (let r = 6; r <= 10; r += 1) {
    assert.equal(cornerRadiusScale(r), 1.8, `notch ${r} keeps the native base`);
    assert.ok(Math.abs(cornerFullness(r) - cornerFullness(r - 1) - 0.2) < 1e-9, `notch ${r - 1} → ${r}`);
  }
  assert.equal(cornerRadiusScale(42), cornerRadiusScale(10));
  assert.equal(cornerFullness(42), 1);
  assert.equal(cornerRadiusScale(-3), 0);
  assert.equal(cornerFullness(-3), 0);
});

test("a rounding saved on the earlier scale keeps the shape it drew", async () => {
  const { cornerRadiusScale, cornerRoundingFromLegacy, legacyRounding, parseUiSettings, UI_DEFAULTS } = await import("../src/uiPrefs.ts");
  assert.equal(cornerRoundingFromLegacy(9), 5, "the earlier default was a style's own shape");
  assert.equal(cornerRoundingFromLegacy(10), 6, "its last notch was one step past it");
  assert.equal(cornerRoundingFromLegacy(0), 0);
  // The earlier scale multiplied native radii by 1.25 per notch around 9.
  for (let old = 1; old <= 9; old += 1) {
    const drew = 1.25 ** (old - 9);
    const draws = cornerRadiusScale(cornerRoundingFromLegacy(old)) / 1.8;
    assert.ok(Math.abs(draws - drew) < 0.1, `earlier ${old} drew ×${drew.toFixed(2)}, now ×${draws.toFixed(2)}`);
  }
  // The value kept for an older shell reads back as the same notch, up to the
  // one step that scale had past a style's own shape.
  for (let n = 0; n <= 10; n += 1) assert.equal(cornerRoundingFromLegacy(legacyRounding(n)), Math.min(n, 6), `notch ${n}`);

  assert.deepEqual([UI_DEFAULTS.cornerRounding, UI_DEFAULTS.rounding], [5, 9]);
  const read = (data: object, previous?: { cornerRounding: number }) => {
    const ui = parseUiSettings(JSON.stringify(data), previous);
    return [ui.cornerRounding, ui.rounding];
  };
  assert.deepEqual(read({ rounding: 7 }), [3, 7], "a record from before the field");
  assert.deepEqual(read({ rounding: 10, cornerRounding: 8 }), [8, 10], "both fields say the same shape");
  assert.deepEqual(read({ rounding: 9, cornerRounding: 8 }), [5, 9], "an older shell moved its own slider since");
  assert.deepEqual(read({ rounding: 10 }, { cornerRounding: 8 }), [8, 10], "an older shell re-saved the record without the field");
  assert.deepEqual(read({ rounding: 8 }, { cornerRounding: 8 }), [4, 8], "…and moved its slider");
  assert.deepEqual(read({ rounding: 10, cornerRounding: "8" }), [6, 10], "an unusable value falls back to the earlier one");
});

test("Corner rounding reaches every pill and scales every platform style's radii with no last-notch floor", async () => {
  const [tokens, fluent, glass, styles, composer] = await Promise.all([
    read("../src/tokens.css"),
    read("../src/fluentTheme.css"),
    read("../src/liquidGlassTheme.css"),
    read("../src/styles.css"),
    read("../src/composerAdaptive.css"),
  ]);
  // A pill squares with the setting; only --radius-circle keeps its shape.
  assert.match(tokens, /--radius-round:\s*calc\(14px \* var\(--corner-radius-scale\) \* var\(--corner-keep\) \+ var\(--radius-full-island\)\);/);
  assert.match(tokens, /--radius-circle:\s*999px/);
  // A switch is a full pill from the default rounding up and squares with the
  // rest; only --radius-circle keeps its shape at every notch.
  assert.match(tokens, /--radius-switch:\s*calc\(6\.25px \* var\(--corner-radius-scale\)\);/);
  // The last notch once swapped native radii for 22–32px floors and 999px
  // pills, doubling cards and menus in one step. The upper half of the setting
  // blends toward the full tiers instead, a fifth of the way per notch.
  for (const css of [tokens, fluent, glass]) assert.doesNotMatch(css, /--radius-max-|--corner-max/);
  assert.match(tokens, /--corner-keep:\s*calc\(1 - var\(--corner-full\)\);/);
  const tiers = new Map([...tokens.matchAll(/--radius-full-([a-z]+):\s*calc\(([\d.]+)px \* var\(--corner-full\)\);/g)].map((m) => [m[1]!, Number(m[2])]));
  assert.deepEqual([...tiers.keys()].sort(), ["bubble", "card", "control", "detail", "island", "sheet", "surface"]);
  // No radius shrinks on its way to fully rounded: a style's own value never
  // exceeds the tier it blends toward. The base tokens draw theirs at 1.8.
  const looks = await read("../src/shellLooks.css");
  for (const [name, css, own, native] of [
    ["tokens", tokens, /([\d.]+)px \* var\(--corner-radius-scale\) \* var\(--corner-keep\) \+ var\(--radius-full-([a-z]+)\)/g, 1.8],
    ["fluent", fluent, /([\d.]+)px \* var\(--fluent-round\) \+ var\(--radius-full-([a-z]+)\)/g, 1],
    ["liquid-glass", glass, /([\d.]+)px \* var\(--lg-round\) \+ var\(--radius-full-([a-z]+)\)/g, 1],
    ["looks", looks, /([\d.]+)px \* var\(--look-round\) \+ var\(--radius-full-([a-z]+)\)/g, 1],
  ] as const) {
    const blends = [...css.matchAll(own)];
    assert.ok(blends.length >= 9, `${name} blends its radii`);
    for (const m of blends) {
      assert.ok(tiers.has(m[2]!), `${name}: unknown tier ${m[2]}`);
      assert.ok(Number(m[1]) * native <= tiers.get(m[2]!)!, `${name}: ${m[0]} starts past its tier`);
    }
  }
  assert.match(glass, /html\[data-theme-style="liquid-glass"\] \.switch \{\s*width:\s*40px;\s*\}/,
    "the liquid-glass switch button shares its 40px track box, so the focus ring follows the capsule");
  for (const [css, round] of [[fluent, "--fluent-round"], [glass, "--lg-round"]] as const) {
    for (const role of ["control", "card", "surface", "sheet", "island", "dock", "composer", "round"]) {
      assert.match(css, new RegExp(`--radius-${role}:\\s*calc\\(\\d+px \\* var\\(${round}\\) \\+ var\\(--radius-full-[a-z]+\\)\\);`), `${round} ${role}`);
    }
    // The style's share of its own radius: all of it up to the middle notch,
    // then what the blend has not taken.
    assert.match(css, new RegExp(`${round}: calc\\(var\\(--corner-radius-scale\\) / 1\\.8 \\* var\\(--corner-keep\\)\\);`), round);
    assert.equal(
      css.match(new RegExp(`\\* var\\(${round}\\)`, "g"))?.length,
      css.match(new RegExp(`\\* var\\(${round}\\) \\+ var\\(--radius-full-[a-z]+\\)`, "g"))?.length,
      `${round}: a radius without a full tier would flatten at the last notch`,
    );
  }
  // The project and branch chips sit on one baseline: the shared .chip hover
  // lift must not move a context chip, and its surface cue is the only change.
  assert.match(styles, /\.context-selector \.picker-chip:hover:where\(:not\(:disabled\)\) \{[^}]*transform:\s*none;/,
    "context chips keep their baseline on hover instead of lifting like a standalone chip");
  assert.match(styles, /\.context-selector \.picker-chip:hover:where\(:not\(:disabled\)\) svg \{ color:\s*var\(--faint\); \}/,
    "a context chip keeps its project or branch glyph ink on hover instead of taking the accent");
  // Controls beside the composer's edge never freeze into a circle of their own.
  assert.match(styles, /\.composer-simple \.composer-rail \.send \{[^}]*border-radius:\s*var\(--radius-round\)/);
  assert.match(styles, /\.composer-simple \.composer-stop-primary \{[^}]*border-radius:\s*var\(--radius-round\)/);
  // The running Send is that same .send: no corner of its own to freeze.
  assert.doesNotMatch(composer, /\.composer-running-send[^{]*\{[^}]*border-radius/);
  // The navigation island takes the corner of the action island it sits beside.
  assert.doesNotMatch(styles, /\.mobile-float-navigation \{ border-radius/);
});

test("shared style behavior is owned by core instead of copied across packages", async () => {
  const [styles, entries] = await Promise.all([
    read("../src/styles.css"),
    readdir(new URL("../../../packages/", import.meta.url), { withFileTypes: true }),
  ]);
  const packageStyles = await Promise.all(entries
    .filter((entry) => entry.isDirectory())
    .map(async (entry) => {
      try {
        return await read(`../../../packages/${entry.name}/widgets/styles.css`);
      } catch {
        return "";
      }
    }));
  const packages = packageStyles.join("\n");

  assert.doesNotMatch(packages, /(^|\n)\s*:root\s*\{/);
  assert.doesNotMatch(packages, /--scroll-affordance:/);
  assert.doesNotMatch(packages, /:is\(\.empty-state,\s*\.set-empty,\s*\.rail-empty/);
  assert.doesNotMatch(packages, /\.view-page|\.module-view(?:-body|-content)?/,
    "packages cannot own or restyle the shared module frame");
  assert.doesNotMatch(packages, /--tt-radius-/);
  assert.doesNotMatch(packages, /:is\(\s*\.audit-(?:note|list),/);
  assert.doesNotMatch(packages, /\.settings-pane-body :is\(/);
  assert.doesNotMatch(packages, /\.dialog-panel > :is\(/);

  assert.equal((styles.match(/--scroll-affordance:/g) ?? []).length, 1);
  assert.match(styles, /\.empty-state--compact,[\s\S]*?\.empty-state--panel\s*\{/);
  assert.match(styles, /\.module-view-content,\s*\.settings-pane-body,[\s\S]*?container:\s*feature-panel\s*\/\s*inline-size/);
  assert.match(styles, /:is\(\s*\.audit-note,[\s\S]*?overflow-wrap:\s*anywhere/);
  assert.match(styles, /\.settings-pane-body :is\(\.provider-card, \.credential-vault-form\)\s*\{\s*min-width:\s*0/);
});

test("mobile Canvas chrome uses the shared tap target", async () => {
  const styles = await read("../src/styles.css");

  assert.match(
    styles,
    /@media \(max-width: 760px\)\s*\{\s*\.widget-canvas-grid[\s\S]*?\.widget-card-more,[\s\S]*?\.widget-resize-handle\s*\{[^}]*width:\s*var\(--tap\)[^}]*height:\s*var\(--tap\)/,
  );
  assert.match(
    styles,
    /@media \(max-width: 760px\)\s*\{\s*\.widget-canvas-grid[\s\S]*?\.widget-menu-trigger\s*\{\s*min-height:\s*var\(--tap\)/,
  );
});

test("tablet-class width is a container-query layout state, not a media pile", async () => {
  const styles = await read("../src/styles.css");

  assert.match(
    styles,
    /\.app-shell\s*\{[^}]*container:\s*app-shell\s*\/\s*inline-size/,
    ".app-shell is the shell container the tablet band queries",
  );
  const bandMin = COMPACT_MAX_WIDTH + 1;
  const band = new RegExp(
    `@container app-shell \\(min-width: ${bandMin}px\\) and \\(max-width: 1400px\\)\\s*\\{`,
  );
  assert.match(styles, band, "the tablet band starts one pixel above the compact seam");
  const bandBlock = styles.slice(styles.search(band));
  const bandBody = bandBlock.slice(0, bandBlock.indexOf("\n}\n") + 3);

  assert.match(
    bandBody,
    /\.railbar:not\(\.railbar-open\):not\(\[data-rail-motion="exiting"\]\)\s*\{[^}]*height:\s*auto/,
    "the idle cluster keys off canonical open state but never interrupts its exit transition",
  );
  assert.doesNotMatch(
    bandBody,
    /:has\(\.rail\)/,
    "the band must not reverse-engineer rail state from .rail DOM presence",
  );
  assert.match(
    bandBody,
    /\.railbar:not\(\.railbar-open\):not\(\[data-rail-motion="exiting"\]\)\s*\{[^}]*max-height:/,
    "the floating cluster is bounded so a long plugin list scrolls, not overflows",
  );
  assert.match(
    bandBody,
    /\.app-shell:not\(:has\(\.railbar-open:not\(\.railbar-dynamic\)\)\):not\(:has\(\.railbar\[data-rail-motion="exiting"\]:not\(\.railbar-dynamic\)\)\)[\s\S]*?padding-inline-end:/,
    "chat surfaces reserve a lane for the affordance so nothing renders beneath it",
  );
});

test("the canvas reserves the idle rail's lane at every desktop width", async () => {
  const styles = await read("../src/styles.css");
  // Several blocks share this query; take the one that owns the rail overlay.
  const desktop = new RegExp(`@media \\(min-width: ${COMPACT_MAX_WIDTH + 1}px\\)\\s*\\{[\\s\\S]*?\\n\\}\\n`, "g");
  const block = [...styles.matchAll(desktop)]
    .map((match) => match[0])
    .find((body) => body.includes(".widget-canvas-grid")) ?? "";

  // The idle rail is `position: absolute` at the shell's inline end from this
  // width up, and it now renders in Canvas as well as Chat. A full-bleed
  // canvas must not put widgets (or the add-widget trigger) underneath it.
  assert.match(
    block,
    /\.railbar\s*\{[^}]*position:\s*absolute[^}]*inset-inline-end:\s*0/s,
    "the idle rail overlays the shell edge on desktop",
  );
  assert.match(
    block,
    /\.app-shell:not\(:has\(\.railbar-open\)\) \.widget-canvas-grid\s*\{[^}]*padding-inline-end:/,
    "the canvas grid reserves the launcher lane",
  );
  assert.match(
    block,
    /\.app-shell:not\(:has\(\.railbar-open\)\) \.widget-menu-trigger\s*\{[^}]*right:/,
    "the add-widget trigger clears the launcher lane",
  );
  assert.match(
    block,
    /\.app-shell:not\(:has\(\.railbar-open\)\) \.widget-menu-single\s*\{[^}]*right:/,
    "the add-widget panel clears the launcher lane",
  );
});
