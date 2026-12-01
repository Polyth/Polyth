import type { SpaceStorage } from "@polyth/contracts";
import { readFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicWrite } from "@polyth/plugins";
import {
  DEFAULT_EXPLAIN_PROMPT,
  DEFAULT_FIX_PROMPT,
  defaultInlineAiSettings,
  type InlineAiSettings,
} from "./inlineAiShared.ts";

export {
  DEFAULT_EXPLAIN_PROMPT,
  DEFAULT_FIX_PROMPT,
  MAX_INLINE_AI_SELECTION_CHARS,
  defaultInlineAiSettings,
  substituteInlineAiPrompt,
  parseModelOverride,
  type InlineAiAction,
  type InlineAiSettings,
} from "./inlineAiShared.ts";

export const INLINE_AI_SETTINGS_FILE = "files/inline-ai-settings.json";

function settingsPath(storage: SpaceStorage): string {
  return storage.path(INLINE_AI_SETTINGS_FILE);
}

export async function loadInlineAiSettings(storage: SpaceStorage): Promise<InlineAiSettings> {
  try {
    const raw = await readFile(settingsPath(storage), "utf8");
    const parsed = JSON.parse(raw) as Partial<InlineAiSettings>;
    return {
      explainPrompt: typeof parsed.explainPrompt === "string" && parsed.explainPrompt.trim()
        ? parsed.explainPrompt
        : DEFAULT_EXPLAIN_PROMPT,
      fixPrompt: typeof parsed.fixPrompt === "string" && parsed.fixPrompt.trim()
        ? parsed.fixPrompt
        : DEFAULT_FIX_PROMPT,
      ...(typeof parsed.modelOverride === "string" ? { modelOverride: parsed.modelOverride } : {}),
      revision: Number.isSafeInteger(parsed.revision) && parsed.revision! > 0 ? parsed.revision! : 0,
    };
  } catch {
    return { ...defaultInlineAiSettings(), revision: 0 };
  }
}

const writes = new Map<string, Promise<unknown>>();

/** One save of a settings file at a time, so two cannot pass the same revision
 *  check or drop each other's field. A stale `expectedRevision` writes nothing. */
export function saveInlineAiSettings(
  storage: SpaceStorage,
  input: Partial<InlineAiSettings>,
  expectedRevision?: number,
): Promise<InlineAiSettings> {
  const path = settingsPath(storage);
  const run = () => writeInlineAiSettings(storage, path, input, expectedRevision);
  const result = (writes.get(path) ?? Promise.resolve()).then(run, run);
  const tail = result.catch(() => undefined);
  writes.set(path, tail);
  void tail.then(() => { if (writes.get(path) === tail) writes.delete(path); });
  return result;
}

async function writeInlineAiSettings(
  storage: SpaceStorage,
  path: string,
  input: Partial<InlineAiSettings>,
  expectedRevision: number | undefined,
): Promise<InlineAiSettings> {
  const current = await loadInlineAiSettings(storage);
  const revision = current.revision ?? 0;
  if (expectedRevision !== undefined && expectedRevision !== revision) {
    throw Object.assign(new Error("inline AI settings changed; refresh and retry"), { code: "conflict" });
  }
  const next: InlineAiSettings = {
    explainPrompt: typeof input.explainPrompt === "string" && input.explainPrompt.trim()
      ? input.explainPrompt
      : current.explainPrompt,
    fixPrompt: typeof input.fixPrompt === "string" && input.fixPrompt.trim()
      ? input.fixPrompt
      : current.fixPrompt,
    ...(input.modelOverride === ""
      ? {}
      : typeof input.modelOverride === "string"
        ? { modelOverride: input.modelOverride }
        : current.modelOverride !== undefined
          ? { modelOverride: current.modelOverride }
          : {}),
    revision: revision + 1,
  };
  await mkdir(dirname(path), { recursive: true });
  await atomicWrite(path, JSON.stringify(next, null, 2));
  return next;
}
