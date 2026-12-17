import {
  parseImageModelChoice,
  parseImageSettings,
  type ImageSettings,
} from "./settings.ts";

export interface ImageModelOptionDto {
  harnessId: string;
  providerID: string;
  modelID: string;
  name: string;
  providerName?: string;
}

export interface ImageSettingsSnapshot {
  revision: number;
  settings: ImageSettings;
  models: ImageModelOptionDto[];
  canEdit: boolean;
  /** The saved model is no longer offered by any connected provider. */
  modelUnavailable?: boolean;
}

const invalid = (message: string): never => {
  throw Object.assign(new Error(message), { code: "invalid-input" });
};

export function parseImageSettingsSnapshot(value: unknown): ImageSettingsSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid("image settings response must be an object");
  const input = value as Record<string, unknown>;
  if (!Number.isSafeInteger(input.revision) || Number(input.revision) < 0) return invalid("revision must be a non-negative integer");
  if (!Array.isArray(input.models)) return invalid("models must be an array");
  const models = input.models.map((item): ImageModelOptionDto => {
    const choice = parseImageModelChoice({
      harnessId: (item as Record<string, unknown>)?.harnessId,
      providerID: (item as Record<string, unknown>)?.providerID,
      modelID: (item as Record<string, unknown>)?.modelID,
    });
    const row = item as Record<string, unknown>;
    return {
      ...choice,
      name: typeof row.name === "string" ? row.name : choice.modelID,
      ...(typeof row.providerName === "string" ? { providerName: row.providerName } : {}),
    };
  });
  return {
    revision: Number(input.revision),
    settings: parseImageSettings(input.settings),
    models,
    canEdit: input.canEdit === true,
    ...(input.modelUnavailable === true ? { modelUnavailable: true } : {}),
  };
}
