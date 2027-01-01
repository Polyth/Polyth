import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ImageGenerationRequest, ImageGenerationResult, SpaceContext, ToolExecutionContext } from "@polyth/contracts";
import { ImageGenerationRuntime } from "../src/runtime.ts";
import type { ImageSettings } from "../src/settings.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1]);
const model = { harnessId: "h", providerID: "p", modelID: "m" };

interface Options {
  settings?: ImageSettings;
  eligible?: boolean;
  remote?: boolean;
  project?: boolean;
  generate?: (request: ImageGenerationRequest) => Promise<ImageGenerationResult>;
}

function setup(options: Options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "polyth-image-rt-"));
  const calls: ImageGenerationRequest[] = [];
  const runtimes: string[] = [];
  const runtime = new ImageGenerationRuntime({
    settings: { read: () => ({ revision: 1, settings: options.settings ?? { enabled: true, model } }) },
    spaceForId: (spaceId) => ({ spaceId, spaceSlug: spaceId, userId: "u", role: "owner", deployment: "local-trusted", storageDir: "/x" }) as SpaceContext,
    project: async (_space, projectId) => options.project === false || projectId !== "p1" ? undefined : { ...(options.remote ? { remote: { host: "x" } } : {}) },
    models: {
      catalog: async () => options.eligible === false ? [] : [{ harnessId: "h", providerID: "p", modelID: "m", name: "M", capabilities: ["output:image"] }],
      runtime: async () => ({ canGenerateImage: () => true }),
    },
    runtimeFor: async (_projectId, _cwd, harnessId) => {
      runtimes.push(harnessId);
      return {
        async generateImage(request) {
          calls.push(request);
          return options.generate ? options.generate(request) : { images: [{ mime: "image/png", data: PNG }], providerID: "p", modelID: "m", latencyMs: 1 };
        },
      };
    },
    now: () => new Date("2026-01-02T03:04:05.678Z"),
  });
  const ctx = (extra: Partial<ToolExecutionContext> = {}): ToolExecutionContext => ({ sessionId: "s", projectId: "p1", cwd, spaceId: "space-a", ...extra });
  return { cwd, runtime, calls, runtimes, ctx, clean: () => rmSync(cwd, { recursive: true, force: true }) };
}

const rejects = async (promise: Promise<unknown>, code: string, message?: RegExp | string) => {
  await assert.rejects(promise, (cause: any) => {
    assert.equal(cause.code, code);
    if (typeof message === "string") assert.equal(cause.message, message);
    else if (message) assert.match(cause.message, message);
    return true;
  });
};

test("pre-checks fail before any paid call", async () => {
  const cases: Array<[string, Options, Partial<ToolExecutionContext>, string, string | RegExp]> = [
    ["off", { settings: { enabled: false, model } }, {}, "forbidden", 'Image generation is off. An admin can turn it on in Settings → Images. Ask the person to allow it: polyth_settings {"action":"set","path":"image-generation/enabled","value":"on"}.'],
    ["no model", { settings: { enabled: true } }, {}, "unavailable", 'No image model is chosen. An admin picks one in Settings → Images. Ask the person to allow it: polyth_settings {"action":"set","path":"image-generation/model","value":"opencode::google/gemini-2.5-flash-image"}.'],
    ["unavailable", { eligible: false }, {}, "unavailable", 'The chosen image model is not available right now. An admin can pick another in Settings → Images. Ask the person to allow it: polyth_settings {"action":"set","path":"image-generation/model","value":"opencode::google/gemini-2.5-flash-image"}.'],
    ["remote", { remote: true }, {}, "unsupported", "Image generation does not work in remote (SSH) projects yet."],
    ["no space", {}, { spaceId: undefined as never }, "forbidden", /Space/],
    ["foreign project", {}, { projectId: "other" }, "forbidden", /no longer available/],
  ];
  for (const [name, options, extra, code, message] of cases) {
    const t = setup(options);
    try {
      await rejects(t.runtime.generate({ prompt: "x" }, t.ctx(extra)), code, message);
      assert.equal(t.calls.length, 0, name);
      assert.equal(t.runtimes.length, 0, name);
    } finally { t.clean(); }
  }
});

test("input images: traversal, absolute, symlink escape, oversize, non-image, count", async () => {
  const t = setup();
  const outside = mkdtempSync(join(tmpdir(), "polyth-image-out-"));
  try {
    writeFileSync(join(outside, "secret.png"), PNG);
    symlinkSync(join(outside, "secret.png"), join(t.cwd, "link.png"));
    symlinkSync(outside, join(t.cwd, "linkdir"));
    writeFileSync(join(t.cwd, "big.png"), Buffer.concat([Buffer.from(PNG), Buffer.alloc(10 * 1024 * 1024)]));
    writeFileSync(join(t.cwd, "note.png"), "hello world");
    mkdirSync(join(t.cwd, "dir"));
    for (const images of [["../x.png"], ["a/../../x.png"], [join(outside, "secret.png")], ["link.png"], ["linkdir/secret.png"], ["big.png"], ["note.png"], ["dir"], ["missing.png"], ["a", "b", "c", "d", "e"]]) {
      await rejects(t.runtime.generate({ prompt: "x", images }, t.ctx()), "invalid-input");
    }
    assert.equal(t.calls.length, 0);
  } finally { t.clean(); rmSync(outside, { recursive: true, force: true }); }
});

test("edit passes bytes and mime sniffed from the file, not the name", async () => {
  const t = setup();
  try {
    writeFileSync(join(t.cwd, "a.dat"), JPEG);
    writeFileSync(join(t.cwd, "b.png"), WEBP);
    const result = await t.runtime.generate({ prompt: "edit", images: ["a.dat", "b.png"], aspect: "portrait" }, t.ctx());
    assert.equal(t.calls.length, 1);
    assert.deepEqual(t.calls[0]!.images!.map((image) => image.mime), ["image/jpeg", "image/webp"]);
    assert.equal(t.calls[0]!.aspect, "portrait");
    assert.equal(JSON.parse(result.output).edited, true);
  } finally { t.clean(); }
});

test("the default file name is a dash slug of the prompt, fast on long punctuation runs", async () => {
  const t = setup();
  try {
    const long = await t.runtime.generate({ prompt: `--${"-".repeat(100_000)}Fox!${"-".repeat(100_000)}` }, t.ctx());
    assert.equal(JSON.parse(long.output).images[0].path, ".polyth/images/fox-20260102-030405.png");
    const cut = await t.runtime.generate({ prompt: "abcdefghij abcdefghij abcdefghij abcdef, tail" }, t.ctx());
    assert.equal(JSON.parse(cut.output).images[0].path, ".polyth/images/abcdefghij-abcdefghij-abcdefghij-abcdef-20260102-030405.png");
  } finally { t.clean(); }
});

test("default save path, mode, output shape and one call with timeout and signal", async () => {
  const t = setup();
  try {
    const controller = new AbortController();
    const result = await t.runtime.generate({ prompt: "A Red Fox, in the snow!" }, t.ctx({ signal: controller.signal }));
    assert.equal(t.calls.length, 1);
    assert.deepEqual(t.runtimes, ["h"]);
    assert.deepEqual(t.calls[0]!.model, { providerID: "p", modelID: "m" });
    assert.equal(t.calls[0]!.timeoutMs, 180_000);
    assert.equal(t.calls[0]!.signal, controller.signal);
    const out = JSON.parse(result.output);
    assert.equal(out.images[0].path, ".polyth/images/a-red-fox-in-the-snow-20260102-030405.png");
    assert.equal(out.images[0].mime, "image/png");
    assert.equal(out.images[0].bytes, PNG.length);
    assert.equal(out.model, "p/m");
    assert.equal(out.edited, false);
    assert.equal(out.hint, `Show it in your reply with ![short caption](${out.images[0].path}).`);
    assert.deepEqual(result.metadata, { path: out.images[0].path, mime: "image/png", model: "p/m" });
    const file = join(t.cwd, out.images[0].path);
    assert.deepEqual(new Uint8Array(readFileSync(file)), PNG);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { t.clean(); }
});

test("explicit path: parents created, extension follows the real format, extra images numbered, 0644", async () => {
  const t = setup({ generate: async () => ({ images: [{ mime: "image/png", data: JPEG }, { mime: "image/webp", data: WEBP }, { mime: "image/png", data: PNG }], text: " nice ", providerID: "p", modelID: "m", latencyMs: 1 }) });
  try {
    const result = await t.runtime.generate({ prompt: "x", path: "public/img/hero.png" }, t.ctx());
    const out = JSON.parse(result.output);
    assert.deepEqual(out.images.map((item: any) => item.path), ["public/img/hero.jpg", "public/img/hero-2.webp", "public/img/hero-3.png"]);
    assert.deepEqual(out.images.map((item: any) => item.mime), ["image/jpeg", "image/webp", "image/png"]);
    assert.equal(out.text, "nice");
    assert.equal(statSync(join(t.cwd, "public/img/hero.jpg")).mode & 0o777, 0o644);
  } finally { t.clean(); }
});

test("explicit path guards: traversal, absolute, symlinked parent, folder-like", async () => {
  const t = setup();
  const outside = mkdtempSync(join(tmpdir(), "polyth-image-out-"));
  try {
    symlinkSync(outside, join(t.cwd, "linkdir"));
    for (const path of ["../x.png", "a/../../x.png", join(outside, "x.png"), "linkdir/x.png", "public/"]) {
      await rejects(t.runtime.generate({ prompt: "x", path }, t.ctx()), "invalid-input");
    }
    assert.equal(t.calls.length, 0);
    assert.deepEqual(readdirSync(outside), []);
  } finally { t.clean(); rmSync(outside, { recursive: true, force: true }); }
});

test("an existing file is never overwritten", async () => {
  const t = setup();
  try {
    writeFileSync(join(t.cwd, "hero.png"), "original");
    await rejects(t.runtime.generate({ prompt: "x", path: "hero.png" }, t.ctx()), "invalid-input", "A file already exists at hero.png.");
    assert.equal(readFileSync(join(t.cwd, "hero.png"), "utf8"), "original");
    assert.equal(existsSync(join(t.cwd, ".polyth")), false);
    // Refused before the provider is asked: the clash must not cost a generation.
    assert.equal(t.calls.length, 0);
    // The result's format is unknown beforehand, so any name it could take counts.
    writeFileSync(join(t.cwd, "logo.webp"), "original");
    await rejects(t.runtime.generate({ prompt: "x", path: "logo.png" }, t.ctx()), "invalid-input", "A file already exists at logo.webp.");
    assert.equal(t.calls.length, 0);
  } finally { t.clean(); }
});

test("a name taken while the provider worked keeps the paid image under the next free name", async () => {
  let cwd = "";
  const t = setup({
    generate: async () => {
      writeFileSync(join(cwd, "hero.png"), "written meanwhile");
      return { images: [{ mime: "image/png", data: PNG }], providerID: "p", modelID: "m", latencyMs: 1 };
    },
  });
  cwd = t.cwd;
  try {
    const result = await t.runtime.generate({ prompt: "x", path: "hero.png" }, t.ctx());
    assert.equal(JSON.parse(result.output).images[0].path, "hero-2.png");
    assert.equal(readFileSync(join(t.cwd, "hero.png"), "utf8"), "written meanwhile");
    assert.deepEqual([...readFileSync(join(t.cwd, "hero-2.png"))], [...PNG]);
  } finally { t.clean(); }
});

test("bytes that are not an image are not saved, whatever type the runtime claims", async () => {
  const t = setup({ generate: async () => ({ images: [{ mime: "image/png", data: new Uint8Array([60, 115, 118, 103]) }], providerID: "p", modelID: "m", latencyMs: 1 }) });
  try {
    await rejects(t.runtime.generate({ prompt: "x" }, t.ctx()), "unavailable", "The provider returned an unsupported image format.");
    assert.equal(existsSync(join(t.cwd, ".polyth", "images")) ? readdirSync(join(t.cwd, ".polyth", "images")).length : 0, 0);
  } finally { t.clean(); }
});

test("a refusal and other provider failures are mapped without leaking details; never retried", async () => {
  const refused = setup({ generate: async () => { throw Object.assign(new Error("blocked by policy\nstack at x"), { code: "refused" }); } });
  try {
    await rejects(refused.runtime.generate({ prompt: "x" }, refused.ctx()), "refused", /^The provider refused this prompt/);
    assert.equal(refused.calls.length, 1);
  } finally { refused.clean(); }
  const failing = setup({ generate: async () => { throw new Error("x".repeat(1000)); } });
  try {
    await assert.rejects(failing.runtime.generate({ prompt: "x" }, failing.ctx()), (cause: any) => {
      assert.equal(cause.code, "unavailable");
      assert.ok(cause.message.length <= 300);
      return true;
    });
    assert.equal(failing.calls.length, 1);
  } finally { failing.clean(); }
});

test("at most two generations in flight per Space; a third is busy and the slot frees afterwards", async () => {
  const releases: Array<() => void> = [];
  const t = setup({ generate: () => new Promise((resolve) => releases.push(() => resolve({ images: [{ mime: "image/png", data: PNG }], providerID: "p", modelID: "m", latencyMs: 1 }))) });
  try {
    const first = t.runtime.generate({ prompt: "one" }, t.ctx());
    const second = t.runtime.generate({ prompt: "two" }, t.ctx());
    while (releases.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    await rejects(t.runtime.generate({ prompt: "three" }, t.ctx()), "busy", "Two images are already being generated. Try again when one finishes.");
    // another Space is not affected
    const other = t.runtime.generate({ prompt: "other" }, t.ctx({ spaceId: "space-b" }));
    while (releases.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    releases.forEach((release) => release());
    await Promise.all([first, second, other]);
    const again = t.runtime.generate({ prompt: "four" }, t.ctx());
    while (releases.length < 4) await new Promise((resolve) => setTimeout(resolve, 5));
    releases[3]!();
    await again;
    assert.equal(t.calls.length, 4);
  } finally { t.clean(); }
});
