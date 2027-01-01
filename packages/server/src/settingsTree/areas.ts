// The settings pages agents can reach, each declared beside its routes, and
// the one way to name a place in them: `area/setting`, `area/item/setting` for
// a page with one document per machine or the like, `area/list/entry/setting`.
import type { Disposable } from "@polyth/contracts";
import type { SettingsArea, SettingsDocument, SettingsField, SettingsRows } from "@polyth/plugins";
import { invalid, plain } from "./values.ts";

export type SettingsPage = [id: string, area: SettingsArea];

export interface SettingsAreas {
  add(id: string, area: SettingsArea): Disposable;
  list(): SettingsPage[];
}

export function createSettingsAreas(): SettingsAreas {
  const areas = new Map<string, SettingsArea>();
  return {
    add(id, area) {
      if (areas.has(id)) throw invalid(`settings area "${id}" is already declared`);
      areas.set(id, area);
      return { dispose: () => void areas.delete(id) };
    },
    list: () => [...areas].sort(([a], [b]) => a.localeCompare(b)),
  };
}

interface Place { id: string; area: SettingsArea }
export type SettingsPlace =
  | { kind: "root" }
  | Place & { kind: "area"; item?: string }
  | Place & { kind: "field"; item?: string; document: SettingsDocument; name: string; field: SettingsField }
  | Place & { kind: "rows"; name: string; rows: SettingsRows; entry?: string; fieldName?: string };

export const fieldsOf = (area: SettingsArea): Array<[name: string, field: SettingsField, document: SettingsDocument]> =>
  (area.documents ?? []).flatMap((document) =>
    Object.entries(document.fields).map(([name, field]): [string, SettingsField, SettingsDocument] => [name, field, document]));

/** The one with this name, or with one that reads the same. */
export const named = <T extends readonly [string, ...unknown[]]>(all: readonly T[], name: string): T | undefined =>
  all.find(([one]) => one === name) ?? all.find(([one]) => plain(one) === plain(name));

/** "There is no x. Did you mean y?": the closest names, or all there are. */
export function missing(what: string, name: string, names: readonly string[]): Error {
  const wanted = plain(name);
  const near = names.filter((one) => plain(one).includes(wanted) || wanted.includes(plain(one) || name));
  return invalid(`There is no ${what} "${name}". ${near.length ? `Did you mean ${near.join(", ")}?` : `There are: ${names.join(", ") || "none"}`}`);
}

export function placeOf(pages: readonly SettingsPage[], path: string): SettingsPlace {
  const [areaName, ...rest] = (path.includes("/") ? path.split("/") : path.split(".")).map((part) => part.trim()).filter(Boolean);
  if (!areaName) return { kind: "root" };
  const found = named(pages, areaName) ?? pages.find(([, area]) => plain(area.title) === plain(areaName));
  if (!found) throw missing("settings area", areaName, pages.map(([id]) => id));
  const [id, area] = found;
  const fields = fieldsOf(area);
  const field = (name: string, item?: string): SettingsPlace | undefined => {
    const hit = named(fields, name);
    return hit && { kind: "field", id, area, ...(item ? { item } : {}), name: hit[0], field: hit[1], document: hit[2] };
  };
  const [first, second, third] = rest;
  if (!first) return { kind: "area", id, area };
  const direct = field(first, second);
  if (direct) return direct;
  const rows = named(Object.entries(area.rows ?? {}), first);
  if (rows) {
    return { kind: "rows", id, area, name: rows[0], rows: rows[1], ...(second ? { entry: second } : {}), ...(third ? { fieldName: third } : {}) };
  }
  if (area.documents?.some((document) => document.each)) {
    if (!second) return { kind: "area", id, area, item: first };
    const inItem = field(second, first);
    if (inItem) return inItem;
  }
  throw missing("setting", `${id}/${rest.join("/")}`, pathsIn(id, area));
}

/** Everything that can be named in an area. */
export const pathsIn = (id: string, area: SettingsArea): string[] =>
  [...fieldsOf(area).map(([name]) => name), ...Object.keys(area.rows ?? {})].map((name) => `${id}/${name}`);
