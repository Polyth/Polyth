// The routes behind a settings page: what they answer and what saves a change,
// for the project, item or entry a path means.
import type { HttpMethod, JsonObject, JsonValue, RequestAs } from "@polyth/contracts";
import type { SettingsArea, SettingsDocument, SettingsRows } from "@polyth/plugins";
import { missing, pathsIn, type SettingsPage } from "./areas.ts";
import { invalid, isValues, plain, setAt, valueAt, valueOf, type Values } from "./values.ts";

/** Whoever the settings are read or changed as. */
export interface SettingsPerson {
  request: RequestAs;
  /** The chat's project. */
  projectId: string;
  /** The project a private room belongs to: lists of projects have only that. */
  roomOf?: string | undefined;
  /** Whether their role lets them change such a page; absent: the route decides. */
  may?(who: "admin" | "owner"): boolean;
}

export type Source = SettingsDocument | SettingsRows;
/** What a declaration may name in braces: the `project`, the `item`, and of an
 *  entry its `id`, its other values and the `revision`. */
type Names = Readonly<Record<string, JsonValue | undefined>>;
export interface Entry { id: string; name: string; values: Values }
/** The revision an answer was at, when it says one. */
export type Revision = { revision: JsonValue | undefined };

// Encoded, an id stays one step of a route or of a place.
const fill = (text: string, names: Names, write: (id: string) => string = encodeURIComponent): string =>
  text.replace(/\{(\w+)\}/g, (_, name: string) => write(String(names[name] ?? "")));

/** The same source with its names filled in: in routes, in places and in what every save carries. */
export function filled<T extends Source>(source: T, names: Names): T {
  const texts = <V extends object>(values: V, write?: (id: string) => string): V => Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, typeof value === "string" ? fill(value, names, write) : value]),
  ) as V;
  return {
    ...texts(source),
    ...(source.with ? { with: texts(source.with, String) } : {}),
    ...(source.revision ? { revision: source.revision.map((place) => fill(place, names)) } : {}),
    fields: Object.fromEntries(Object.entries(source.fields).map(([name, field]) =>
      [name, field.at ? { ...field, at: fill(field.at, names) } : field])),
  };
}

/** Calls a route written as `"PATCH /api/…"`. It refuses with `{ error, message }`,
 *  with `{ error: { code, message } }` or, having done nothing, with `{ ok: false }`. */
export async function call(request: RequestAs, route: string, body?: JsonObject): Promise<unknown> {
  const [method, path] = route.split(" ") as [HttpMethod, string];
  const answer = await request(method, path, body);
  const said = isValues(answer.body) ? answer.body : {};
  if (answer.status < 400 && said.ok !== false) return answer.body;
  const { code, message = code } = isValues(said.error) ? said.error : { code: said.error, message: said.message };
  throw Object.assign(new Error(String(message ?? `the request failed (${answer.status})`)), { code: String(code ?? "failed"), status: answer.status });
}

const revisionIn = (answer: unknown, source: Pick<Source, "revision">): Revision =>
  ({ revision: valueAt(answer, source.revision?.[0] ?? "revision") });

export async function load(source: SettingsDocument, request: RequestAs): Promise<{ values: Values } & Revision> {
  const answer = await call(request, `GET ${source.get}`);
  const values = valueAt(answer, source.at);
  return { values: isValues(values) ? values : {}, ...revisionIn(answer, source) };
}

/** What a route lists: the entries of a list, or of an object by their keys. */
export async function listed(list: Pick<SettingsRows, "get" | "at" | "id" | "name" | "except" | "revision">, request: RequestAs): Promise<{ entries: Entry[] } & Revision> {
  const answer = await call(request, `GET ${list.get}`);
  const all = valueAt(answer, list.at);
  const rows = Array.isArray(all) ? all.filter(isValues)
    : Object.entries(isValues(all) ? all : {}).map(([id, values]): Values => ({ ...(isValues(values) ? values : {}), id }));
  const entries = rows.filter((values) => !list.except || values[list.except] !== true).map((values) => {
    const id = String(values[list.id ?? "id"]);
    return { id, name: String(values[list.name ?? "name"] ?? id), values };
  });
  return { entries, ...revisionIn(answer, list) };
}

/** The entry with this id, or the only one with this name. */
export function entryNamed(entries: readonly Entry[], wanted: string): Entry | undefined {
  const alike = entries.filter(({ name }) => plain(name) === plain(wanted));
  return entries.find(({ id }) => id === wanted) ?? (alike.length === 1 ? alike[0] : undefined);
}

const spaced = (text: string): string => ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
/** The entry some words name, such as the button in "hide the terminal button". */
const entryIn = (entries: readonly Entry[], words: string): Entry | undefined => entries
  .filter(({ id, name }) => [id, name].some((one) => spaced(words).includes(spaced(one))))
  .sort((a, b) => b.name.length - a.name.length)[0];

/** What saves `values`: all there is for a `PUT`, only what changes for the rest. */
export function save(
  request: RequestAs,
  source: Source,
  route: string,
  values: { whole: Values; changed: Values } & Revision,
): Promise<unknown> {
  const body: Values = { ...source.with };
  const sent = route.startsWith("PUT ") ? values.whole : values.changed;
  const into = source.into ?? source.at;
  if (into) setAt(body, into, sent);
  else Object.assign(body, sent);
  if (values.revision !== undefined) body[source.revision?.[1] ?? "expectedRevision"] = values.revision;
  return call(request, route, body);
}

/** The page as this person has it now: with the documents whose `when` holds. */
export async function pageNow([id, area]: SettingsPage, { request, projectId }: SettingsPerson): Promise<SettingsPage> {
  const { documents = [] } = area;
  const names = new Set(documents.flatMap(({ when }) => Object.keys(when ?? {})));
  const now = new Map(await Promise.all([...names].map(async (name): Promise<[string, JsonValue | undefined]> => {
    const document = documents.find(({ fields }) => fields[name])!;
    const { values } = await load(filled(document, { project: projectId }), request).catch(() => ({ values: {} }));
    return [name, valueOf(document.fields[name]!, name, values) ?? document.fields[name]!.default];
  })));
  return [id, { ...area, documents: documents.filter(({ when }) => Object.entries(when ?? {}).every(([name, value]) => now.get(name) === value)) }];
}

/** A document for the item a path names, or for the chat's own project; else
 *  for the one the words of a search name. */
export async function documentOf(
  id: string,
  area: SettingsArea,
  document: SettingsDocument,
  wanted: string | undefined,
  { request, projectId, roomOf }: SettingsPerson,
  words = "",
): Promise<{ source: SettingsDocument; base: string; item?: Entry; others: Entry[] }> {
  const { each } = document;
  const project = { project: projectId };
  if (!each) return { source: filled(document, project), base: id, others: [] };
  const { entries } = await listed({ ...each, get: fill(each.get, project) }, request);
  const own = entries.find((one) => one.id === projectId) ?? entries.find((one) => one.id === roomOf);
  const item = wanted ? entryNamed(entries, wanted) : own ?? (entries.length === 1 ? entries[0] : entryIn(entries, words));
  if (item) {
    return {
      source: filled(document, { ...project, item: item.id }),
      base: item === own ? id : `${id}/${item.id}`,
      item,
      others: entries.filter((one) => one !== item),
    };
  }
  if (wanted) throw missing(`setting or ${each.title}`, `${id}/${wanted}`, [...pathsIn(id, area), ...entries.map((one) => `${id}/${one.id}`)]);
  throw invalid(`Say which ${each.title}: ${entries.map((one) => `${id}/${one.id} (${one.name})`).join(", ") || "there is none"}`);
}
