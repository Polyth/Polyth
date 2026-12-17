import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { roleAtLeast } from "@polyth/contracts";
import { imageError, imageErrorCode } from "./errors.ts";
import type { ImageModelOption } from "./models.ts";
import { parseImageSettings, sameImageModel, type ImageSettings } from "./settings.ts";
import type { ImageSettingsState, ImageSettingsStore } from "./settingsStore.ts";

export interface ImageRouteDependencies {
  settings: Pick<ImageSettingsStore, "read" | "save">;
  models(): Promise<ImageModelOption[]>;
}

export interface ImageSnapshot extends ImageSettingsState {
  models: ImageModelOption[];
  canEdit: boolean;
  modelUnavailable?: true;
}

const PUBLIC = new Set(["invalid-input", "forbidden", "conflict"]);
const STATUS: Record<string, number> = { "invalid-input": 400, forbidden: 403, conflict: 409 };

export async function imageSnapshot(deps: ImageRouteDependencies, space: SpaceContext): Promise<ImageSnapshot> {
  const state = deps.settings.read(space);
  const models = await deps.models();
  const saved = state.settings.model;
  const unavailable = saved !== undefined && !models.some((item) => sameImageModel(item, saved));
  return { ...state, models, canEdit: roleAtLeast(space.role, "admin"), ...(unavailable ? { modelUnavailable: true as const } : {}) };
}

export function imageGenerationRoutes(deps: ImageRouteDependencies): RouteHandler {
  const fail = (json: (status: number, body: unknown) => void, cause: unknown, fallback: string) => {
    const code = imageErrorCode(cause);
    if (code && PUBLIC.has(code) && cause instanceof Error) json(STATUS[code]!, { error: code, message: cause.message });
    else json(503, { error: "unavailable", message: fallback });
  };
  return async ({ path, method, body, json, space }) => {
    if (path !== "/api/image-generation/settings") return false;
    if (method === "GET") {
      try {
        json(200, await imageSnapshot(deps, space));
      } catch (cause) {
        fail(json, cause, "Image settings are unavailable");
      }
      return true;
    }
    if (method === "PUT") {
      try {
        if (!roleAtLeast(space.role, "admin")) throw imageError("forbidden", "Only Space admins can change image settings");
        const input = await body();
        const record = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
        const settings: ImageSettings = parseImageSettings(record.settings);
        const current = deps.settings.read(space).settings;
        // The model already saved may be saved again unchanged (so the switch
        // can still be turned off); a different one must be offered right now.
        if (settings.model && !sameImageModel(settings.model, current.model)) {
          const models = await deps.models();
          if (!models.some((item) => sameImageModel(item, settings.model))) {
            throw imageError("invalid-input", "model is not an available image model");
          }
        }
        if (!Number.isSafeInteger(record.expectedRevision)) throw imageError("invalid-input", "expectedRevision must be a non-negative integer");
        deps.settings.save(space, settings, Number(record.expectedRevision));
        json(200, await imageSnapshot(deps, space));
      } catch (cause) {
        fail(json, cause, "Image settings could not be saved");
      }
      return true;
    }
    return false;
  };
}
