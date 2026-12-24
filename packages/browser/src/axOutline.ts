// The accessibility part of an agent's page snapshot, for both real engines:
// roles, names, states and structure over a raw DevTools session. Text the page
// text already has is left out, and a field's value is never read: only what
// `describeHit` calls its state.
import type { BrowserElementState } from "@polyth/contracts";
import { describeHit } from "./pageProbe.ts";

export const OUTLINE_MAX_CHARS = 4_000;

type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;
interface AxNode {
  nodeId: string;
  ignored?: boolean;
  value?: { value?: unknown };
  role?: { value?: unknown };
  name?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  backendDOMNodeId?: number;
}
interface Line { depth: number; node: AxNode; role: string; name: string }

const FIELD_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton", "textField", "Date", "DateTime", "InputTime"]);
const ROLE_LABELS: Record<string, string> = {
  RootWebArea: "document", StaticText: "text", textField: "textbox", Date: "textbox", DateTime: "textbox", InputTime: "textbox",
  textbox: "textbox", searchbox: "searchbox", combobox: "combobox", spinbutton: "spinbutton",
};
const SKIPPED_ROLES = new Set(["generic", "none", "presentation", "InlineTextBox", "LineBreak", "ignored"]);
const STATE_ROLES = new Set(["checkbox", "radio", "switch", "listbox", "menuitemcheckbox", "menuitemradio"]);
const STATE_PROPERTIES = new Set(["disabled", "expanded", "checked", "required", "editable"]);
/** Lines of one outline that are walked, and states read, at most. */
const MAX_LINES = 5_000;
const MAX_STATES = 400;

const NAMED_BY_CONTENT = new Set(["cell", "gridcell", "row", "LayoutTableCell", "LayoutTableRow", "columnheader", "rowheader", "listitem",
  "link", "button", "heading", "option", "tab", "treeitem", "menuitem", "LabelText"]);

const property = (node: AxNode, name: string): unknown => node.properties?.find((entry) => entry.name === name)?.value?.value;
const collapse = (value: unknown): string => String(value ?? "").replace(/\s+/g, " ").trim();

/** Cut at a space: half of a word could be half of a secret, which the
 *  redaction after this would no longer recognise. */
export const cutWords = (value: string, max: number): string => {
  if (value.length <= max) return value;
  const head = value.slice(0, max + 1);
  const space = head.lastIndexOf(" ");
  if (space > 0) return `${head.slice(0, space)}…`;
  // Scripts written without spaces are cut anywhere; one long ASCII word is not.
  return /^[\x21-\x7e]+$/.test(head) ? "…" : `${value.slice(0, max)}…`;
};

/** A name built from an element's content also holds the value of a field in
 *  it: a table cell, or a label around an input. */
const withoutValues = (name: string, values: readonly string[], fromContent: boolean): string => {
  let out = name;
  for (const value of values) {
    if (value && out.includes(value)) out = out.split(value).join("…");
    else if (fromContent && /\s/.test(value)) return "";
  }
  // Dots stand for a password: their number is its length.
  return out.replace(/[•●*]{2,}/g, "…");
};

const linkPath = (raw: unknown, pageUrl: string): string => {
  try {
    const url = new URL(String(raw));
    const page = new URL(pageUrl);
    if (!/^https?:$/.test(url.protocol)) return "";
    if (url.origin === page.origin && url.pathname === page.pathname) return "";
    const path = `${url.origin === page.origin ? "" : url.origin}${url.pathname}${url.search ? "?…" : ""}`;
    return path.length <= 120 ? path : "";
  } catch {
    return "";
  }
};

const stateMarks = (state: BrowserElementState | undefined, selectedLabel: boolean): string[] => {
  if (!state) return [];
  const marks: string[] = [];
  if (state.checked !== undefined) marks.push(state.checked === "mixed" ? "mixed" : state.checked ? "checked" : "unchecked");
  if (state.expanded !== undefined) marks.push(state.expanded ? "expanded" : "collapsed");
  if (state.disabled) marks.push("disabled");
  if (state.required) marks.push("required");
  if (state.invalid) marks.push("invalid");
  if (state.value) marks.push(state.value);
  if (selectedLabel && state.selected) marks.push(`selected: ${JSON.stringify(cutWords(state.selected, 120))}`);
  return marks;
};

export async function accessibilityOutline(send: Send, args: {
  /** Remote object of the element to start at; the whole document without it. */
  rootObjectId?: string;
  /** The page text the outline must not repeat. */
  text: string;
  pageUrl: string;
  objectGroup: string;
  maxChars?: number;
}): Promise<string> {
  const maxChars = Math.min(args.maxChars ?? OUTLINE_MAX_CHARS, OUTLINE_MAX_CHARS);
  const nodes = ((await send("Accessibility.getFullAXTree")) as { nodes?: AxNode[] }).nodes ?? [];
  const byId = new Map(nodes.map((node) => [String(node.nodeId), node]));
  let root: AxNode | undefined = nodes[0];
  if (args.rootObjectId) {
    const described = await send("DOM.describeNode", { objectId: args.rootObjectId }) as { node?: { backendNodeId?: number } };
    root = nodes.find((node) => node.backendDOMNodeId === described.node?.backendNodeId);
  }
  if (!root) return "";

  // Text nodes come in page order, so the next one is usually just ahead.
  const pageText = collapse(args.text).toLowerCase();
  let cursor = 0;
  let farSearches = 200;
  const repeatsPage = (text: string): boolean => {
    const wanted = text.toLowerCase();
    let at = pageText.indexOf(wanted, cursor);
    if (at < 0 && farSearches > 0) {
      farSearches -= 1;
      at = pageText.indexOf(wanted);
    }
    if (at < 0) return farSearches <= 0;
    cursor = at;
    return true;
  };

  const lines: Line[] = [];
  // Values of fields inside a label: they are part of the labelled control's name.
  const labelled: string[] = [];
  /** Adds the lines under `node`; returns the field values found there. */
  const walk = (node: AxNode, depth: number, parentName: string): string[] => {
    if (depth > 40 || lines.length >= MAX_LINES) return [];
    const role = String(node.role?.value ?? "");
    const editable = property(node, "editable") !== undefined;
    const field = FIELD_ROLES.has(role) || editable;
    const listed = !node.ignored && (field || !SKIPPED_ROLES.has(role));
    const name = listed ? collapse(node.name?.value) : parentName;
    if (listed && role === "StaticText" && !field && (!name || parentName.includes(name) || repeatsPage(name))) return [];
    // A bullet says nothing; "1." does.
    if (listed && role === "ListMarker" && !/[\p{L}\p{N}]/u.test(name)) return [];
    // An editable heading or paragraph is named by what was typed into it.
    const line: Line = { depth, node, role: ROLE_LABELS[role] ?? (editable ? "textbox" : role), name: editable && !FIELD_ROLES.has(role) ? "" : name };
    const at = lines.length;
    if (listed) lines.push(line);
    // Never into a field: what is under it is what a person typed.
    if (field) return [collapse(node.value?.value)];
    const values: string[] = [];
    for (const id of node.childIds ?? []) {
      const child = byId.get(String(id));
      if (child) values.push(...walk(child, listed ? depth + 1 : depth, name));
    }
    if (values.length && listed) line.name = withoutValues(name, values, NAMED_BY_CONTENT.has(role));
    if (role === "LabelText") labelled.push(...values);
    // A paragraph whose text was left out has nothing more to say.
    if (listed && role === "paragraph" && !name && lines.length === at + 1) lines.pop();
    return values;
  };
  walk(root, 0, "");
  for (const line of lines) line.name = withoutValues(line.name, labelled, false);

  // States only for the lines that can fit.
  const bare = (line: Line) => `${"  ".repeat(line.depth)}- ${line.role}${line.name ? ` ${JSON.stringify(cutWords(line.name, 200))}` : ""}`;
  const wanted: Line[] = [];
  let expected = 0;
  for (const line of lines) {
    if (expected > maxChars || wanted.length >= MAX_STATES) break;
    expected += bare(line).length + 1;
    if (typeof line.node.backendDOMNodeId === "number"
      && (line.role === "textbox" || FIELD_ROLES.has(line.role) || STATE_ROLES.has(line.role)
        || line.node.properties?.some((entry) => STATE_PROPERTIES.has(entry.name)))) wanted.push(line);
  }
  const states = await readStates(send, wanted, args.objectGroup);

  const out: string[] = [];
  let size = 0;
  let hiddenBelow = Number.POSITIVE_INFINITY;
  let left = 0;
  // Room for the line that says how much was left out.
  const room = maxChars - 60;
  for (const line of lines) {
    if (line.depth > hiddenBelow) continue;
    hiddenBelow = Number.POSITIVE_INFINITY;
    const state = states.get(line);
    // The options of a sensitive list would tell which one is chosen.
    if (state?.sensitive) hiddenBelow = line.depth;
    if (left > 0) { left += 1; continue; }
    const marks = stateMarks(state, line.role !== "listbox");
    const level = line.role === "heading" ? property(line.node, "level") : undefined;
    if (level !== undefined) marks.push(`level=${String(level)}`);
    if (property(line.node, "selected") === true) marks.push("selected");
    if (property(line.node, "pressed") === "true") marks.push("pressed");
    const url = line.role === "link" ? linkPath(property(line.node, "url"), args.pageUrl) : "";
    if (url) marks.push(`url=${url}`);
    const text = bare(line) + marks.map((mark) => ` [${mark}]`).join("");
    if (size + text.length + 1 > room) { left = 1; continue; }
    out.push(text);
    size += text.length + 1;
  }
  if (left > 0) out.push(`…[${left}${lines.length >= MAX_LINES ? "+" : ""} more lines left out]`);
  return out.join("\n");
}

type ReadState = BrowserElementState & { sensitive?: boolean };

async function readStates(send: Send, lines: Line[], objectGroup: string): Promise<Map<Line, ReadState>> {
  const out = new Map<Line, ReadState>();
  const resolved = (await Promise.all(lines.map(async (line) => {
    try {
      const { object } = await send("DOM.resolveNode", { backendNodeId: line.node.backendDOMNodeId, objectGroup }) as { object?: { objectId?: string } };
      return object?.objectId ? { line, objectId: object.objectId } : null;
    } catch {
      return null; // gone since the tree was read
    }
  }))).filter((entry) => entry !== null);
  if (!resolved.length) return out;
  const reply = await send("Runtime.callFunctionOn", {
    objectId: resolved[0]!.objectId,
    functionDeclaration: `function (...nodes) {
      const probe = ${describeHit.toString()};
      return nodes.map((node) => { try { return probe({ state: node }); } catch { return { sensitive: true }; } });
    }`,
    arguments: resolved.map(({ objectId }) => ({ objectId })),
    returnByValue: true,
  }).catch(() => null) as { result?: { value?: ReadState[] } } | null;
  // A state that cannot be read counts as sensitive: nothing is said about it.
  resolved.forEach(({ line }, index) => out.set(line, reply?.result?.value?.[index] ?? { sensitive: true }));
  return out;
}
