import assert from "node:assert/strict";
import { topLevelParts } from "../src/cssLayers.ts";

/** The top-level block of `css` that holds offset `index`, with its comments and whitespace trimmed. */
function enclosingTopLevel(css: string, index: number): string {
  let offset = 0;
  for (const part of topLevelParts(css)) {
    if (index < offset + part.length) return part.replace(/^(?:\s+|\/\*[\s\S]*?\*\/)*/, "");
    offset += part.length;
  }
  return "";
}

/** True when offset `index` of `css` sits inside a top-level `@layer <layer> { … }` block. */
export function offsetInLayer(css: string, index: number, layer: string): boolean {
  return new RegExp(`^@layer\\s+${layer}\\s*\\{`).test(enclosingTopLevel(css, index));
}

/** True when offset `index` of `css` sits inside a top-level `@layer appearance { … }` block. */
export function offsetInAppearanceLayer(css: string, index: number): boolean {
  return offsetInLayer(css, index, "appearance");
}

/** True when the first match of `pattern` in `css` sits inside a top-level `@layer appearance { … }` block. */
export function inAppearanceLayer(css: string, pattern: RegExp | string): boolean {
  const index = typeof pattern === "string" ? css.indexOf(pattern) : css.search(pattern);
  return index >= 0 && offsetInAppearanceLayer(css, index);
}

/** Assert that the first match of `pattern` exists and lives in the appearance layer. */
export function assertInAppearanceLayer(css: string, pattern: RegExp | string, message?: string): void {
  const index = typeof pattern === "string" ? css.indexOf(pattern) : css.search(pattern);
  assert.ok(index >= 0, `${message ?? "pattern"}: not found`);
  assert.ok(inAppearanceLayer(css, pattern), `${message ?? String(pattern)}: must sit inside an @layer appearance block`);
}
