import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  AgentRuntime,
  ImageGenerationAspect,
  ImageGenerationImage,
  SpaceContext,
  ToolExecutionContext,
} from "@polyth/contracts";
import { imageError, imageErrorCode, type ImageErrorCode } from "./errors.ts";
import { eligibleImageModels, type ImageModelOption, type ImageModelSource } from "./models.ts";
import { askForSetting } from "@polyth/plugins";
import { sameImageModel } from "./settings.ts";
import type { ImageSettingsStore } from "./settingsStore.ts";

export const MAX_INPUT_IMAGES = 4;
export const MAX_INPUT_BYTES = 10 * 1024 * 1024;
export const MAX_IN_FLIGHT_PER_SPACE = 2;
export const GENERATION_TIMEOUT_MS = 180_000;
const DEFAULT_DIRECTORY = [".polyth", "images"] as const;

export interface ImageGenerateInput {
  prompt: string;
  images?: string[];
  aspect?: ImageGenerationAspect;
  path?: string;
}

export interface ImageRuntimeDependencies {
  settings: Pick<ImageSettingsStore, "read">;
  spaceForId(spaceId: string): SpaceContext;
  project(space: SpaceContext, projectId: string): Promise<{ remote?: unknown } | undefined>;
  models: ImageModelSource;
  runtimeFor(projectId: string, cwd: string, harnessId: string): Promise<Pick<AgentRuntime, "generateImage">>;
  now?(): Date;
}

const mimeOf = (data: Uint8Array): string | undefined => {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 12 && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) return "image/webp";
  return undefined;
};
const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** A project-relative path: never absolute, never `..`, no NUL. */
function relativeSegments(value: string, label: string): string[] {
  if (!value || value.includes("\0") || isAbsolute(value) || /^[A-Za-z]:/.test(value)) {
    throw imageError("invalid-input", `${label} must be a path inside the project`);
  }
  const segments = value.split(/[\\/]+/).filter((part) => part && part !== ".");
  if (segments.length === 0 || segments.includes("..")) {
    throw imageError("invalid-input", `${label} must be a path inside the project`);
  }
  return segments;
}

const slugOf = (prompt: string): string =>
  prompt.normalize("NFKD").replace(/[^\x00-\x7f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "") || "image";

/** The file name the agent asked for, without its extension. */
const stemOf = (segments: readonly string[]): string => {
  const last = segments[segments.length - 1]!;
  return basename(last, extname(last)) || "image";
};

const stamp = (date: Date): string => date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "").replace("T", "-");

const boundedMessage = (cause: unknown, fallback: string): string => {
  const message = cause instanceof Error ? cause.message : "";
  const clean = message.replace(/\s+/g, " ").trim().slice(0, 300);
  return clean || fallback;
};

/** Walk `segments` below `root`; every directory must be real (no symlink). */
async function checkDirectories(root: string, segments: readonly string[], create: boolean, mode = 0o700): Promise<string> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw imageError("storage-unavailable", "The image folder is not usable.");
      if (!create) return current;
      // Two generations may create the same folder at once.
      await mkdir(current, { mode }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw imageError("storage-unavailable", "The image folder is not usable.");
      });
      info = await lstat(current);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw imageError("invalid-input", "The image path goes through a link or a file.");
  }
  return current;
}

async function readInputImage(root: string, value: string): Promise<ImageGenerationImage> {
  const segments = relativeSegments(value, "images entry");
  const absolute = resolve(root, ...segments);
  let real: string;
  try {
    real = await realpath(absolute);
  } catch {
    throw imageError("invalid-input", `Input image not found: ${value}`);
  }
  if (!inside(root, real)) throw imageError("invalid-input", "Input images must be inside the project.");
  // One descriptor for the check and the read, so the file that was measured
  // is the file that is sent; the final component may not be a link.
  let handle;
  try {
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw imageError("invalid-input", `Input image not found: ${value}`);
  }
  let data: Uint8Array;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw imageError("invalid-input", `Input image is not a file: ${value}`);
    if (info.size > MAX_INPUT_BYTES) throw imageError("invalid-input", `Input image is larger than 10 MiB: ${value}`);
    data = new Uint8Array(await handle.readFile());
  } finally {
    await handle.close();
  }
  if (data.byteLength > MAX_INPUT_BYTES) throw imageError("invalid-input", `Input image is larger than 10 MiB: ${value}`);
  const mime = mimeOf(data);
  if (!mime) throw imageError("invalid-input", `Input image must be PNG, JPEG or WebP: ${value}`);
  return { mime, data };
}

export class ImageGenerationRuntime {
  readonly #deps: ImageRuntimeDependencies;
  readonly #inFlight = new Map<string, number>();

  constructor(deps: ImageRuntimeDependencies) {
    this.#deps = deps;
  }

  async generate(input: ImageGenerateInput, ctx: ToolExecutionContext): Promise<{ output: string; metadata: Record<string, string> }> {
    if (!ctx.spaceId?.trim()) throw imageError("forbidden", "Image generation requires an active Polyth Space");
    if (!ctx.projectId?.trim()) throw imageError("forbidden", "Image generation requires an active project");
    const space = this.#deps.spaceForId(ctx.spaceId);
    const project = await this.#deps.project(space, ctx.projectId);
    if (!project) throw imageError("forbidden", "the active project is no longer available in this Space");

    const state = this.#deps.settings.read(space);
    if (!state.settings.enabled) throw imageError("forbidden", `Image generation is off. An admin can turn it on in Settings → Images. ${askForSetting("image-generation/enabled", "on")}`);
    const chosen = state.settings.model;
    if (!chosen) throw imageError("unavailable", `No image model is chosen. An admin picks one in Settings → Images. ${askForSetting("image-generation/model", "opencode::google/gemini-2.5-flash-image")}`);
    const eligible = await eligibleImageModels(this.#deps.models);
    const model: ImageModelOption | undefined = eligible.find((item) => sameImageModel(item, chosen));
    if (!model) {
      throw imageError("unavailable", `The chosen image model is not available right now. An admin can pick another in Settings → Images. ${askForSetting("image-generation/model", "opencode::google/gemini-2.5-flash-image")}`);
    }
    if (project.remote) throw imageError("unsupported", "Image generation does not work in remote (SSH) projects yet.");

    if (typeof input.prompt !== "string" || !input.prompt.trim()) throw imageError("invalid-input", "prompt is required");
    const sources = input.images ?? [];
    if (!Array.isArray(sources) || sources.length > MAX_INPUT_IMAGES) {
      throw imageError("invalid-input", `images accepts at most ${MAX_INPUT_IMAGES} files`);
    }
    const root = await realpath(ctx.cwd).catch(() => { throw imageError("unavailable", "The project folder is not available."); });
    const images: ImageGenerationImage[] = [];
    for (const source of sources) {
      if (typeof source !== "string") throw imageError("invalid-input", "images entries must be strings");
      images.push(await readInputImage(root, source));
    }

    // Destination is validated before the paid call and created after it.
    const explicit = input.path !== undefined ? relativeSegments(input.path, "path") : undefined;
    if (explicit && /[\\/]$/.test(input.path!)) throw imageError("invalid-input", "path must name a file, not a folder");
    const directorySegments = explicit ? explicit.slice(0, -1) : [...DEFAULT_DIRECTORY];
    const plannedDirectory = await checkDirectories(root, directorySegments, false);
    if (explicit) {
      // The format is only known afterwards, so every name the result could
      // take must be free: finding the clash after the call would spend the
      // person's money on an image that is then refused.
      const stem = stemOf(explicit);
      for (const extension of new Set(Object.values(EXTENSIONS))) {
        const taken = await lstat(join(plannedDirectory, `${stem}.${extension}`)).then(() => true, () => false);
        if (taken) {
          const rel = [...directorySegments, `${stem}.${extension}`].join("/");
          throw imageError("invalid-input", `A file already exists at ${rel}.`);
        }
      }
    }

    const held = this.#inFlight.get(space.spaceId) ?? 0;
    if (held >= MAX_IN_FLIGHT_PER_SPACE) {
      throw imageError("busy", "Two images are already being generated. Try again when one finishes.");
    }
    this.#inFlight.set(space.spaceId, held + 1);
    try {
      let result;
      try {
        const runtime = await this.#deps.runtimeFor(ctx.projectId, ctx.cwd, model.harnessId);
        if (!runtime.generateImage) throw imageError("unsupported", "The chosen image model cannot generate images.");
        result = await runtime.generateImage({
          model: { providerID: model.providerID, modelID: model.modelID },
          prompt: input.prompt,
          ...(images.length ? { images } : {}),
          ...(input.aspect ? { aspect: input.aspect } : {}),
          timeoutMs: GENERATION_TIMEOUT_MS,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      } catch (cause) {
        throw this.#mapFailure(cause, ctx.signal);
      }
      return await this.#save(input, root, directorySegments, explicit, model, images.length > 0, result);
    } finally {
      const left = (this.#inFlight.get(space.spaceId) ?? 1) - 1;
      if (left > 0) this.#inFlight.set(space.spaceId, left);
      else this.#inFlight.delete(space.spaceId);
    }
  }

  #mapFailure(cause: unknown, signal: AbortSignal | undefined): Error {
    if (signal?.aborted) return imageError("unavailable", "Image generation was cancelled.");
    const code = imageErrorCode(cause);
    if (code === "refused") {
      const detail = boundedMessage(cause, "");
      return imageError("refused", `The provider refused this prompt${detail ? `: ${detail}` : "."}`);
    }
    const known: ImageErrorCode[] = ["unsupported", "forbidden", "invalid-input", "busy"];
    return imageError(known.includes(code as ImageErrorCode) ? code as ImageErrorCode : "unavailable", boundedMessage(cause, "Image generation failed."));
  }

  async #save(
    input: ImageGenerateInput,
    root: string,
    directorySegments: readonly string[],
    explicit: string[] | undefined,
    model: ImageModelOption,
    edited: boolean,
    result: { images: ImageGenerationImage[]; text?: string },
  ) {
    if (!result.images?.length) throw imageError("unavailable", "The provider returned no image.");
    const explicitDirectory = Boolean(explicit);
    // Polyth's own folder stays private; a folder the agent named is project content.
    const directory = await checkDirectories(root, directorySegments, true, explicitDirectory ? 0o755 : 0o700);
    const realDirectory = await realpath(directory);
    if (!inside(root, realDirectory)) throw imageError("invalid-input", "The image path leaves the project.");
    const now = (this.#deps.now?.() ?? new Date());
    const requested = explicit ? stemOf(explicit) : `${slugOf(input.prompt)}-${stamp(now)}`;
    const saved: Array<{ path: string; mime: string; bytes: number }> = [];
    for (const [index, image] of result.images.entries()) {
      const mime = mimeOf(image.data);
      if (!mime) throw imageError("unavailable", "The provider returned an unsupported image format.");
      // The image is already paid for. A name taken since the check before the
      // call (another generation, the agent's own write) gets the next free
      // suffix; the returned path says where it went. Never an overwrite.
      const extension = EXTENSIONS[mime]!;
      const base = `${requested}${index === 0 ? "" : `-${index + 1}`}`;
      let handle;
      let absolute = "";
      for (let attempt = 0; attempt < 50 && !handle; attempt += 1) {
        absolute = join(directory, `${base}${attempt === 0 ? "" : `-${attempt + 1}`}.${extension}`);
        try {
          handle = await open(absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, explicitDirectory ? 0o644 : 0o600);
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw imageError("storage-unavailable", "The image could not be saved.");
        }
      }
      if (!handle) throw imageError("storage-unavailable", "The image could not be saved.");
      try {
        await handle.writeFile(image.data);
      } finally {
        await handle.close();
      }
      saved.push({ path: relative(root, absolute).split(sep).join("/"), mime, bytes: image.data.byteLength });
    }
    const first = saved[0]!;
    const text = typeof result.text === "string" && result.text.trim() ? result.text.trim().slice(0, 2_000) : undefined;
    return {
      output: JSON.stringify({
        images: saved,
        model: `${model.providerID}/${model.modelID}`,
        edited,
        ...(text ? { text } : {}),
        hint: `Show it in your reply with ![short caption](${first.path}).`,
      }),
      metadata: { path: first.path, mime: first.mime, model: `${model.providerID}/${model.modelID}` },
    };
  }
}

