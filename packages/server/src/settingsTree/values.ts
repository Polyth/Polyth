// One setting's value: where it stands in its document, what it may be, and
// what a model meant by the words it wrote.
import { isDeepStrictEqual } from "node:util";
import { settingsModelText, type JsonValue } from "@polyth/contracts";
import type { SettingsField } from "@polyth/plugins";

export type Values = Record<string, JsonValue>;

export const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });
export const forbidden = (message: string): Error => Object.assign(new Error(message), { code: "forbidden" });

export const isValues = (value: unknown): value is Values =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A place is names with slashes between; an id in it is encoded to stay one name. */
const namesIn = (at: string): string[] => at.split("/").filter(Boolean).map(decodeURIComponent);

/** What the values themselves have by this name: an entry may be called `__proto__`. */
const own = (values: Values, name: string): JsonValue | undefined => Object.hasOwn(values, name) ? values[name] : undefined;

/** The value at a place. In a list, `id=x` is the entry whose `id` is x. */
export const valueAt = (from: unknown, at = ""): JsonValue | undefined => namesIn(at).reduce<unknown>((node, name) => {
  if (!Array.isArray(node)) return isValues(node) ? own(node, name) : undefined;
  const [key, id] = name.split("=") as [string, string | undefined];
  return node.find((entry) => isValues(entry) && String(entry[key]) === id);
}, from) as JsonValue | undefined;

/** Puts a value there, making what is missing on the way. */
export function setAt(into: Values, at: string, value: JsonValue): void {
  const names = namesIn(at);
  const last = names.pop()!;
  const parent = names.reduce<Values>((node, name) => {
    const next = own(node, name);
    return isValues(next) ? next : (node[name] = {});
  }, into);
  parent[last] = value;
}

const clock = (minute: number): string => [Math.floor(minute / 60), minute % 60].map((part) => String(part).padStart(2, "0")).join(":");
const minuteOf = (time: string): number => time.split(":").reduce((minutes, part) => minutes * 60 + Number(part), 0);

/** What a setting is now; nothing when the document does not say. */
export function valueOf({ type, sets, at }: SettingsField, name: string, values: unknown): JsonValue | undefined {
  if (!sets) {
    const value = valueAt(values, at ?? name);
    return type === "time" && typeof value === "number" ? clock(value) : value;
  }
  const is = ([place, value]: [string, JsonValue]): boolean => isDeepStrictEqual(valueAt(values, place), value);
  // A mix of its own is none of the choices, but it is not nothing.
  return Object.keys(sets).find((option) => Object.entries(sets[option]!).every(is))
    ?? (Object.values(sets).some((places) => Object.keys(places).some((place) => valueAt(values, place) !== undefined)) ? "custom" : undefined);
}

/** What a setting writes to become that value, by place. */
export const placesOf = (field: SettingsField, name: string, value: JsonValue): Array<[at: string, value: JsonValue]> =>
  field.sets ? Object.entries(field.sets[String(value)]!)
    : [[field.at ?? name, field.type === "time" && typeof value === "string" ? minuteOf(value) : value]];

/** Names compare without case, dashes or dots: `log_paths` is `logPaths`. */
export const plain = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** What the page calls a value there is to choose: as declared, or the value as words. */
export const labelOf = ({ options }: SettingsField, value: JsonValue): string =>
  (options && !Array.isArray(options) ? (options as Readonly<Record<string, string>>)[String(value)] : undefined)
    ?? String(value).replace(/[-_]/g, " ").replace(/^\p{Ll}/u, (letter) => letter.toUpperCase());

/** All there is to choose from, each with its name. */
export function choices(field: SettingsField): Array<[value: string | number, label: string]> {
  const { options = Object.keys(field.sets ?? {}), example } = field;
  const values = Array.isArray(options) ? options as readonly (string | number)[]
    : Object.keys(options).map((value) => typeof example === "number" ? Number(value) : value);
  return values.map((value) => [value, labelOf(field, value)]);
}

/** The one a model named, by its value or by its name. */
function chosen(field: SettingsField, text: string): string | number | undefined {
  const all = choices(field);
  return (all.find(([value]) => String(value) === text)
    ?? all.find(([value, label]) => plain(String(value)) === plain(text) || plain(label) === plain(text)))?.[0];
}

const example = (field: SettingsField): string =>
  field.options ? `, one of ${oneOf(field)}`
    : field.example === undefined ? "" : `, e.g. ${typeof field.example === "string" ? field.example : JSON.stringify(field.example)}`;

function oneOf(field: SettingsField, path?: string): string {
  const all = choices(field).map(([value, label]) => plain(label) === plain(String(value)) ? String(value) : `${value}: ${label}`);
  return path && all.length > 12 ? `${all.slice(0, 4).join("|")}|… ${all.length} in all, read ${path}` : all.join("|");
}

/** What the setting takes, in a few words. With `path`, for a line among many:
 *  a long choice only says where to read it whole. */
export const accepts = (field: SettingsField, path?: string): string => `${takes(field, path)}${field.default === null ? ", or none" : ""}`;

function takes(field: SettingsField, path?: string): string {
  if (field.type === "switch") return "on|off";
  if (field.type === "choice") return oneOf(field, path);
  if (field.options) return `list of ${oneOf(field, path)}`;
  if (field.type === "number") {
    const range = field.min === undefined && field.max === undefined ? "number" : `${field.min ?? ""}–${field.max ?? ""}`;
    return field.unit ? `${range} ${field.unit}` : range;
  }
  if (field.type === "model") return "provider/model, or harness::provider/model";
  if (field.type === "time") return "a time, e.g. 08:30";
  return `${field.type === "json" ? "JSON" : field.type}${example(field)}`;
}

/** A value as a model reads it. */
export const shown = (value: JsonValue | undefined): string =>
  value === undefined || value === null ? "not set"
    : typeof value === "boolean" ? (value ? "on" : "off")
      : typeof value === "string" && value && !/[\r\n]/.test(value) ? value
        : settingsModelText(value) ?? JSON.stringify(value);

const json = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw;
  try { return JSON.parse(raw); } catch { return undefined; }
};

/** The entries a model named for a list: an array, its JSON, or one per line or comma. */
function entries(field: SettingsField, raw: unknown): JsonValue[] {
  const objects = isValues(field.example);
  const parsed = json(raw);
  const list = Array.isArray(parsed) ? parsed
    : objects || typeof raw !== "string" ? [parsed]
      : raw.split(/[\n,]/).map((entry) => entry.trim()).filter(Boolean);
  return list.map((entry) => {
    const text = String(entry).trim();
    const value = field.options ? chosen(field, text) : typeof field.example === "number" ? Number(entry) : objects ? entry : text;
    const fits = objects ? isValues(value) : typeof value === "number" ? Number.isFinite(value)
      : value !== undefined && (!field.pattern || field.pattern.test(value as string));
    if (!fits) throw invalid(`${shown(entry as JsonValue)} is not an entry of this list${example(field)}`);
    return value as JsonValue;
  });
}

/** The value a model wrote, as the setting takes it. Throws what it takes. */
export function parsed(field: SettingsField, raw: unknown): JsonValue {
  const refuse = (): never => { throw invalid(`It takes ${accepts(field)}`); };
  const text = typeof raw === "string" ? raw.trim() : String(raw ?? "");
  if (field.default === null && /^(?:|null|none|not set)$/i.test(text)) return null;
  switch (field.type) {
    case "switch":
      return /^(?:true|on|yes|1|enabled?)$/i.test(text) ? true
        : /^(?:false|off|no|0|disabled?)$/i.test(text) ? false
          : refuse();
    case "choice":
      return chosen(field, text) ?? refuse();
    case "number": {
      const value = text ? Number(text) : NaN;
      return value >= (field.min ?? -Infinity) && value <= (field.max ?? Infinity) ? value : refuse();
    }
    case "time":
      return /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(text) ? text.padStart(5, "0") : refuse();
    case "text":
      if (raw !== null && typeof raw === "object") return refuse();
      if (text.length < (field.min ?? 0)) throw invalid(`At least ${field.min} characters`);
      if (text.length > (field.max ?? Infinity)) throw invalid(`At most ${field.max} characters`);
      return field.pattern && !field.pattern.test(text) ? refuse() : text;
    case "list": {
      const list = text === "" ? [] : entries(field, raw);
      if (list.length < (field.min ?? 0)) throw invalid(`At least ${field.min} entries`);
      if (list.length > (field.max ?? Infinity)) throw invalid(`At most ${field.max} entries`);
      return list;
    }
    case "model": {
      const [, harnessId, providerID, modelID] = /^(?:([a-z][\w-]*)::)?([^/\s]+)\/(\S+)$/.exec(settingsModelText(json(raw) as JsonValue) ?? text) ?? refuse();
      return { providerID: providerID!, modelID: modelID!, ...(harnessId ? { harnessId } : {}) };
    }
    case "json":
      return (json(raw) as JsonValue | undefined) ?? refuse();
  }
}
