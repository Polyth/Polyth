import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { browserBuildOptions, hostCssPlugin } from "../buildConfig.ts";
import { CSS_LAYERS, CSS_LAYER_ORDER, HOST_CSS_LAYERS, layerStylesheet, topLevelParts } from "../src/cssLayers.ts";

const head = (part: string) => part.replace(/^(?:\s+|\/\*[\s\S]*?\*\/)*/, "");

test("a stylesheet is wrapped in its layer, imports first and registrations outside", () => {
  const css = [
    "/* header */",
    '@import "./tokens.css";',
    "@property --x { syntax: '<length>'; inherits: false; initial-value: 0px; }",
    ".a { color: red; }",
    "@font-face { font-family: F; src: url(f.woff2); }",
    "@keyframes k { from { opacity: 0 } }",
    "@media (width < 600px) { .a { color: blue; } }",
  ].join("\n");
  const out = layerStylesheet(css, "looks");
  const parts = topLevelParts(out).map(head).filter(Boolean);
  assert.match(parts[0]!, /^@import "\.\/tokens\.css";/);
  assert.equal(parts[1], CSS_LAYER_ORDER);
  assert.match(parts[2]!, /^@property --x/);
  assert.match(parts[3]!, /^@font-face/);
  assert.match(parts[4]!, /^@layer looks \{/);
  assert.equal(parts.length, 5);
  for (const kept of [".a { color: red; }", "@keyframes k", "@media (width < 600px)"]) assert.ok(parts[4]!.includes(kept), kept);
});

test("an explicit layer block stays at the top level, in order, between wrapped runs", () => {
  const out = layerStylesheet(".a { color: red; }\n@layer appearance {\n.b { color: blue; }\n}\n.c { color: green; }", "base");
  const parts = topLevelParts(out).map(head).filter(Boolean);
  assert.equal(parts[0], CSS_LAYER_ORDER);
  assert.match(parts[1]!, /^@layer base \{\.a \{ color: red; \}/);
  assert.match(parts[2]!, /^@layer appearance \{\n\.b \{ color: blue; \}\n\}/);
  assert.match(parts[3]!, /^@layer base \{\n\.c \{ color: green; \}/);
  assert.equal(parts.length, 4);
});

test("strings, comments and url() never split a rule", () => {
  const css = `.a { content: "};{"; background: url(data:image/svg+xml;utf8,x); } /* } ; { */ .b { color: red; }`;
  assert.deepEqual(topLevelParts(css).map((p) => p.trim()), [
    `.a { content: "};{"; background: url(data:image/svg+xml;utf8,x); }`,
    "/* } ; { */ .b { color: red; }",
  ]);
});

test("the layer map names only real layers, and the order puts looks last", () => {
  for (const layer of Object.values(HOST_CSS_LAYERS)) assert.ok(CSS_LAYERS.includes(layer), layer);
  assert.equal(CSS_LAYERS[0], "base");
  assert.equal(CSS_LAYERS.at(-1), "looks");
});

test("no rule of the built window CSS sits outside the cascade layers", async () => {
  const css = (await build({
    ...browserBuildOptions,
    entryPoints: [fileURLToPath(new URL("../src/main.tsx", import.meta.url))],
    outdir: "/tmp/opencode/css-layers",
    write: false, sourcemap: false, minify: false, logLevel: "silent",
    plugins: [hostCssPlugin],
  })).outputFiles.find((file) => file.path.endsWith("/main.css"))!.text;
  const stray = topLevelParts(css).map(head)
    .filter((part) => part && !/^@(?:layer|import|charset|property|font-face)\b/.test(part));
  assert.deepEqual(stray.map((part) => part.slice(0, 80)), []);
  const layersUsed = new Set([...css.matchAll(/@layer ([a-z-]+) \{/g)].map((m) => m[1]));
  assert.deepEqual([...layersUsed].sort(), [...CSS_LAYERS].sort());
});
