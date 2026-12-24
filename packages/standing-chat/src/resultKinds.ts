// The kinds of results the base knows: what each must hold and what a search
// reads in it. Pure, so the page counts a table exactly as the server does.
// Whatever comes in is copied field by field: what is not named here is gone.
import type { JsonObject, JsonValue } from "@polyth/contracts";
import { isDay, isTimeZone } from "./days.ts";

export interface ResultKind {
  kind: string;
  /** The value as it may be kept; throws a sentence that says what is missing. */
  check(value: JsonObject): JsonObject;
  /** The words in it, for a search and for whoever cannot see it. */
  words(value: JsonObject): string;
}

export const RESULT_BYTES = 128 * 1024;

const fail = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });
const isObject = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);

/** A text of the value; undefined when it is absent and need not be there. */
function text(from: JsonObject, name: string, max: number, need: true): string;
function text(from: JsonObject, name: string, max: number, need?: false): string | undefined;
function text(from: JsonObject, name: string, max: number, need = false): string | undefined {
  const value = from[name];
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
    if (need) throw fail(`${name} is missing: it must be a text`);
    return undefined;
  }
  if (typeof value !== "string") throw fail(`${name} must be a text`);
  if (value.length > max) throw fail(`${name} is longer than ${max} characters`);
  return value.trim();
}

function rows(from: JsonObject, name: string, max: number, need = true): JsonObject[] {
  const value = from[name];
  if (value === undefined && !need) return [];
  if (!Array.isArray(value) || (need && !value.length)) throw fail(`${name} is missing: it must be a list with at least one item`);
  if (value.length > max) throw fail(`${name} may hold ${max} items at most`);
  if (!value.every(isObject)) throw fail(`every item of ${name} must be an object`);
  return value as JsonObject[];
}

/** Only an address of the web: nothing that runs, nothing on this machine. */
export function webLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2_000) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}
const link = (from: JsonObject, name: string, need = false): string | undefined => {
  if (from[name] === undefined && !need) return undefined;
  const url = webLink(from[name]);
  if (!url) throw fail(`${name} must be a whole http or https address`);
  return url;
};

const put = (fields: Record<string, JsonValue | undefined>): JsonObject =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as JsonObject;

/** Ids stay what they were when given, and are never two alike. */
const withIds = (items: JsonObject[], prefix: string, make: (item: JsonObject) => JsonObject): JsonObject[] => {
  const seen = new Set<string>();
  return items.map((item, index) => {
    const id = text(item, "id", 80) ?? `${prefix}${index + 1}`;
    if (seen.has(id)) throw fail(`two items have the id ${id}`);
    seen.add(id);
    return { id, ...make(item) };
  });
};

/** Where it comes from: every kind may say so. */
const sources = (value: JsonObject): JsonObject[] | undefined => {
  const from = rows(value, "sources", 12, false).map((one) => put({ name: text(one, "name", 120, true), url: link(one, "url") }));
  return from.length ? from : undefined;
};

const said = (...parts: unknown[]): string => parts.flat(3).filter((part) => typeof part === "string" || typeof part === "number").join(" ");
const list = (value: JsonValue | undefined): JsonObject[] => (Array.isArray(value) ? value.filter(isObject) : []);

const document: ResultKind = {
  kind: "document",
  check: (value) => put({ title: text(value, "title", 200), text: text(value, "text", 100_000, true), sources: sources(value) }),
  words: ({ title, text: body }) => said(title, body),
};

const MAIL = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:.]{2,}$/u;
export const isMail = (value: string): boolean => value.length <= 254 && MAIL.test(value);

const letter: ResultKind = {
  kind: "letter",
  check(value) {
    const to = isObject(value.to) ? value.to : {};
    const address = text(to, "address", 254);
    if (address && !isMail(address)) throw fail("to.address is not a mail address; leave it out when it is not known");
    const name = text(to, "name", 200);
    return put({
      to: put({ name, address }), subject: text(value, "subject", 300), text: text(value, "text", 50_000, true), sources: sources(value),
    });
  },
  words: ({ to, subject, text: body }) => said(isObject(to) ? [to.name, to.address] : [], subject, body),
};

const options: ResultKind = {
  kind: "options",
  check(value) {
    const items = withIds(rows(value, "items", 12), "option-", (item) => {
      const facts = item.facts === undefined ? [] : item.facts;
      if (!Array.isArray(facts) || facts.length > 6 || !facts.every((fact) => typeof fact === "string" && fact.length <= 80)) {
        throw fail("facts must be up to 6 short texts, the same facts in the same order for every item");
      }
      return put({
        title: text(item, "title", 120, true), note: text(item, "note", 400), condition: text(item, "condition", 300), url: link(item, "url"),
        ...(facts.length ? { facts: facts as string[] } : {}),
      });
    });
    if (items.length < 2) throw fail("items must hold at least two: one thing alone is no choice");
    const chosen = text(value, "chosen", 80);
    if (chosen && !items.some(({ id }) => id === chosen)) throw fail("chosen is not among the items");
    return put({ items, chosen, sources: sources(value) });
  },
  words: ({ items }) => said(list(items).map((item) => [item.title, item.note, item.facts, item.condition] as unknown[])),
};

export interface TableColumn { id: string; label: string; type: "text" | "number"; unit?: string; edit?: boolean; step?: number; of?: [string, string] }
export interface TableRow { id: string; cells: Record<string, string | number>; note?: string; off?: boolean }
export interface TableValue { title?: string; columns: TableColumn[]; rows: TableRow[]; total?: { label: string; column: string }; note?: string }

/** The number in a cell; one made of two others is counted, never taken on trust. */
export function tableCell(row: TableRow, column: TableColumn, columns: readonly TableColumn[]): string | number {
  if (!column.of) return row.cells[column.id] ?? (column.type === "number" ? 0 : "");
  const [a, b] = column.of.map((id) => Number(row.cells[columns.find((one) => one.id === id)!.id] ?? 0));
  return Math.round(a! * b! * 100) / 100;
}
/** Rows left out, or left at nothing, do not count. */
export const tableTotal = ({ columns, rows: all, total }: TableValue): number => {
  const column = total && columns.find(({ id }) => id === total.column);
  return column ? Math.round(all.reduce((sum, row) => sum + (row.off ? 0 : Number(tableCell(row, column, columns))), 0) * 100) / 100 : 0;
};

const table: ResultKind = {
  kind: "table",
  check(value) {
    const columns = withIds(rows(value, "columns", 8), "column-", (column) => {
      const type = column.type ?? "text";
      if (type !== "text" && type !== "number") throw fail("the type of a column is text or number");
      if (column.edit === true && type !== "number") throw fail("only a column of numbers can be edited");
      const step = column.step;
      if (step !== undefined && (typeof step !== "number" || !(step > 0) || !Number.isFinite(step))) throw fail("step must be a number above 0");
      const of = column.of;
      if (of !== undefined && (!Array.isArray(of) || of.length !== 2 || !of.every((one) => typeof one === "string") || type !== "number")) {
        throw fail("of names the two columns of numbers that are multiplied");
      }
      return put({
        label: text(column, "label", 60, true), type, unit: text(column, "unit", 12), ...(column.edit === true && !of ? { edit: true } : {}),
        ...(step !== undefined ? { step } : {}), ...(of ? { of: of as string[] } : {}),
      });
    }) as unknown as TableColumn[];
    const plain = new Map(columns.filter((column) => !column.of).map((column) => [column.id, column]));
    for (const { of } of columns) if (of?.some((id) => plain.get(id)?.type !== "number")) throw fail("of must name two columns of numbers in this table");
    const kept = withIds(rows(value, "rows", 500), "row-", (row) => {
      if (!isObject(row.cells)) throw fail("every row needs cells: the value of each column by its id");
      const cells: Record<string, string | number> = {};
      for (const [id, column] of plain) {
        const cell = row.cells[id];
        if (cell === undefined || cell === null) continue;
        if (column.type === "number" ? typeof cell !== "number" || !Number.isFinite(cell) || Math.abs(cell) > 1e12 : typeof cell !== "string" || cell.length > 400) {
          throw fail(`the cell ${id} must be a ${column.type === "number" ? "number, without its unit" : "text"}`);
        }
        cells[id] = cell as string | number;
      }
      return put({ cells, note: text(row, "note", 300), ...(row.off === true ? { off: true } : {}) });
    });
    let total: JsonObject | undefined;
    if (value.total !== undefined) {
      if (!isObject(value.total)) throw fail("total must have a label and a column");
      total = { label: text(value.total, "label", 60, true), column: text(value.total, "column", 80, true) };
      if (columns.find(({ id }) => id === total!.column)?.type !== "number") throw fail("total.column must be a column of numbers");
    }
    return put({ title: text(value, "title", 200), columns: columns as unknown as JsonValue, rows: kept, total, note: text(value, "note", 400), sources: sources(value) });
  },
  words: ({ title, columns, rows: all, note }) => said(title, list(columns).map(({ label }) => label), list(all).map((row) => [isObject(row.cells) ? Object.values(row.cells) : [], row.note] as unknown[]), note),
};

/** A picture of the project by its place in it: never out of it, never an address. */
export function picturePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 1_000 || /[\\\0-\x1f]|^\s*\/|^[a-z][a-z\d+.-]*:/i.test(value)) return undefined;
  const parts = value.trim().split("/").filter((part) => part && part !== ".");
  return parts.includes("..") || !/\.(?:png|jpe?g|gif|webp|avif|svg)$/i.test(parts.at(-1) ?? "") ? undefined : parts.join("/");
}

const imageOf = (image: JsonObject): JsonObject => {
  const named = image.path !== undefined && image.path !== null && image.path !== "";
  if (named && image.url) throw fail("an image has either a url or a path, not both");
  const path = named ? picturePath(image.path) : undefined;
  if (named && !path) throw fail("path must be a picture inside the project, relative to its folder: shots/sign.png");
  return put({
    ...(path ? { path, seal: typeof image.seal === "string" && /^[\da-f]{16}$/.test(image.seal) ? image.seal : undefined } : { url: link(image, "url", true) }),
    alt: text(image, "alt", 300, true), caption: text(image, "caption", 300),
  });
};

const picture: ResultKind = {
  kind: "picture",
  check: (value) => put({
    images: rows(value, "images", 12).map(imageOf),
    sources: sources(value),
  }),
  words: ({ images }) => said(list(images).map(({ alt, caption }) => [alt, caption] as unknown[])),
};

/** A day, or an hour as the clock there shows it: never an offset, never moved to another zone. */
const VISIT_AT = /^(\d{4}-\d{2}-\d{2})(?:T([01]\d|2[0-3]):([0-5]\d)(?::00)?)?$/;
export function visitAt(value: unknown): { day: string; time?: string } | null {
  const [, day, hour, minute] = (typeof value === "string" && VISIT_AT.exec(value)) || [];
  return day && isDay(day) ? { day, ...(hour ? { time: `${hour}:${minute}` } : {}) } : null;
}

/** What a phone may dial: digits and a leading plus. Codes and words are not numbers. */
export function phoneNumber(value: unknown): string | null {
  if (typeof value !== "string" || !/^\+?[\d\s().\-\u00a0\u2010-\u2013]+$/.test(value.trim())) return null;
  const digits = value.replace(/\D/g, "");
  return digits.length >= 3 && digits.length <= 15 ? `${value.trim().startsWith("+") ? "+" : ""}${digits}` : null;
}

const visit: ResultKind = {
  kind: "visit",
  check: (value) => {
    const at = visitAt(value.at);
    if (!at) throw fail("at must be a real day, 2026-12-24, or the local time at the place without an offset, 2026-12-24T11:00");
    if (value.timeZone !== undefined && !isTimeZone(value.timeZone)) throw fail("timeZone must be a name like Europe/Kyiv");
    const { minutes, booked } = value;
    if (minutes !== undefined && !(typeof minutes === "number" && Number.isInteger(minutes) && minutes > 0 && minutes <= 1_440)) throw fail("minutes must be a whole number from 1 to 1440");
    if (booked !== undefined && typeof booked !== "boolean") throw fail("booked must be true, or left out");
    const phone = text(value, "phone", 40);
    if (phone && !phoneNumber(phone)) throw fail("phone must be one number: digits, spaces and a leading plus");
    const bring = withIds(rows(value, "bring", 12, false), "b", (item) => ({ name: text(item, "name", 120, true)! }));
    return put({
      title: text(value, "title", 200, true), at: at.day + (at.time ? `T${at.time}` : ""), timeZone: value.timeZone as string | undefined, minutes: minutes as number | undefined,
      address: text(value, "address", 300), price: text(value, "price", 120), phone, url: link(value, "url"),
      bring: bring.length ? bring : undefined, booked: booked || undefined, condition: text(value, "condition", 300), sources: sources(value),
    });
  },
  words: ({ title, address, price, phone, bring, condition }) => said(title, address, price, phone, list(bring).map(({ name }) => name), condition),
};

const nothing: ResultKind = {
  kind: "nothing",
  check: (value) => put({
    looked: rows(value, "looked", 20).map((place) => put({ name: text(place, "name", 200, true), note: text(place, "note", 300), url: link(place, "url") })),
    widen: text(value, "widen", 300),
  }),
  words: ({ looked, widen }) => said(list(looked).map(({ name, note }) => [name, note] as unknown[]), widen),
};

export const RESULT_KINDS: readonly ResultKind[] = [document, letter, options, table, picture, visit, nothing];

/** A value of a kind nobody here knows, as a document: its texts, one under another. */
function asDocument(value: JsonObject): JsonObject {
  const { title, text: body, sources: from } = value;
  if (typeof body === "string" && body.trim()) return document.check({ ...(typeof title === "string" ? { title } : {}), text: body, ...(from !== undefined ? { sources: from } : {}) });
  const texts: string[] = [];
  const walk = (one: JsonValue | undefined): void => {
    if (typeof one === "string" || typeof one === "number") texts.push(String(one));
    else if (Array.isArray(one)) one.forEach(walk);
    else if (isObject(one)) Object.values(one).forEach(walk);
  };
  walk(value);
  if (!texts.length) throw fail("text is missing: this kind is not known here and is kept as a document");
  return document.check({ text: texts.join("\n\n").slice(0, 100_000) });
}

/** The kind and the value as they are kept. */
export function checkResult(kind: string, value: unknown, own: readonly ResultKind[] = []): { kind: string; value: JsonObject } {
  if (!isObject(value)) throw fail("value must be an object with the fields of its kind");
  const known = [...own, ...RESULT_KINDS].find((one) => one.kind === kind);
  const kept = known ? { kind, value: known.check(value) } : { kind: "document", value: asDocument(value) };
  if (new TextEncoder().encode(JSON.stringify(kept.value)).length > RESULT_BYTES) throw fail(`the value is larger than ${RESULT_BYTES / 1024} KB; keep what a person will read`);
  return kept;
}
export const resultWords = (kind: string, value: JsonObject, own: readonly ResultKind[] = []): string =>
  ([...own, ...RESULT_KINDS].find((one) => one.kind === kind) ?? document).words(value);
