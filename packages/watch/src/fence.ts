// The agent-written ```ui fence as wrist-sized rows. The grammar belongs to
// the chat-blocks package (`packages/chat-blocks/src/parse.ts`), which may be
// absent; this reads only what a small screen shows and never throws.
import { clip, type WatchBlock } from "./model.ts";

/** Ready answers under a message: a `choice` block's options, or its buttons. */
export interface WatchReplies {
  title?: string;
  options: Array<{ label: string; detail?: string; send: string }>;
}

const ROWS_MAX = 24;
const FIELD_MAX = 240;
const REPLIES_MAX = 8;
const DRAWN = new Set(["cards", "list", "table", "stats", "choice", "compare", "steps", "media", "chart", "form"]);

export function fields(line: string): string[] {
  const out: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && line[i + 1] === "|") { current += "|"; i += 1; }
    else if (line[i] === "|") { out.push(current.trim()); current = ""; }
    else current += line[i];
  }
  out.push(current.trim());
  return out.map((field) => clip(field, FIELD_MAX));
}

const image = (value: string): boolean => /\.(?:png|jpe?g|webp|gif|avif|svg)(?:[?#]\S*)?$/i.test(value) || /^data:image\//.test(value);
const address = (value: string): boolean => /^https?:\/\/\S+$/.test(value);

function header(line: string): { view: string; title: string; options: Map<string, string> } {
  const [view = "", ...rest] = line.trim().split(/\s+/);
  const options = new Map<string, string>();
  const words = rest.join(" ").split(/\s+·\s+|\s+·$|^·\s+/).flatMap((part) => {
    const said = part.trim().split(" ");
    for (let m = /^([a-z]+)=(\S+)$/.exec(said.at(-1) ?? ""); m; m = /^([a-z]+)=(\S+)$/.exec(said.at(-1) ?? "")) {
      options.set(m[1]!, m[2]!);
      said.pop();
    }
    const text = said.join(" ");
    // `cols=a, b` keeps spaces; it is an option all the same.
    if (/^[a-z]+=/.test(text)) { options.set(text.slice(0, text.indexOf("=")), text.slice(text.indexOf("=") + 1)); return []; }
    return text ? [text] : [];
  });
  return { view: view.toLowerCase(), title: words.join(" · "), options };
}

const row = (title: string, cells: readonly string[]): WatchBlock[] => {
  const c = cells.filter(Boolean);
  return title ? [{ k: "row", t: title, ...(c.length ? { c } : {}) }] : c.length ? [{ k: "row", t: c[0]!, ...(c.length > 1 ? { c: c.slice(1) } : {}) }] : [];
};

const DONE = new Set(["done", "ok", "completed", "complete", "✓", "✅"]);
const STATUS = new Set([...DONE, "doing", "active", "running", "now", "current", "in_progress", "todo", "pending", "next", "later",
  "fail", "failed", "error", "blocked", "skip", "skipped", "cancelled", "canceled", "▶", "…", "○", "✗", "❌"]);

/** `info` is what followed ` ```ui ` on the opening line. */
export function uiFence(info: string, body: readonly string[]): { blocks: WatchBlock[]; replies?: WatchReplies } {
  const lines = (info.trim() ? [info, ...body] : [...body]).filter((line) => line.trim());
  const { view, title, options } = header(lines[0] ?? "");
  if (!DRAWN.has(view)) return { blocks: [] };
  const blocks: WatchBlock[] = title ? [{ k: "h", t: title }] : [];
  if (view === "form") return { blocks: [{ k: "skip", t: "form", ...(title ? { c: [title] } : {}) }] };
  if (options.has("from")) return { blocks: [{ k: "skip", t: view === "chart" ? "chart" : "file", ...(title ? { c: [title] } : {}) }] };

  const rows: string[][] = [];
  const buttons: Array<{ label: string; send: string }> = [];
  for (const line of lines.slice(1)) {
    const text = line.trim();
    if (text.startsWith("- ")) {
      rows.push(fields(text.slice(2).replace(/^\[[ xX]\]\s+/, "")).filter((field) => !/^(?:tone|id)=\S+$/.test(field)));
    } else if (text.startsWith("> ")) {
      const [label = "", ...message] = text.slice(2).split(" = ");
      const send = message.join(" = ").trim();
      // A button about selected rows needs the selection, which the wrist has not.
      if (label.trim() && send && !send.includes("{sel}")) buttons.push({ label: clip(label.trim(), 60), send: clip(send, 1000) });
    } else if (view === "table" && text.includes("|")) {
      const cells = fields(text.replace(/^\|/, "").replace(/\|$/, ""));
      if (!cells.every((cell) => /^:?-{2,}:?$/.test(cell))) rows.push(cells);
    } else {
      blocks.push({ k: "p", t: clip(text, 600) });
    }
  }

  let replies: WatchReplies | undefined;
  const shown = rows.slice(0, ROWS_MAX + 1);
  switch (view) {
    case "cards":
    case "list":
      for (const raw of shown) {
        const from = raw.length > 1 && (raw[0] === "" || image(raw[0]!) || address(raw[0]!)) ? 1 : 0;
        const [name = "", ...rest] = raw.slice(from);
        blocks.push(...row(name, rest.filter((field) => !address(field))));
      }
      break;
    case "table": {
      const cols = options.get("cols")?.split(",").map((col) => col.split(":").at(-1)!.trim());
      const heads = cols ?? shown.shift() ?? [];
      for (const [first = "", ...rest] of shown) blocks.push(...row(first, rest.map((cell, at) => cell && (heads[at + 1] ? `${heads[at + 1]}: ${cell}` : cell))));
      break;
    }
    case "compare": {
      const names = (shown.shift() ?? []).slice(1);
      for (const [first = "", ...rest] of shown) {
        if (first.toLowerCase() === "image") continue;
        blocks.push(...row(first.replace(/\s*[↑↓]$/, ""), rest.map((cell, at) => cell && (names[at] ? `${names[at]}: ${cell}` : cell))));
      }
      break;
    }
    case "stats":
      for (const [label = "", value = "", delta = ""] of shown) blocks.push(...row(value || label, value ? [label, delta] : [delta]));
      break;
    case "chart": {
      const unit = options.get("unit") ?? "";
      const named = options.get("series")?.split(",").map((name) => name.trim());
      const first = shown[0]?.slice(1) ?? [];
      const heads = named ?? (first.length && first.every((cell) => cell && !/\d/.test(cell)) ? shown.shift()!.slice(1) : []);
      for (const [label = "", ...values] of shown) {
        blocks.push(...row(label, values.map((value, at) => value && `${heads[at] ? `${heads[at]}: ` : ""}${value}${unit}`)));
      }
      break;
    }
    case "steps":
      for (const raw of shown) {
        const status = raw[0]?.toLowerCase() ?? "";
        const [name = "", detail = ""] = STATUS.has(status) ? raw.slice(1) : raw;
        if (name) blocks.push({ k: "li", t: detail ? `${name} — ${detail}` : name, d: 1, done: DONE.has(status) });
      }
      break;
    case "media":
      for (const [, caption = ""] of shown.slice(0, 6)) blocks.push({ k: "skip", t: "image", ...(caption ? { c: [caption] } : {}) });
      break;
    case "choice": {
      const choices = shown.filter((raw) => raw[0]).map(([label = "", detail = ""]) => ({
        label, ...(detail ? { detail } : {}),
        // The words the web card sends for a pressed option.
        send: title ? `${title} — ${label}` : label,
      }));
      // Several answers at once need the web card; the wrist still lists them.
      if (options.get("pick") !== "many" && choices.length <= REPLIES_MAX && choices.length) {
        replies = { ...(title ? { title } : {}), options: choices };
      }
      for (const { label, detail } of choices) blocks.push(...row(label, detail ? [detail] : []));
      break;
    }
  }
  if (rows.length > ROWS_MAX) blocks.push({ k: "p", t: "…" });
  if (!replies && buttons.length) replies = { ...(title ? { title } : {}), options: buttons.slice(0, REPLIES_MAX) };
  return { blocks, ...(replies ? { replies } : {}) };
}
