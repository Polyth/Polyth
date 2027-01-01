// What an agent may read and, once the person allows it, change on a settings
// page. Plain data beside the routes that page already uses: the server reads
// and saves through them as the person, so every check they make still decides.
// A secret is never declared here.
import type { Disposable, JsonValue, RouteRequest, SettingsAsk, SettingsRisk } from "@polyth/contracts";
import { serverServiceKey } from "./serverPackage.ts";

export interface SettingsField {
  /** `time`: a minute of the day in the document, `08:30` to everyone who reads it here. */
  type: "switch" | "choice" | "number" | "time" | "text" | "list" | "model" | "json";
  /** Its name in the very words of the page in English: the person's card
   *  finds its own by them. Of two such names, `Text size: Code`. */
  title: string;
  /** Told to the agent when the title is not enough. */
  about?: string;
  /** Other words a person uses for it; only search reads them. */
  words?: string;
  /** Slash-separated place in the document; absent: the field's own name. */
  at?: string;
  /** choice, and a list with nothing else in it: the values, or each value with
   *  its name in the words of the page where that is not the value itself. */
  options?: readonly (string | number)[] | Readonly<Record<string, string>>;
  /** choice, instead of `at`: all that each value stands for, by place. */
  sets?: Readonly<Record<string, Readonly<Record<string, JsonValue>>>>;
  /** number: its range. text: characters. list: entries. */
  min?: number;
  max?: number;
  /** number: what it counts, such as `days`. */
  unit?: string;
  /** text and every list entry: the whole value must match. */
  pattern?: RegExp;
  /** A valid value; for a list, one entry. Needed wherever the title and the
   *  options do not say it. */
  example?: JsonValue;
  /** What it means while the document says nothing. `null`: it may be none. */
  default?: JsonValue;
  /** What turning it on, or changing it, opens up: the person's card says so. */
  risks?: readonly SettingsRisk[];
  /** Place of a text by locale the person reads before it is turned on. */
  notice?: string;
}

/** Values one route reads and one route saves. A route, a place and a string
 *  of `with` may name `{project}`, the chat's project, and `{item}` of `each`. */
export interface SettingsDocument {
  /** Path of the `GET` route. */
  get: string;
  /** Where the values are in its answer, `plans/{item}` or, in a list,
   *  `plans/id={item}`; absent: the answer itself. */
  at?: string;
  /** What saves them, `"PATCH /api/…"`; absent: `PUT` on the same path. A
   *  `PATCH` or `POST` gets only what changes, a `PUT` the whole document. */
  put?: string;
  /** Where the values go in its body; absent: as `at`, for an entry of a list
   *  the body itself, as with `""`. */
  into?: string;
  /** What else every save carries. */
  with?: Readonly<Record<string, JsonValue>>;
  /** Where the revision is in the answer and in the body; absent: `revision`, `expectedRevision`. */
  revision?: readonly [read: string, save: string];
  /** One such document for each of these, as for every machine. */
  each?: { title: string; get: string; at?: string; id?: string; name?: string };
  /** Is there only while other settings of the page have these values: of
   *  documents with the same settings, the one the person has now. */
  when?: Readonly<Record<string, JsonValue>>;
  /** Who the route lets change it; absent: whoever may open the page. */
  who?: "admin" | "owner";
  fields: Readonly<Record<string, SettingsField>>;
}

/** Settings the person's clients keep in their account. What a package registers
 *  with `host.preferences` is under `preferences/<its id>`. */
export const accountSettings = (fields: SettingsDocument["fields"], under = ""): SettingsDocument => ({
  get: "/api/settings/client",
  at: "settings",
  fields: Object.fromEntries(Object.entries(fields).map(([name, field]) =>
    [name, field.sets ? field : { ...field, at: [under, field.at ?? name].filter(Boolean).join("/") }])),
});

/** A list with its own routes to add, change and remove one entry, which may
 *  also name `{id}` and the entry's other values, and `{revision}`. What has no
 *  route cannot be done. */
export interface SettingsRows extends Omit<SettingsDocument, "each"> {
  title: string;
  about?: string;
  /** The entry's key and its name; absent: `id`, `name`. */
  id?: string;
  name?: string;
  /** Leaves out the entries with this value on: they cannot be changed. */
  except?: string;
  add?: string;
  remove?: string;
  /** Fields an added entry must have. */
  required?: readonly string[];
}

/** One settings page. */
export interface SettingsArea {
  title: string;
  /** One line: what is set here. */
  about: string;
  /** Other words a person uses for it. */
  words?: string;
  /** The tool or skill that changes this instead. */
  tool?: string;
  documents?: readonly SettingsDocument[];
  rows?: Readonly<Record<string, SettingsRows>>;
}

/** For a refusal an agent meets: the call that asks the person to lift it. */
export const askForSetting = (path: string, value: JsonValue, action: SettingsAsk["action"] = "set"): string =>
  `Ask the person to allow it: polyth_settings ${JSON.stringify({ action, path, value: typeof value === "string" ? value : JSON.stringify(value) })}.`;

/** The server's settings pages: a package made by a person adds its own, and a
 *  kept request is made as whoever allows it. */
export interface ServerSettingsTree {
  add(id: string, area: SettingsArea): Disposable;
  /** Throws when this caller may not, or when the setting changed meanwhile. */
  allow(request: RouteRequest, ask: SettingsAsk): Promise<string>;
}
export const SERVER_SETTINGS_TREE = serverServiceKey<ServerSettingsTree>("server.settings-tree");

/** Who keeps the requests of sessions nobody watches, until somebody answers. */
export interface UnattendedSettingsAsks {
  /** Keeps the request of such a session and says what to tell its agent;
   *  nothing for any other session. */
  keep(sessionId: string, ask: SettingsAsk): string | undefined;
  /** The session asked for a change where somebody was there, and it is made:
   *  a request of it kept before is answered too. */
  made(sessionId: string, ask: SettingsAsk): void;
}
export const UNATTENDED_SETTINGS_ASKS = serverServiceKey<UnattendedSettingsAsks>("settings.unattended-asks");
