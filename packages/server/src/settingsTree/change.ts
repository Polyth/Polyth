// One change to a settings page: what it does, as the person is shown it, and
// the one request that saves it.
import { isDeepStrictEqual } from "node:util";
import type { JsonValue, RequestAs, SettingsAsk, SettingsChangeCard, SettingsChangeRow } from "@polyth/contracts";
import type { SettingsDocument, SettingsField, SettingsRows } from "@polyth/plugins";
import { fieldsOf, missing, named, placeOf, type SettingsPage, type SettingsPlace } from "./areas.ts";
import { call, documentOf, entryNamed, filled, listed, load, save, type Entry, type Revision, type SettingsPerson, type Source } from "./source.ts";
import { accepts, forbidden, invalid, isValues, labelOf, parsed, placesOf, setAt, shown, valueAt, valueOf, type Values } from "./values.ts";

export interface SettingsEdit extends Pick<SettingsAsk, "action" | "path" | "value"> {
  why?: string;
}

/** What an edit does to the settings as they are now. */
export interface SettingsChange {
  /** No rows when everything is already so. */
  card: SettingsChangeCard;
  send(): Promise<unknown>;
  /** What is set once it is sent. */
  after(): Promise<string>;
}

const WHO = { admin: "an admin of this Space", owner: "the owner of this Polyth" } as const;
/** Why this person may not change a page, when it is known before asking. */
export const refusal = (who: SettingsDocument["who"], person: SettingsPerson): string | undefined =>
  who && person.may?.(who) === false ? `Only ${WHO[who]} can change this, and this person is not` : undefined;
const allow = (who: SettingsDocument["who"], person: SettingsPerson): void => {
  const no = refusal(who, person);
  if (no) throw forbidden(no);
};

const listOf = (value: JsonValue | undefined): JsonValue[] => Array.isArray(value) ? value : [];
/** A change of one setting, with the names its page has for what was chosen. */
function rowOf(field: SettingsField, change: Pick<SettingsChangeRow, "before" | "after">): SettingsChangeRow {
  const chosen = field.options || field.sets ? [change.before, change.after].flat().filter((value) => value !== undefined && value !== null) : [];
  const names = chosen.map((value) => [String(value), labelOf(field, value)]).filter(([value, name]) => name !== value);
  return { title: field.title, ...change, ...(names.length ? { names: Object.fromEntries(names) } : {}) };
}

/** What the person is warned of; switching a thing off opens nothing up. */
function warningsOf({ risks, notice }: SettingsField, after: JsonValue, values?: Values): Pick<SettingsChangeRow, "risks" | "notice"> {
  const text = notice && valueAt(values, notice);
  return after === false ? {} : { ...(risks ? { risks } : {}), ...(isValues(text) ? { notice: text as SettingsChangeRow["notice"] & object } : {}) };
}

type Edit = [name: string, field: SettingsField, become: (before: JsonValue | undefined) => JsonValue];

/** What an edit makes of a setting's value. */
function becomes(path: string, field: SettingsField, action: SettingsEdit["action"], value: JsonValue | undefined): Edit[2] {
  const fail = (message: string): never => { throw invalid(`${path}: ${message}`); };
  if (value === undefined) return fail(`say the value. It takes ${accepts(field)}`);
  if (action !== "set" && field.type !== "list") return fail(`this is one value, not a list; use "set"`);
  if (action === "remove") {
    const gone = Array.isArray(value) ? value : String(value).split(/[\n,]/).map((entry) => entry.trim());
    const matches = (entry: JsonValue): boolean =>
      gone.some((one) => isDeepStrictEqual(one, entry) || String(one) === String(isValues(entry) ? entry.id ?? entry.name : entry));
    return (before) => {
      const left = listOf(before).filter((entry) => !matches(entry));
      return left.length < listOf(before).length ? left : fail(`it has no ${shown(value)}, only ${shown(listOf(before))}`);
    };
  }
  let next: JsonValue;
  try { next = parsed(field, value); } catch (error) { return fail((error as Error).message); }
  if (action === "set") return () => next;
  return (before) => {
    const all = [...listOf(before)];
    for (const entry of listOf(next)) {
      // An entry with the id of one that is there takes its place.
      const at = all.findIndex((one) => isDeepStrictEqual(one, entry) || (isValues(one) && isValues(entry) && entry.id !== undefined && one.id === entry.id));
      all.splice(at < 0 ? all.length : at, 1, entry);
    }
    return all.length > (field.max ?? Infinity) ? fail(`at most ${field.max} entries`) : all;
  };
}

/** What is given for each setting: for the one the path names, for the only one
 *  there is, or an object for several of `names`. */
type Given = Readonly<Record<string, JsonValue | undefined>>;
function givenIn({ value }: SettingsEdit, path: string, names: readonly string[], one?: string): Given {
  if (one) return { [one]: value };
  let object = value;
  if (typeof value === "string") try { object = JSON.parse(value) as JsonValue; } catch { /* no object */ }
  if (isValues(object) && Object.keys(object).length) return object;
  if (names.length === 1) return { [names[0]!]: value };
  throw invalid(`${path} holds several settings: ${names.join(", ")}. Name one in the path, or give an object of names and values`);
}

const editsOf = (path: string, fields: Source["fields"], given: Given, action: SettingsEdit["action"]): Edit[] =>
  Object.entries(given).map(([name, value]) => {
    const hit = named(Object.entries(fields), name);
    if (!hit) throw missing("setting", name, Object.keys(fields));
    return [hit[0], hit[1], becomes(`${path}/${hit[0]}`, hit[1], action, value)];
  });

const nowSet = (base: string, edits: Edit[], values: Values): string =>
  edits.map(([name, field]) => `${base}/${name} = ${shown(valueOf(field, name, values) ?? field.default)}`).join("; ");

/** Several settings of one document, or of one entry, saved together. */
function valuesChange(
  source: Source,
  route: string,
  edits: Edit[],
  { values, revision }: { values: Values } & Revision,
  request: RequestAs,
): { rows: SettingsChangeRow[]; send: SettingsChange["send"] } {
  const whole = structuredClone(values);
  const changed: Values = {};
  const rows: SettingsChangeRow[] = [];
  const write = (at: string, value: JsonValue): void => { for (const into of [whole, changed]) setAt(into, at, value); };
  for (const [name, field, become] of edits) {
    const before = valueOf(field, name, values) ?? field.default;
    const after = become(before);
    if (isDeepStrictEqual(before, after)) continue;
    for (const [at, value] of placesOf(field, name, after)) {
      // A group the document does not have yet is saved whole, as its page would.
      const group = at.slice(0, at.lastIndexOf("/") + 1);
      if (group && valueAt(whole, group) === undefined) {
        for (const [one, other] of Object.entries(source.fields)) {
          if (other.default === undefined) continue;
          for (const [place, usual] of placesOf(other, one, other.default)) if (place.startsWith(group)) write(place, usual);
        }
      }
      write(at, value);
    }
    rows.push({ ...rowOf(field, { before: before ?? null, after }), ...warningsOf(field, after, values) });
  }
  return { rows, send: () => save(request, source, route, { whole, changed, revision }) };
}

async function documentChange(
  place: Extract<SettingsPlace, { kind: "area" | "field" }>,
  edit: SettingsEdit,
  person: SettingsPerson,
): Promise<SettingsChange> {
  const { id, area, item: wanted } = place;
  const { request } = person;
  const all = fieldsOf(area);
  if (place.kind === "area" && wanted) {
    // A mistyped setting reads as an item: say so before asking for values.
    await documentOf(id, area, all.find(([, , { each }]) => each)![2], wanted, person);
  }
  const names = all.filter(([, , { each }]) => !wanted || each).map(([name]) => name);
  const given = givenIn(edit, wanted ? `${id}/${wanted}` : id, names, place.kind === "field" ? place.name : undefined);
  const documents = new Set(Object.keys(given).map((name) => {
    const hit = named(all, name);
    if (!hit) throw missing("setting", name, all.map(([one]) => one));
    return hit[2];
  }));
  if (documents.size > 1) {
    throw invalid(`These are saved apart; change them one at a time: ${Object.keys(given).map((name) => `${id}/${name}`).join(", ")}`);
  }
  const document = [...documents][0]!;
  allow(document.who, person);
  const { source, base, item } = await documentOf(id, area, document, wanted, person);
  const edits = editsOf(base, source.fields, given, edit.action);
  const { rows, send } = valuesChange(source, source.put ?? `PUT ${source.get}`, edits, await load(source, request), request);
  return {
    card: { area: id, page: area.title, ...(item ? { item: item.name } : {}), rows },
    send,
    after: async () => nowSet(base, edits, (await load(source, request)).values),
  };
}

/** A change to a list whose entries have their own routes. */
async function rowsChange(
  { id, area, name, rows, entry: wanted, fieldName }: Extract<SettingsPlace, { kind: "rows" }>,
  edit: SettingsEdit,
  person: SettingsPerson,
): Promise<SettingsChange> {
  const { request, projectId } = person;
  const path = `${id}/${name}`;
  allow(rows.who, person);
  const can = (route: string | undefined, done: string): void => {
    if (!route) throw invalid(`${path}: entries cannot be ${done} here`);
  };
  // An entry is saved as it is, not under the name its list has.
  const sourceOf = (entry?: Entry, revision?: JsonValue): SettingsRows =>
    filled({ ...rows, into: rows.into ?? "" }, { ...entry?.values, project: projectId, id: entry?.id, revision });
  const list = () => listed(sourceOf(), request);

  if (!wanted) {
    if (edit.action !== "add") throw invalid(`Name the entry: ${path}/<id>. Read ${path} to see them`);
    can(rows.add, "added");
    const values: Values = {};
    const added = editsOf(path, rows.fields, givenIn(edit, path, Object.keys(rows.fields)), "set").map(([one, field, become]): SettingsChangeRow => {
      const after = become(undefined);
      for (const [at, value] of placesOf(field, one, after)) setAt(values, at, value);
      return { ...rowOf(field, { after }), ...warningsOf(field, after) };
    });
    const lacking = (rows.required ?? []).filter((one) => valueOf(rows.fields[one]!, one, values) === undefined);
    if (lacking.length) throw invalid(`${path} also needs ${lacking.map((one) => `${one} (${accepts(rows.fields[one]!)})`).join(", ")}`);
    const { revision } = await list();
    const source = sourceOf(undefined, revision);
    return {
      card: { area: id, page: area.title, list: rows.title, rows: added },
      send: () => save(request, source, source.add!, { whole: values, changed: values, revision }),
      after: async () => `Added to ${path}`,
    };
  }

  const { entries, revision } = await list();
  const entry = entryNamed(entries, wanted);
  if (!entry) throw missing(`entry in ${path}`, wanted, entries.map((one) => one.id));
  const source = sourceOf(entry, revision);
  if (edit.action === "remove" && !fieldName) {
    can(rows.remove, "removed");
    return {
      card: { area: id, page: area.title, rows: [{ title: rows.title, before: entry.name }] },
      send: () => call(request, source.remove!, source.with),
      after: async () => `Removed from ${path}`,
    };
  }
  can(rows.put, "changed");
  const base = `${path}/${entry.id}`;
  const edits = editsOf(base, rows.fields, givenIn(edit, base, Object.keys(rows.fields), fieldName), edit.action);
  const { rows: changes, send } = valuesChange(source, source.put!, edits, { values: entry.values, revision }, request);
  return {
    card: { area: id, page: area.title, list: rows.title, item: entry.name, rows: changes },
    send,
    after: async () => nowSet(base, edits, (await list()).entries.find((one) => one.id === entry.id)?.values ?? {}),
  };
}

/** What an edit would do; throws what is wrong with it. Nothing is sent yet. */
export async function changeOf(pages: readonly SettingsPage[], edit: SettingsEdit, person: SettingsPerson): Promise<SettingsChange> {
  const place = placeOf(pages, edit.path);
  if (place.kind === "root") throw invalid("Name a setting in the path, such as area/setting. Read \"\" to see the areas");
  const { area } = place;
  if (area.tool) throw invalid(`${area.title} is changed with ${area.tool}, not here`);
  return place.kind === "rows" ? rowsChange(place, edit, person) : documentChange(place, edit, person);
}
