/** Cascade layers of the window's stylesheets (docs/dev/styles.md, "Cascade
 *  layers"). A normal declaration in a later layer beats every earlier layer
 *  whatever the selectors' specificity, so an override is written in a later
 *  layer instead of with `!important` or a specificity trick. `!important`
 *  runs the other way (an earlier layer's wins), which is why the few rules
 *  that must beat everything (reduced motion, `[hidden]`, an inline style)
 *  keep it and live in `base`.
 *
 *  - `base`: every stylesheet the window draws with, in the order it loads:
 *    the host's own (built into main.css) and every package stylesheet
 *    (attachPackageStyles).
 *  - `appearance`: what repaints a component whatever its own rules say: the
 *    window-wide Appearance settings, Transparency (the glass material,
 *    `body[data-glass]`) and Borderless (`body[data-hide-borders]`, which
 *    clears component borders and keeps the contours that identify a surface;
 *    the controls styles refine it in their own files), and the states every
 *    control shows alike (disabled).
 *  - `looks`: the interface styles of the themes (shellLooks.css) and the
 *    column geometry shellLayout.css restates over them, so the two still
 *    meet by specificity.
 *
 *  An override goes into the layer of the rules it must beat or meet, never
 *  further; a declaration an animation also drives keeps `!important` (an
 *  animation beats every normal declaration).
 *
 *  A whole host file goes into a layer through HOST_CSS_LAYERS; a few rules
 *  of a file go through an explicit `@layer <name> { }` block where they are,
 *  which the build keeps at the top level. Everything else is `base`.
 *
 *  Pure: the build (buildConfig.ts) and the browser both read it. */
export const CSS_LAYERS = ["base", "appearance", "looks"] as const;
export type CssLayer = (typeof CSS_LAYERS)[number];

/** The statement that fixes the order. Repeating it changes nothing, so every
 *  stylesheet that uses a layer starts with it and the order never depends on
 *  which one loads first. */
export const CSS_LAYER_ORDER = `@layer ${CSS_LAYERS.join(", ")};`;

/** Host stylesheets (paths under apps/web/src) built into a layer other than
 *  `base`. */
export const HOST_CSS_LAYERS: Readonly<Record<string, CssLayer>> = {
  "shellLooks.css": "looks",
};

export function hostCssLayer(path: string): CssLayer {
  return HOST_CSS_LAYERS[path] ?? "base";
}

const LEADING_TRIVIA = /^(?:\s+|\/\*[\s\S]*?\*\/)*/;

/** Top-level statements and blocks of a stylesheet, each with the comments and
 *  whitespace before it. Strings, comments and parentheses (an unquoted url())
 *  never end one. */
export function topLevelParts(css: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let paren = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? css.length : end + 1;
    } else if (c === '"' || c === "'") {
      for (i++; i < css.length && css[i] !== c; i++) if (css[i] === "\\") i++;
    } else if (c === "\\") {
      i++;
    } else if (c === "(") {
      paren++;
    } else if (c === ")") {
      if (paren > 0) paren--;
    } else if (paren === 0) {
      if (c === "{") depth++;
      else if (c === "}" && depth > 0 && --depth === 0) {
        parts.push(css.slice(start, i + 1));
        start = i + 1;
      } else if (c === ";" && depth === 0) {
        parts.push(css.slice(start, i + 1));
        start = i + 1;
      }
    }
  }
  if (start < css.length) parts.push(css.slice(start));
  return parts;
}

const EXPLICIT_LAYER = new RegExp(`^@layer\\s+(?:${CSS_LAYERS.join("|")})\\s*\\{`);

/** One stylesheet in `layer`. Leading `@charset`/`@import` stay first, as they
 *  must; the global registrations (`@property`, `@font-face`) stay outside the
 *  layer so no engine has to place them; an explicit `@layer <name> { }` block
 *  stays where it is, at the top level; the rest is wrapped unchanged, in
 *  order, around those blocks. */
export function layerStylesheet(css: string, layer: CssLayer): string {
  const lead: string[] = [];
  const global: string[] = [];
  const body: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.some((p) => p.replace(LEADING_TRIVIA, ""))) body.push(`@layer ${layer} {${run.join("")}\n}\n`);
    else body.push(run.join(""));
    run = [];
  };
  for (const part of topLevelParts(css)) {
    const head = part.replace(LEADING_TRIVIA, "");
    if (/^@(?:charset|import)\b/i.test(head) && global.length === 0 && body.length === 0 && run.every((p) => !p.replace(LEADING_TRIVIA, ""))) lead.push(part);
    else if (/^@(?:property|font-face)\b/i.test(head)) global.push(part);
    else if (EXPLICIT_LAYER.test(head)) { flush(); body.push(`${part}\n`); }
    else run.push(part);
  }
  flush();
  return `${lead.join("")}\n${CSS_LAYER_ORDER}\n${global.join("")}\n${body.join("")}`;
}
