// What the tests of the settings pages share: every page, of the server and of
// the packages, and values each setting must take. SETTINGS_PAGE names the
// only ones to look at, such as `git,chat`.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@polyth/contracts";
import type { SettingsArea, SettingsField } from "@polyth/plugins";
import { coreSettingsAreas } from "../src/settingsTree/core.ts";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
export const packageIds = readdirSync(join(root, "packages")).filter((id) => existsSync(join(root, "packages", id, "package.json")));
export const pageOf = (id: string): string => join(root, "packages", id, "src/settingsPage.ts");

const only = process.env.SETTINGS_PAGE?.split(",");
const wanted = ([id]: readonly [id: string, ...unknown[]]): boolean => !only || only.includes(id);
export const settingsPages: Array<[id: string, area: SettingsArea]> = [
  ...Object.entries(coreSettingsAreas).filter(wanted),
  ...await Promise.all(packageIds.filter((id) => wanted([id]) && existsSync(pageOf(id)))
    .map(async (id): Promise<[string, SettingsArea]> => [id, (await import(pageOf(id)) as { settingsPage: SettingsArea }).settingsPage])),
];

/** Values a setting must take. */
export function valuesOf({ type, options, sets, min, max, example, default: usual }: SettingsField): JsonValue[] {
  const all = ((): JsonValue[] => {
    switch (type) {
      case "switch": return [true, false];
      case "choice": return Array.isArray(options) ? [...options] : Object.keys(options ?? sets ?? {});
      case "number": return [min, max].filter((value) => value !== undefined);
      case "list": {
        const [entry = example!] = Array.isArray(options) ? options : Object.keys(options ?? {}).map((one) => typeof example === "number" ? Number(one) : one);
        return min ? [[entry]] : [[entry], []];
      }
      case "model": return [{ providerID: "opencode", modelID: "fast" }];
      case "time": return ["00:00", "23:59"];
      default: return [example ?? "Test"];
    }
  })();
  return usual === null ? [...all, null] : all;
}
