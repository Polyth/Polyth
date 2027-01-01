// The settings pages as an agent uses them: read page by page, searched by
// words, and changed through the routes those pages use. Whoever the requests
// are made as decides what is seen and allowed.
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { JsonValue, SettingsChangeCard } from "@polyth/contracts";
import type { SettingsArea, SettingsField, SettingsRows } from "@polyth/plugins";
import { fieldsOf, missing, placeOf, type SettingsAreas, type SettingsPage } from "./areas.ts";
import { changeOf, refusal, type SettingsEdit } from "./change.ts";
import { documentOf, entryNamed, filled, listed, load, pageNow, type Entry, type SettingsPerson } from "./source.ts";
import { accepts, forbidden, shown, valueOf } from "./values.ts";

export interface SettingsTree {
  /** What is at a path, in lines a model reads: the areas, a page, one setting. */
  read(path: string, person: SettingsPerson): Promise<string>;
  /** The settings that match some words, with their values. */
  find(words: string, person: SettingsPerson): Promise<string>;
  /** What a change would do; no rows when everything is already so. */
  plan(edit: SettingsEdit, person: SettingsPerson): Promise<SettingsChangeCard>;
  /** Makes the change as this person and says what is set now. With `agreed`,
   *  only while it still does what that card showed. */
  apply(edit: SettingsEdit, person: SettingsPerson, agreed?: SettingsChangeCard): Promise<string>;
}

/** How long a change waits for the one before it. */
const TURN_MS = 30_000;
const CLIP = 160;
const MOST_OTHERS = 12;
const clip = (text: string): string => text.length > CLIP ? `${text.slice(0, CLIP)}… (${text.length} characters)` : text;
const sentence = (text: string): string => /[.!?]$/.test(text) ? text : `${text}.`;
const described = ({ title, about }: { title: string; about?: string }): string => about ? `${sentence(title)} ${sentence(about)}` : sentence(title);

const fieldLine = (path: string, field: SettingsField, value: JsonValue | undefined): string =>
  `${path} = ${clip(shown(value ?? field.default))} (${accepts(field, path)}) — ${described(field)}`;

const areaLine = ([id, area]: SettingsPage): string =>
  `${id} — ${sentence(area.about)}${area.tool ? ` Changed with ${area.tool}.` : ""}`;

const othersLine = (id: string, others: readonly Entry[]): string => others.length
  ? ` Others: ${others.slice(0, MOST_OTHERS).map((one) => `${id}/${one.id} (${one.name})`).join(", ")}${others.length > MOST_OTHERS ? `, … ${others.length} in all` : ""}`
  : "";

/** What a yes was for: whose setting it is and what becomes of it. */
const meant = ({ item, rows }: SettingsChangeCard): unknown[] => [item, rows];

/** The settings a search has found, and the words it was for. */
interface Found { fields: ReadonlySet<SettingsField>; words: string }

/** The lines of a page's settings, of one item's or of some that were found;
 *  each document is read once. */
async function fieldLines(id: string, area: SettingsArea, item: string | undefined, person: SettingsPerson, only?: Found): Promise<string[]> {
  const blocks = await Promise.all((area.documents ?? []).filter(({ each }) => !item || each).map(async (document) => {
    const names = Object.keys(document.fields).filter((name) => !only || only.fields.has(document.fields[name]!));
    if (!names.length) return [];
    try {
      const { source, base, item: found, others } = await documentOf(id, area, document, item, person, only?.words);
      const { values } = await load(source, person.request);
      const no = refusal(document.who, person);
      return [
        ...(found ? [`These are for the ${document.each!.title} ${found.name}.${othersLine(id, others)}`] : []),
        ...names.map((name) => fieldLine(`${base}/${name}`, source.fields[name]!, valueOf(source.fields[name]!, name, values))),
        ...(no ? [sentence(no)] : []),
      ];
    } catch (error) {
      return [`${names.map((name) => `${id}/${name}`).join(", ")}: ${(error as Error).message}`];
    }
  }));
  return blocks.flat();
}

async function pageLines(id: string, area: SettingsArea, item: string | undefined, person: SettingsPerson): Promise<string[]> {
  const [fields, lists] = await Promise.all([
    fieldLines(id, area, item, person),
    Promise.all(Object.entries(area.rows ?? {}).map(async ([name, rows]) => {
      const count = await listed(filled(rows, { project: person.projectId }), person.request).then(({ entries }) => entries.length, () => "entries");
      return `${id}/${name} — ${described(rows)} A list of ${count}; read it for more.`;
    })),
  ]);
  return [`${area.title}: ${sentence(area.about)}`, ...fields, ...lists];
}

async function rowsLines(path: string, rows: SettingsRows, wanted: string | undefined, person: SettingsPerson): Promise<string[]> {
  const { entries } = await listed(filled(rows, { project: person.projectId }), person.request);
  const entry = wanted ? entryNamed(entries, wanted) : undefined;
  if (wanted && !entry) throw missing(`entry in ${path}`, wanted, entries.map(({ id }) => id));
  const fields = Object.entries(rows.fields);
  const can = [rows.add && "add", rows.put && "set", rows.remove && "remove"].filter(Boolean).join(", ");
  const entryLine = ({ id, name, values }: typeof entries[number]): string => `${path}/${id}: ${[
    name, ...fields.map(([one, field]) => `${one} = ${(entry ? String : clip)(shown(valueOf(field, one, values) ?? field.default))}`),
  ].join("; ")}`;
  return [
    `${path} — ${described(rows)} Here you can ${can || "only read"}.`,
    ...(entry ? [entry] : entries).map(entryLine),
    ...(entries.length ? [] : ["(empty)"]),
    ...(fields.length ? [`Fields: ${fields.map(([one, field]) => `${one} (${accepts(field)})${rows.required?.includes(one) ? " required" : ""} ${field.title}`).join("; ")}`] : []),
  ];
}

export function createSettingsTree(areas: SettingsAreas): SettingsTree {
  const root = (): string => ["Settings areas. Read one to see its settings:", ...areas.list().map(areaLine)].join("\n");
  const pagesOf = (person: SettingsPerson): Promise<SettingsPage[]> => Promise.all(areas.list().map((page) => pageNow(page, person)));
  let last: Promise<unknown> = Promise.resolve();
  /** One change at a time: of two allowed together, neither is saved over the other. */
  const inTurn = (make: () => Promise<string>): Promise<string> => {
    const made = Promise.race([last, delay(TURN_MS, undefined, { ref: false })]).then(make);
    last = made.catch(() => {});
    return made;
  };

  return {
    async read(path, person) {
      const place = placeOf(await pagesOf(person), path);
      if (place.kind === "root") return root();
      const { id, area } = place;
      if (area.tool) return areaLine([id, area]);
      if (place.kind === "rows") return (await rowsLines(`${id}/${place.name}`, place.rows, place.entry, person)).join("\n");
      if (place.kind === "area") return (await pageLines(id, area, place.item, person)).join("\n");
      const { source, base } = await documentOf(id, area, place.document, place.item, person);
      const field = source.fields[place.name]!;
      const { values } = await load(source, person.request);
      return `${base}/${place.name} = ${shown(valueOf(field, place.name, values) ?? field.default)}\n${described(field)} It takes ${accepts(field)}.`;
    },

    async find(words, person) {
      const wanted = words.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2).map((word) => word.replace(/(?:ing|e?s)$/, ""));
      const score = (...texts: Array<string | undefined>): number => {
        const text = texts.join(" ").toLowerCase();
        return wanted.filter((word) => text.includes(word)).length;
      };
      const best = <T extends { points: number }>(all: T[], most: number): T[] => {
        const top = Math.max(1, ...all.map(({ points }) => points));
        return all.filter(({ points }) => points * 2 >= top).sort((a, b) => b.points - a.points).slice(0, most);
      };
      const hits = best((await pagesOf(person)).map(([id, area]) => {
        const parts = best([
          ...fieldsOf(area).map(([name, field]) => ({ field, line: "", points: score(name, field.title, field.about, field.words) })),
          ...Object.entries(area.rows ?? {}).map(([name, rows]) => ({
            field: undefined,
            line: `${id}/${name} — ${sentence(rows.title)} A list; read it for more.`,
            points: score(name, rows.title, rows.about, ...Object.keys(rows.fields)),
          })),
        ], 8);
        return { id, area, parts, points: score(id, area.title, area.about, area.words) + 2 * (parts[0]?.points ?? 0) };
      }), 4);
      if (!hits.length) return `Nothing matches "${words}". ${root()}`;
      const lines = await Promise.all(hits.map(async ({ id, area, parts }, rank) => {
        // The words name the page and no setting on it: show the whole page.
        if (!parts.length) return rank || area.tool ? [areaLine([id, area])] : pageLines(id, area, undefined, person);
        const fields = new Set(parts.flatMap(({ field }) => field ?? []));
        return [areaLine([id, area]), ...await fieldLines(id, area, undefined, person, { fields, words }), ...parts.flatMap(({ line }) => line || [])];
      }));
      return lines.flat().join("\n");
    },

    async plan(edit, person) {
      const { card } = await changeOf(await pagesOf(person), edit, person);
      const why = edit.why?.trim().slice(0, 300);
      return why ? { ...card, why } : card;
    },

    apply: (edit, person, agreed) => inTurn(async () => {
      const change = await changeOf(await pagesOf(person), edit, person);
      if (!change.card.rows.length) return `Already so: ${await change.after()}`;
      if (agreed && !isDeepStrictEqual(meant(change.card), meant(agreed))) {
        throw Object.assign(new Error("This setting changed after the request was made; ask for it again"), { code: "conflict" });
      }
      try {
        await change.send();
      } catch (error) {
        const { status, message } = error as Error & { status?: number };
        if (status !== 401 && status !== 403) throw error;
        throw Object.assign(forbidden(`This sign-in may not change that setting (${message}). Another device of yours may.`), { status });
      }
      return `Done. ${await change.after()}`;
    }),
  };
}
