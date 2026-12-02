// The scheme row in Settings → Appearance → Color offers a short list out of
// the bundled schemes. A scheme belongs there only while it stays readable in
// every theme's controls, in light and in dark; the rest wait under "All
// schemes" and are not held to this.
import test from "node:test";
import assert from "node:assert/strict";
import { APPEARANCE_THEME_IDS, APPEARANCE_THEMES } from "../src/appearanceThemes.ts";
import { FEATURED_SCHEME_IDS, PRESET_THEMES, resolveTheme, type ThemeTokens } from "../src/theme.ts";

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
/** WCAG 2 contrast ratio of two opaque colours. */
function contrast(a: string, b: string): number {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter! + 0.05) / (darker! + 0.05);
}

/** What a scheme must hold wherever it is drawn. */
const CHECKS: ReadonlyArray<{ name: string; floor: number; of: (t: ThemeTokens) => number }> = [
  // Body text on the page, a panel and a raised surface: AAA.
  { name: "text", floor: 7, of: (t) => Math.min(contrast(t.text, t.bg), contrast(t.text, t.panel), contrast(t.text, t.elevated)) },
  // Secondary and metadata text on the page and a panel: AA.
  { name: "muted", floor: 4.5, of: (t) => Math.min(contrast(t.muted, t.bg), contrast(t.muted, t.panel)) },
  { name: "faint", floor: 4.5, of: (t) => Math.min(contrast(t.faint, t.bg), contrast(t.faint, t.panel)) },
  // The label on an accent button: AA.
  { name: "accent ink", floor: 4.5, of: (t) => contrast(t.accentInk, t.accent) },
  // The accent and the status colours as shapes on the page: 3:1.
  { name: "accent", floor: 3, of: (t) => contrast(t.accent, t.bg) },
  { name: "status", floor: 3, of: (t) => Math.min(contrast(t.green, t.bg), contrast(t.amber, t.bg), contrast(t.red, t.bg)) },
];

test("the scheme row names bundled schemes, each once, and starts with the default theme's own", () => {
  assert.equal(new Set(FEATURED_SCHEME_IDS).size, FEATURED_SCHEME_IDS.length);
  for (const id of FEATURED_SCHEME_IDS) assert.ok(PRESET_THEMES.some((theme) => theme.id === id), `${id} is not a bundled scheme`);
  // A fresh install is the Polyth theme in the Polyth scheme (settings.ts).
  assert.equal(FEATURED_SCHEME_IDS[0], "fluent");
  // One row at the page's width; more belong under "All schemes".
  assert.ok(FEATURED_SCHEME_IDS.length <= 8);
});

test("every scheme in the row holds its contrast in every theme's controls, light and dark", () => {
  const styles = [...new Set(APPEARANCE_THEME_IDS.map((id) => APPEARANCE_THEMES[id].style))];
  const failures: string[] = [];
  for (const id of FEATURED_SCHEME_IDS) {
    for (const style of styles) {
      for (const appearance of ["dark", "light"] as const) {
        const tokens = resolveTheme(id, appearance, { style }).tokens;
        for (const check of CHECKS) {
          const value = check.of(tokens);
          if (value < check.floor) failures.push(`${id} · ${style} · ${appearance}: ${check.name} ${value.toFixed(2)} < ${check.floor}`);
        }
      }
    }
  }
  assert.deepEqual(failures, []);
});
