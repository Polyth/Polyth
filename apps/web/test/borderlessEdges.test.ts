// Borderless appearance (the default) makes every border colour transparent,
// but contours are not borders: every glass surface and shell control keeps
// the theme's one `--contour`, which each style recipe sets to its own stroke.
// Three things must hold for those edges:
//   1. A surface whose own glass paints under the border (the CSS default,
//      border-box) composites a translucent contour over the bright glass, so
//      the same token renders as a lighter hairline than the rail's edge over
//      the page.
//   2. The shell's two chrome columns must keep the same frame: the left rail
//      and the package rail both draw their block edges and their
//      workspace-facing seam, with or without an open package window.
//   3. No style recipe blanks a contour the shared rules keep, and none draws
//      its own stroke in place of the contour.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assertInAppearanceLayer, offsetInAppearanceLayer } from "./appearanceLayer.ts";

const read = (name: string): string => readFileSync(resolve(import.meta.dirname, "../src", name), "utf8");
const css = read("styles.css");
const tokens = read("tokens.css");
const recipes = {
  "liquid-glass": read("liquidGlassTheme.css"),
  fluent: read("fluentTheme.css"),
};

const borderlessRule = (selector: string): string => {
  const start = css.indexOf(`body[data-hide-borders="true"] ${selector} {`);
  assert.ok(start >= 0, `styles.css has no borderless rule for ${selector}`);
  // Borderless wins over the shell by its cascade layer, so it needs no !important.
  assert.ok(offsetInAppearanceLayer(css, start), `the borderless rule for ${selector} sits in the appearance layer`);
  const end = css.indexOf("\n}", start);
  return css.slice(start, end < 0 ? css.length : end);
};

test("the left rail keeps the same frame as the package rail", () => {
  const rule = borderlessRule(".sidebar");
  assert.match(rule, /border-block-color:\s*var\(--contour\)/);
  assert.match(rule, /border-inline-end-color:\s*var\(--contour\)/);
  assert.match(rule, /background-clip:\s*padding-box/);
  // The panel is flush to the window's inline start; framing that edge would
  // draw a line against the viewport and leave a page sliver under the glass.
  // A plain base rule: it has to lose to the colour-clearing Borderless rules.
  const start = css.search(/body\[data-hide-borders="true"\] \.sidebar \{\s*border-inline-start: 0;/);
  assert.ok(start >= 0, "the sidebar's inline-start edge stays off");
  assert.ok(!offsetInAppearanceLayer(css, start), "the inline-start edge rule stays in base");
});

test("the package rail keeps its frame with and without an open window", () => {
  const rule = borderlessRule(".railbar");
  assert.match(rule, /border-block-color:\s*var\(--contour\)/);
  assert.match(rule, /border-inline-start-color:\s*var\(--contour\)/);
  assert.match(rule, /background-clip:\s*padding-box/);
  // The host rule must not be nested inside a `:has(> .rail-dynamic)` scope:
  // the idle rail would then lose the frame the open rail keeps and the two
  // chrome columns would stop matching. (The window's own rule, which targets
  // `> .rail-dynamic` inside the host, is a different selector.)
  assert.doesNotMatch(
    css,
    /body\[data-hide-borders="true"\] \.railbar:has\([^)]*\)\s*\{/,
    "the railbar's borderless frame applies in every rail state",
  );
});

test("the composer's outline composites over the workspace, not its own glass", () => {
  const rule = borderlessRule(".composer-card");
  assert.match(rule, /border-color:\s*var\(--contour\)/);
  assert.match(rule, /background-clip:\s*padding-box/);
});

test("the contour is resolved on the root, so hiding borders cannot thin it", () => {
  // Hide interface borders clears --border/--border-soft on body; a contour
  // derived there would turn transparent with them.
  assert.match(tokens, /:root[^{]*\{[^}]*--contour:\s*color-mix\(/s);
  assert.match(tokens, /--material-glass-border:\s*var\(--contour\);/);
  for (const [style, recipe] of Object.entries(recipes)) {
    assert.match(recipe, /--contour:\s*var\(--[a-z-]+\);/, `${style} names its own contour`);
    assert.match(recipe, /--material-glass-border:\s*var\(--contour\);/, `${style} glass draws its contour`);
  }
});

test("shell controls and floating surfaces keep the contour without borders", () => {
  const start = css.indexOf('body[data-hide-borders="true"] :is(\n  .ui-popover');
  assert.ok(start >= 0, "styles.css restores the contour on glass surfaces and shell controls");
  assert.ok(offsetInAppearanceLayer(css, start), "the contour restore sits in the appearance layer");
  const rule = css.slice(start, css.indexOf("\n}", start));
  for (const selector of [
    ".ui-popover", ".menu-popup", ".dialog-panel", ".sidebar-sessions-peek", ".header .ui-icon-btn",
    ".workspace-mode-switch", ".view-switcher-pill", ".desktop-session-status-trigger",
  ]) {
    assert.ok(rule.includes(selector), `${selector} keeps the contour`);
  }
  assert.match(rule, /border-color:\s*var\(--contour\)/);
});

test("style recipes draw the composer on the contour", () => {
  for (const [style, recipe] of Object.entries(recipes)) {
    const rest = recipe.match(new RegExp(`html\\[data-theme-style="${style}"\\] \\.composer-card \\{[^}]*\\}`));
    assert.ok(rest, `${style} styles the composer`);
    assert.match(rest[0], /border-color:\s*var\(--contour\);/, `${style} composer rests on the contour`);
    // A ring in the box shadow would draw a second, thinner line of another colour.
    assert.doesNotMatch(rest[0], /0 0 0 0\.5px/, `${style} composer draws no extra ring`);
    assert.doesNotMatch(
      recipe,
      /body\[data-hide-borders="true"\][^{]*\.composer-card[^{]*\{\s*border-color:\s*transparent/,
      `${style} keeps the composer's contour without borders`,
    );
  }
});

test("running rings are activity signals, so hiding borders keeps them", () => {
  // Their whole mark is a border: without these exceptions the default look
  // showed running chats (and running subagents) with an empty state slot.
  const row = borderlessRule(".session-lead-spinner");
  assert.match(row, /border-top-color:\s*currentColor/);
  const phone = readFileSync(resolve(import.meta.dirname, "../src/components/mobile/MobileNavigator.css"), "utf8");
  assert.match(phone, /body\[data-hide-borders="true"\] \.mobile-nav-running-ring \{[^}]*border-top-color:\s*var\(--accent\)/);
  assertInAppearanceLayer(phone, 'body[data-hide-borders="true"] .mobile-nav-running-ring {', "the phone running ring sits in the appearance layer");
});

test("Faint lines keep every contour, the composer's included, mixed almost into its surface", () => {
  // One share for every theme, resolved on the root after a style recipe
  // replaced --contour.
  assert.match(tokens, /--panel-line-faint:\s*0\.2;/);
  assert.match(tokens, /--panel-line-ink:\s*1;/);
  assert.match(tokens, /--contour-faint:\s*color-mix\(in srgb, var\(--contour\) calc\(100% \* var\(--panel-line-faint\)\), transparent\);/);
  assert.match(css, /body\[data-panel-lines="faint"\] \{\s*--contour:\s*var\(--contour-faint\);\s*--panel-line-ink:\s*var\(--panel-line-faint\);\s*--composer-shadow:\s*var\(--shadow-sm\);\s*\}/);
  // That one body rule is all: no surface, the composer included, is exempt.
  assert.equal(css.split('data-panel-lines="faint"').length - 1, 1);
  // No recipe sets --contour on body, where it would outrank the faint one.
  for (const [style, recipe] of Object.entries(recipes)) {
    assert.equal(/body[^{]*\{[^}]*--contour:/.test(recipe), false, `${style} sets --contour on body`);
    // Menus, popovers, help tags and dialogs keep the contour, not the
    // recipe's own stroke, so Faint thins them too.
    assert.match(
      recipe,
      /body\[data-hide-borders="true"\] :is\(\.ui-popover, \.picker-pop, \.menu-popup, \.ui-tooltip, \.dialog-panel\) \{\s*border-color:\s*var\(--contour\);/,
      `${style} keeps the contour on floating surfaces`,
    );
  }
});

test("Faint lines reach the lines a theme draws without the contour", () => {
  // Paper and Monolith draw every rule and edge from these tokens.
  const looks = read("shellLooks.css");
  for (const token of ["--look-line", "--look-float-edge", "--look-edge"]) {
    const declarations = [...looks.matchAll(new RegExp(`\\s${token}:\\s*color-mix\\([^;]*;`, "g"))].map((m) => m[0]);
    assert.ok(declarations.length > 0, `shellLooks.css mixes ${token}`);
    for (const d of declarations) assert.match(d, /calc\(\d+% \* var\(--panel-line-ink\)\)/, `${token} follows --panel-line-ink: ${d}`);
  }
  // Liquid Glass's rim is composed on body, where Faint sets the share, and
  // the glass highlight follows it there.
  const glass = recipes["liquid-glass"];
  const rim = /html\[data-theme-style="liquid-glass"\] body \{([^}]*)\}/.exec(glass);
  assert.ok(rim, "the rim is composed on body");
  const rimBody = rim[1] ?? "";
  assert.equal((rimBody.match(/var\(--panel-line-ink\)/g) ?? []).length, 2);
  assert.match(rimBody, /--material-glass-highlight:\s*var\(--lg-rim\);/);
  assert.equal(/html\[[^{]*\{[^}]*--lg-rim:/.test(glass.replace(rim[0], "")), false, "no rim is set on the root");
});

test("Faint lines drop the composer to the style's small shadow", () => {
  assert.match(tokens, /--composer-shadow:\s*var\(--shadow-md\);/);
  // Every composer card shadow, shared or a style's, reads the token.
  for (const [name, sheet] of Object.entries({ "styles.css": css, ...recipes })) {
    for (const [, selector = "", body = ""] of sheet.matchAll(/([^{}]*\.composer-card[^{}]*)\{([^}]*)\}/g)) {
      const shadow = /box-shadow:\s*([^;]*);/.exec(body)?.[1];
      if (!shadow || !/--shadow-/.test(shadow)) continue;
      assert.match(shadow, /var\(--composer-shadow\)/, `${name} ${selector.trim()} draws its own shadow`);
    }
  }
});
