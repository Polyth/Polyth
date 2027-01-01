// A change an agent wants to make to Polyth itself, as the person who must
// allow it reads it, and the way it is made once they do.
import type { HttpMethod, JsonObject, JsonValue } from "./index.ts";

/** What allowing a change opens up; the interface has a sentence for each. */
export type SettingsRisk =
  | "spends" // money or model limits
  | "sends" // the person's data to an outside service
  | "accounts" // agents act from connected accounts
  | "reads" // agents see what may be private
  | "runs" // code on the server
  | "unasked" // agents do more without asking
  | "deletes" // what cannot be brought back
  | "people"; // others see chats

/** Names are in English, as the page has them; the interface finds its own words for them. */
export interface SettingsChangeRow {
  title: string;
  /** `null`: it has no value now. Absent: it is part of something new. */
  before?: JsonValue;
  /** Absent: it is taken away. */
  after?: JsonValue;
  /** What the page calls these values, where it offers a choice. */
  names?: Readonly<Record<string, string>>;
  risks?: readonly SettingsRisk[];
  /** What a package itself warns of before it is turned on, by locale. */
  notice?: Readonly<Record<string, string>>;
}

export interface SettingsChangeCard {
  /** The settings page: its id, which for a package's page is the package's, and its name. */
  area: string;
  page: string;
  /** A list on it. */
  list?: string;
  /** The machine or entry it is about, by its own name. */
  item?: string;
  /** The agent's reason, in its own words. */
  why?: string;
  rows: SettingsChangeRow[];
}

/** A change an agent asked for, kept until the person answers. */
export interface SettingsAsk {
  action: "set" | "add" | "remove";
  path: string;
  value?: JsonValue;
  projectId: string;
  /** What the person is shown, and all that allowing it may do. */
  card: SettingsChangeCard;
}

/** One request of this server, made as somebody it already knows: the same
 *  sign-in and rights, through the same checks. Server-minted. */
export type RequestAs = (method: HttpMethod, path: string, body?: JsonObject) => Promise<{ status: number; body: unknown }>;

/** One thing a change does to a setting. */
export interface SettingsChangePart {
  /** It is new or goes, rather than takes the place of what was there. */
  sign?: "+" | "−";
  /** Which value of an object. */
  name?: string;
  before?: JsonValue;
  after?: JsonValue;
}

const same = (one: JsonValue | undefined, other: JsonValue | undefined): boolean => JSON.stringify(one) === JSON.stringify(other);
const without = (list: readonly JsonValue[], other: readonly JsonValue[]): JsonValue[] =>
  list.filter((entry) => !other.some((one) => same(one, entry)));
const isObject = (value: JsonValue | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** What a change does, piece by piece: a list says what it gains and loses, an
 *  object which of its values differ, anything else what it was and becomes. */
export function settingsChangeParts({ before, after }: SettingsChangeRow): SettingsChangePart[] {
  if (after === undefined) return [{ sign: "−", before: before ?? null }];
  if (before === undefined) return [{ sign: "+", after }];
  if (Array.isArray(after)) {
    const was = Array.isArray(before) ? before : [];
    const moved: SettingsChangePart[] = [
      ...without(after, was).map((entry): SettingsChangePart => ({ sign: "+", after: entry })),
      ...without(was, after).map((entry): SettingsChangePart => ({ sign: "−", before: entry })),
    ];
    // Nothing came or went: only the order is new, and it is read whole.
    if (moved.length) return moved;
  }
  if (isObject(before) && isObject(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((name) => !same(before[name], after[name]))
      .map((name) => ({ name, before: before[name] ?? null, after: after[name] ?? null }));
  }
  return [{ before, after }];
}

/** A model as people write it: `provider/model`, after `harness::` when it is for one harness. */
export const settingsModelText = (value: JsonValue | undefined): string | undefined =>
  isObject(value) && typeof value.providerID === "string" && typeof value.modelID === "string"
    ? `${typeof value.harnessId === "string" ? `${value.harnessId}::` : ""}${value.providerID}/${value.modelID}`
    : undefined;

/** A setting's value in words. */
export function settingsValueText(value: JsonValue | undefined): string {
  const model = settingsModelText(value);
  if (model) return model;
  if (value === undefined || value === null || value === "") return "not set";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (Array.isArray(value)) return value.length ? value.map(settingsValueText).join(", ") : "none";
  return typeof value === "object"
    ? Object.entries(value).map(([name, one]) => `${name}: ${isObject(one) ? `(${settingsValueText(one)})` : settingsValueText(one)}`).join(", ") || "none"
    : String(value);
}

const partText = ({ sign, name, before, after }: SettingsChangePart): string => [
  sign ?? (name && `${name}:`),
  before !== undefined && after !== undefined ? `${settingsValueText(before)} → ${settingsValueText(after)}` : settingsValueText(after ?? before),
].filter(Boolean).join(" ");

/** The change in plain lines, for a surface that draws no card. */
export const settingsChangeLines = (card: SettingsChangeCard): string[] =>
  card.rows.map((row) => `${row.title}: ${settingsChangeParts(row).map(partText).join("; ")}`);

/** Where it is, in the same words. */
export const settingsChangePlace = ({ page, list, item }: SettingsChangeCard): string => [page, list, item].filter(Boolean).join(", ");
