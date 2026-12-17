// Browser-safe Plans data model, shared by the server store, its routes, the
// agent tool and the widgets. No Node APIs here: widgets import this file.
//
// A plan is a person's own checklist or working plan. It belongs to a project
// (`sessionId: null`) or to one chat, nests items to any depth (two levels are
// the common case), and is closed only by a person. Agents may check, add,
// edit and move items; an agent's removal is soft until a person confirms it.

export const PLANS_PACKAGE_ID = "plans";
export const PLANS_API = "/api/plans";
export const PLANS_TOOL_NAME = "polyth_plans";
/** `SessionStartRequest.extensions` id linking a new chat to a plan item. */
export const PLANS_START_STEP_ID = "plans.item-link";

export const PLAN_TITLE_MAX = 200;
export const PLAN_TEXT_MAX = 2_000;
export const PLAN_NOTE_MAX = 8_000;
export const PLAN_FIELDS_MAX = 24;
export const PLAN_FILES_MAX = 24;
export const PLAN_FIELD_NAME_MAX = 80;
export const PLAN_FIELD_VALUE_MAX = 2_000;
export const PLAN_PATH_MAX = 1_024;
export const PLAN_ITEMS_MAX = 1_000;
export const PLAN_DEPTH_MAX = 8;
export const PLAN_CHATS_MAX = 16;
/** Closed plans kept per project; the oldest closed ones go first. */
export const PLAN_HISTORY_MAX = 200;
export const PLAN_OPS_MAX = 100;

export type PlanActor = "user" | "agent";

export interface PlanField { name: string; value: string }
export interface PlanFile { path: string; label?: string }

export interface PlanItem {
  id: string;
  text: string;
  done: boolean;
  doneBy?: PlanActor;
  doneAt?: number;
  note?: string;
  fields?: PlanField[];
  files?: PlanFile[];
  children: PlanItem[];
  addedBy?: PlanActor;
  /** Soft removal by an agent. A person restores the item or confirms it. */
  removed?: { by: PlanActor; at: number; sessionId?: string };
  /** Chats started from this item (canonical session ids, newest last). */
  chats?: string[];
}

export interface Plan {
  id: string;
  projectId: string;
  /** The chat this plan belongs to, or null for a project plan. */
  sessionId: string | null;
  title: string;
  status: "open" | "closed";
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
  createdBy: PlanActor;
  revision: number;
  items: PlanItem[];
}

/** What GET /api/plans returns for one project: every plan the caller may see. */
export interface PlansSnapshot {
  projectId: string;
  /** Bumps on every write to the project's plans; cheap change detection. */
  revision: number;
  plans: Plan[];
}

/** Input shape of a new item (ids are assigned by the model). */
export interface PlanItemInput {
  text: string;
  done?: boolean;
  note?: string;
  fields?: PlanField[];
  files?: PlanFile[];
  children?: PlanItemInput[];
}

export type PlanOp =
  | { op: "check"; itemId: string; done: boolean }
  | { op: "add"; parentId: string | null; index?: number; item: PlanItemInput }
  | { op: "edit"; itemId: string; text?: string; note?: string | null; fields?: PlanField[]; files?: PlanFile[] }
  | { op: "move"; itemId: string; parentId: string | null; index: number }
  /** A person deletes the item; an agent only marks it removed. */
  | { op: "remove"; itemId: string }
  /** Person only: bring back an item an agent removed. */
  | { op: "restore"; itemId: string }
  /** Person only: delete an item an agent removed. */
  | { op: "purge"; itemId: string }
  | { op: "link"; itemId: string; sessionId: string }
  | { op: "rename"; title: string };

export class PlanError extends Error {
  readonly code: "invalid-input" | "not-found" | "forbidden" | "conflict";
  constructor(code: PlanError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

// `link` is written by the chat-start step (as the person); an agent never names other chats.
const USER_ONLY_OPS = new Set<PlanOp["op"]>(["restore", "purge", "link"]);

// ---- validation -------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const text = (value: unknown, max: number, label: string): string => {
  if (typeof value !== "string") throw new PlanError("invalid-input", `${label} must be text`);
  const trimmed = value.replace(/\s+$/u, "").replace(/^\s+/u, "");
  if (trimmed.length === 0) throw new PlanError("invalid-input", `${label} must not be empty`);
  if (trimmed.length > max) throw new PlanError("invalid-input", `${label} is longer than ${max} characters`);
  return trimmed;
};

const optionalText = (value: unknown, max: number, label: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new PlanError("invalid-input", `${label} must be text`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new PlanError("invalid-input", `${label} is longer than ${max} characters`);
  return trimmed.length === 0 ? undefined : trimmed;
};

export function normalizeFields(value: unknown): PlanField[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new PlanError("invalid-input", "fields must be a list");
  if (value.length > PLAN_FIELDS_MAX) throw new PlanError("invalid-input", `at most ${PLAN_FIELDS_MAX} fields`);
  const fields = value.map((entry) => {
    if (!isRecord(entry)) throw new PlanError("invalid-input", "a field needs a name and a value");
    return {
      name: text(entry.name, PLAN_FIELD_NAME_MAX, "field name"),
      value: optionalText(entry.value, PLAN_FIELD_VALUE_MAX, "field value") ?? "",
    };
  });
  return fields.length > 0 ? fields : undefined;
}

export function normalizeFiles(value: unknown): PlanFile[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new PlanError("invalid-input", "files must be a list");
  if (value.length > PLAN_FILES_MAX) throw new PlanError("invalid-input", `at most ${PLAN_FILES_MAX} files`);
  const files = value.map((entry) => {
    const record = typeof entry === "string" ? { path: entry } : entry;
    if (!isRecord(record)) throw new PlanError("invalid-input", "a file needs a path");
    const path = text(record.path, PLAN_PATH_MAX, "file path");
    if (/[\u0000-\u001f]/u.test(path)) throw new PlanError("invalid-input", "file path has control characters");
    const label = optionalText(record.label, PLAN_FIELD_NAME_MAX, "file label");
    return label ? { path, label } : { path };
  });
  return files.length > 0 ? files : undefined;
}

export function normalizeTitle(value: unknown): string {
  return text(value, PLAN_TITLE_MAX, "title");
}

// ---- tree helpers -----------------------------------------------------------

export interface ItemLocation {
  item: PlanItem;
  parent: PlanItem | null;
  siblings: PlanItem[];
  index: number;
  depth: number;
  /** Ancestors from the root down, excluding the item. */
  path: PlanItem[];
}

export function findItem(items: readonly PlanItem[], id: string): ItemLocation | null {
  const walk = (list: PlanItem[], parent: PlanItem | null, depth: number, path: PlanItem[]): ItemLocation | null => {
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index]!;
      if (item.id === id) return { item, parent, siblings: list, index, depth, path };
      const found = walk(item.children, item, depth + 1, [...path, item]);
      if (found) return found;
    }
    return null;
  };
  return walk(items as PlanItem[], null, 0, []);
}

export function walkItems(items: readonly PlanItem[], visit: (item: PlanItem, depth: number) => void, depth = 0): void {
  for (const item of items) {
    visit(item, depth);
    walkItems(item.children, visit, depth + 1);
  }
}

export function countItems(items: readonly PlanItem[]): number {
  let count = 0;
  walkItems(items, () => { count += 1; });
  return count;
}

const subtreeDepth = (item: PlanItem): number =>
  1 + item.children.reduce((max, child) => Math.max(max, subtreeDepth(child)), 0);

/** Live (not removed) items only. A removed parent hides its subtree. */
export function liveChildren(items: readonly PlanItem[]): PlanItem[] {
  return items.filter((item) => !item.removed);
}

/** Progress over leaf steps: a group counts through its live children. */
export function planProgress(items: readonly PlanItem[]): { done: number; total: number } {
  let done = 0;
  let total = 0;
  const visit = (list: readonly PlanItem[]): void => {
    for (const item of liveChildren(list)) {
      const children = liveChildren(item.children);
      if (children.length > 0) visit(children);
      else {
        total += 1;
        if (item.done) done += 1;
      }
    }
  };
  visit(items);
  return { done, total };
}

/** True when the item and every live descendant are done. */
export function isComplete(item: PlanItem): boolean {
  const children = liveChildren(item.children);
  return children.length > 0 ? children.every(isComplete) : item.done;
}

/** The first unfinished leaf in plan order: the Focus view's current step. */
export function nextStep(items: readonly PlanItem[]): ItemLocation | null {
  const walk = (list: PlanItem[], parent: PlanItem | null, depth: number, path: PlanItem[]): ItemLocation | null => {
    for (let index = 0; index < list.length; index += 1) {
      const item = list[index]!;
      if (item.removed) continue;
      const children = liveChildren(item.children);
      if (children.length > 0) {
        const found = walk(item.children, item, depth + 1, [...path, item]);
        if (found) return found;
      } else if (!item.done) {
        return { item, parent, siblings: list, index, depth, path };
      }
    }
    return null;
  };
  return walk(items as PlanItem[], null, 0, []);
}

/** Up to `limit` unfinished leaves in plan order (the current step first). */
export function upcomingSteps(items: readonly PlanItem[], limit: number): ItemLocation[] {
  const out: ItemLocation[] = [];
  const walk = (list: PlanItem[], parent: PlanItem | null, depth: number, path: PlanItem[]): void => {
    for (let index = 0; index < list.length && out.length < limit; index += 1) {
      const item = list[index]!;
      if (item.removed) continue;
      const children = liveChildren(item.children);
      if (children.length > 0) walk(item.children, item, depth + 1, [...path, item]);
      else if (!item.done) out.push({ item, parent, siblings: list, index, depth, path });
    }
  };
  walk(items as PlanItem[], null, 0, []);
  return out;
}

/** Items an agent removed and nobody has confirmed yet. */
export function removedItems(items: readonly PlanItem[]): PlanItem[] {
  const out: PlanItem[] = [];
  walkItems(items, (item) => { if (item.removed) out.push(item); });
  return out;
}

// ---- ids --------------------------------------------------------------------

export type IdSource = () => string;

/** Short, model-friendly ids: 6 base36 characters, unique in the plan. */
export function itemIdSource(items: readonly PlanItem[], random: () => number = Math.random): IdSource {
  const taken = new Set<string>();
  walkItems(items, (item) => taken.add(item.id));
  return () => {
    for (;;) {
      const id = Math.floor(random() * 36 ** 6).toString(36).padStart(6, "0");
      if (!taken.has(id)) {
        taken.add(id);
        return id;
      }
    }
  };
}

export function buildItem(input: unknown, actor: PlanActor, now: number, nextId: IdSource, depth = 0): PlanItem {
  if (depth >= PLAN_DEPTH_MAX) throw new PlanError("invalid-input", `items nest at most ${PLAN_DEPTH_MAX} levels`);
  const record = typeof input === "string" ? { text: input } : input;
  if (!isRecord(record)) throw new PlanError("invalid-input", "an item needs text");
  const children = record.children === undefined ? [] : record.children;
  if (!Array.isArray(children)) throw new PlanError("invalid-input", "children must be a list");
  const item: PlanItem = {
    id: nextId(),
    text: text(record.text, PLAN_TEXT_MAX, "item text"),
    done: record.done === true,
    children: children.map((child) => buildItem(child, actor, now, nextId, depth + 1)),
    addedBy: actor,
  };
  if (item.done) { item.doneBy = actor; item.doneAt = now; }
  const note = optionalText(record.note, PLAN_NOTE_MAX, "note");
  if (note) item.note = note;
  const fields = normalizeFields(record.fields);
  if (fields) item.fields = fields;
  const files = normalizeFiles(record.files);
  if (files) item.files = files;
  return item;
}

// ---- operations -------------------------------------------------------------

const clampIndex = (index: number | undefined, length: number): number =>
  index === undefined || !Number.isFinite(index) ? length : Math.max(0, Math.min(length, Math.trunc(index)));

const requireItem = (plan: Plan, id: unknown): ItemLocation => {
  if (typeof id !== "string") throw new PlanError("invalid-input", "itemId must be text");
  const found = findItem(plan.items, id);
  if (!found) throw new PlanError("not-found", `no item ${id} in this plan`);
  return found;
};

const childList = (plan: Plan, parentId: unknown): { list: PlanItem[]; depth: number; parent: PlanItem | null } => {
  if (parentId === null || parentId === undefined) return { list: plan.items, depth: 0, parent: null };
  const found = requireItem(plan, parentId);
  return { list: found.item.children, depth: found.depth + 1, parent: found.item };
};

/** Parse one untrusted op. Throws PlanError("invalid-input"). */
export function parseOp(value: unknown): PlanOp {
  if (!isRecord(value) || typeof value.op !== "string") throw new PlanError("invalid-input", "each change needs an op");
  const id = (key: string): string => {
    const raw = value[key];
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 64) throw new PlanError("invalid-input", `${key} must be an id`);
    return raw;
  };
  const parent = (): string | null => (value.parentId === null || value.parentId === undefined ? null : id("parentId"));
  switch (value.op) {
    case "check": return { op: "check", itemId: id("itemId"), done: value.done !== false };
    case "add":
      return {
        op: "add",
        parentId: parent(),
        ...(typeof value.index === "number" ? { index: value.index } : {}),
        item: value.item as PlanItemInput,
      };
    case "edit": {
      const op: Extract<PlanOp, { op: "edit" }> = { op: "edit", itemId: id("itemId") };
      if (value.text !== undefined) op.text = value.text as string;
      if (value.note !== undefined) op.note = value.note as string | null;
      if (value.fields !== undefined) op.fields = value.fields as PlanField[];
      if (value.files !== undefined) op.files = value.files as PlanFile[];
      return op;
    }
    case "move":
      if (typeof value.index !== "number") throw new PlanError("invalid-input", "move needs an index");
      return { op: "move", itemId: id("itemId"), parentId: parent(), index: value.index };
    case "remove": return { op: "remove", itemId: id("itemId") };
    case "restore": return { op: "restore", itemId: id("itemId") };
    case "purge": return { op: "purge", itemId: id("itemId") };
    case "link": return { op: "link", itemId: id("itemId"), sessionId: id("sessionId") };
    case "rename": return { op: "rename", title: value.title as string };
    default: throw new PlanError("invalid-input", `unknown op ${String(value.op)}`);
  }
}

export interface ApplyContext {
  actor: PlanActor;
  now: number;
  /** The calling chat, recorded on an agent's soft removal. */
  sessionId?: string;
  random?: () => number;
}

export interface ApplyResult {
  plan: Plan;
  /** Ids of items created by `add` ops, in op order. */
  added: string[];
}

/**
 * Apply ops to a copy of an open plan. All or nothing: the first invalid op
 * throws and the stored plan stays as it was.
 */
export function applyOps(plan: Plan, ops: readonly PlanOp[], ctx: ApplyContext): ApplyResult {
  if (plan.status !== "open") throw new PlanError("conflict", "this plan is closed; reopen it first");
  if (ops.length === 0) throw new PlanError("invalid-input", "no changes");
  if (ops.length > PLAN_OPS_MAX) throw new PlanError("invalid-input", `at most ${PLAN_OPS_MAX} changes at once`);
  const next: Plan = structuredClone(plan);
  const nextId = itemIdSource(next.items, ctx.random);
  const added: string[] = [];
  for (const op of ops) {
    if (ctx.actor === "agent" && USER_ONLY_OPS.has(op.op)) {
      throw new PlanError("forbidden", `only a person can ${op.op} items`);
    }
    switch (op.op) {
      case "check": {
        const { item } = requireItem(next, op.itemId);
        if (item.removed) throw new PlanError("conflict", `item ${item.id} was removed`);
        const setDone = (target: PlanItem): void => {
          target.done = op.done;
          if (op.done) { target.doneBy = ctx.actor; target.doneAt = ctx.now; } else { delete target.doneBy; delete target.doneAt; }
        };
        setDone(item);
        // Checking a group checks its unfinished steps; unchecking only the group.
        if (op.done) walkItems(liveChildren(item.children), (child) => { if (!child.done && !child.removed) setDone(child); });
        break;
      }
      case "add": {
        const { list, depth } = childList(next, op.parentId);
        const item = buildItem(op.item, ctx.actor, ctx.now, nextId, depth);
        list.splice(clampIndex(op.index, list.length), 0, item);
        added.push(item.id);
        break;
      }
      case "edit": {
        const { item } = requireItem(next, op.itemId);
        if (op.text !== undefined) item.text = text(op.text, PLAN_TEXT_MAX, "item text");
        if (op.note !== undefined) {
          const note = optionalText(op.note, PLAN_NOTE_MAX, "note");
          if (note) item.note = note; else delete item.note;
        }
        if (op.fields !== undefined) {
          const fields = normalizeFields(op.fields);
          if (fields) item.fields = fields; else delete item.fields;
        }
        if (op.files !== undefined) {
          const files = normalizeFiles(op.files);
          if (files) item.files = files; else delete item.files;
        }
        break;
      }
      case "move": {
        const found = requireItem(next, op.itemId);
        if (op.parentId !== null && (op.parentId === found.item.id || findItem(found.item.children, op.parentId))) {
          throw new PlanError("invalid-input", "an item cannot move into itself");
        }
        found.siblings.splice(found.index, 1);
        const target = childList(next, op.parentId);
        if (target.depth + subtreeDepth(found.item) > PLAN_DEPTH_MAX) {
          throw new PlanError("invalid-input", `items nest at most ${PLAN_DEPTH_MAX} levels`);
        }
        target.list.splice(clampIndex(op.index, target.list.length), 0, found.item);
        break;
      }
      case "remove": {
        const found = requireItem(next, op.itemId);
        if (ctx.actor === "agent") {
          if (!found.item.removed) {
            found.item.removed = { by: "agent", at: ctx.now, ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}) };
          }
        } else {
          found.siblings.splice(found.index, 1);
        }
        break;
      }
      case "restore": {
        const { item } = requireItem(next, op.itemId);
        delete item.removed;
        break;
      }
      case "purge": {
        const found = requireItem(next, op.itemId);
        if (!found.item.removed) throw new PlanError("conflict", `item ${found.item.id} is not removed`);
        found.siblings.splice(found.index, 1);
        break;
      }
      case "link": {
        const { item } = requireItem(next, op.itemId);
        const chats = (item.chats ?? []).filter((id) => id !== op.sessionId);
        chats.push(op.sessionId);
        item.chats = chats.slice(-PLAN_CHATS_MAX);
        break;
      }
      case "rename":
        next.title = normalizeTitle(op.title);
        break;
    }
  }
  if (countItems(next.items) > PLAN_ITEMS_MAX) throw new PlanError("invalid-input", `a plan holds at most ${PLAN_ITEMS_MAX} items`);
  next.revision = plan.revision + 1;
  next.updatedAt = ctx.now;
  return { plan: next, added };
}

export interface NewPlanInput {
  id: string;
  projectId: string;
  sessionId: string | null;
  title: unknown;
  items?: unknown;
  actor: PlanActor;
  now: number;
  random?: () => number;
}

export function createPlan(input: NewPlanInput): Plan {
  const raw = input.items === undefined ? [] : input.items;
  if (!Array.isArray(raw)) throw new PlanError("invalid-input", "items must be a list");
  const nextId = itemIdSource([], input.random);
  const items = raw.map((entry) => buildItem(entry, input.actor, input.now, nextId));
  if (countItems(items) > PLAN_ITEMS_MAX) throw new PlanError("invalid-input", `a plan holds at most ${PLAN_ITEMS_MAX} items`);
  return {
    id: input.id,
    projectId: input.projectId,
    sessionId: input.sessionId,
    title: normalizeTitle(input.title),
    status: "open",
    createdAt: input.now,
    updatedAt: input.now,
    createdBy: input.actor,
    revision: 1,
    items,
  };
}

/** A fresh open copy: same structure, nothing checked, no links, no removals. */
export function duplicatePlan(plan: Plan, id: string, title: string, now: number, sessionId: string | null): Plan {
  const strip = (item: PlanItem): PlanItem | null => {
    if (item.removed) return null;
    const copy: PlanItem = {
      id: item.id,
      text: item.text,
      done: false,
      children: item.children.map(strip).filter((child): child is PlanItem => child !== null),
      addedBy: "user",
    };
    if (item.note) copy.note = item.note;
    if (item.fields) copy.fields = item.fields.map((field) => ({ ...field }));
    if (item.files) copy.files = item.files.map((file) => ({ ...file }));
    return copy;
  };
  return {
    id,
    projectId: plan.projectId,
    sessionId,
    title: normalizeTitle(title),
    status: "open",
    createdAt: now,
    updatedAt: now,
    createdBy: "user",
    revision: 1,
    items: plan.items.map(strip).filter((item): item is PlanItem => item !== null),
  };
}

// ---- text for agents --------------------------------------------------------

const MARK = (item: PlanItem): string => (item.removed ? "[removed]" : isComplete(item) ? "[x]" : "[ ]");

/** Full outline with ids, for the agent tool's read. */
export function formatPlan(plan: Plan): string {
  const progress = planProgress(plan.items);
  const scope = plan.sessionId ? "this chat" : "project";
  const lines = [`Plan "${plan.title}" (id ${plan.id}, ${scope}, ${plan.status}) ${progress.done}/${progress.total} done`];
  walkItems(plan.items, (item, depth) => {
    const extras: string[] = [];
    if (item.doneBy === "agent" && item.done) extras.push("checked by agent");
    if (item.note) extras.push(`note: ${item.note.replace(/\s+/gu, " ").slice(0, 160)}`);
    for (const field of item.fields ?? []) extras.push(`${field.name}=${field.value}`);
    for (const file of item.files ?? []) extras.push(`file ${file.path}`);
    lines.push(`${"  ".repeat(depth + 1)}${MARK(item)} ${item.id}: ${item.text}${extras.length ? ` (${extras.join("; ")})` : ""}`);
  });
  if (plan.items.length === 0) lines.push("  (no items yet)");
  return lines.join("\n");
}

/** One line per plan, for lists and the per-turn context. */
export function planSummaryLine(plan: Plan): string {
  const progress = planProgress(plan.items);
  const next = nextStep(plan.items);
  const scope = plan.sessionId ? "this chat" : "project";
  return `"${plan.title}" (id ${plan.id}, ${scope}) ${progress.done}/${progress.total}${next ? `, next: ${next.item.id} "${next.item.text.slice(0, 80)}"` : ", all done"}`;
}
