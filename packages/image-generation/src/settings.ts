export const IMAGE_GENERATION_PACKAGE_ID = "image-generation";
export const IMAGE_SETTINGS_VERSION = 1;

export interface ImageModelChoice {
  harnessId: string;
  providerID: string;
  modelID: string;
}

export interface ImageSettings {
  enabled: boolean;
  model?: ImageModelChoice;
}

/** Off until an admin turns it on: every call is billed by a provider. */
export const DEFAULT_IMAGE_SETTINGS: Readonly<ImageSettings> = Object.freeze({ enabled: false });

const MAX_ID = 200;

const invalid = (message: string): never => {
  throw Object.assign(new Error(message), { code: "invalid-input" });
};

const record = (value: unknown, label: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid(`${label} must be an object`);
  return value as Record<string, unknown>;
};

const id = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID) {
    return invalid(`${label} must be a non-empty string of at most ${MAX_ID} characters`);
  }
  return value;
};

export function parseImageModelChoice(value: unknown): ImageModelChoice {
  const input = record(value, "model");
  for (const key of Object.keys(input)) {
    if (key !== "harnessId" && key !== "providerID" && key !== "modelID") return invalid(`model has an unknown field: ${key}`);
  }
  return {
    harnessId: id(input.harnessId, "harnessId"),
    providerID: id(input.providerID, "providerID"),
    modelID: id(input.modelID, "modelID"),
  };
}

export function parseImageSettings(value: unknown): ImageSettings {
  const input = record(value, "settings");
  for (const key of Object.keys(input)) {
    if (key !== "enabled" && key !== "model") return invalid(`settings has an unknown field: ${key}`);
  }
  if (typeof input.enabled !== "boolean") return invalid("enabled must be a boolean");
  return {
    enabled: input.enabled,
    ...(input.model !== undefined ? { model: parseImageModelChoice(input.model) } : {}),
  };
}

export const sameImageModel = (a: ImageModelChoice | undefined, b: ImageModelChoice | undefined): boolean =>
  a === b || Boolean(a && b && a.harnessId === b.harnessId && a.providerID === b.providerID && a.modelID === b.modelID);

export function imageSettingsEqual(left: ImageSettings, right: ImageSettings): boolean {
  return left.enabled === right.enabled && sameImageModel(left.model, right.model);
}
