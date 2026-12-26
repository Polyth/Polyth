// An agent's settings save themselves. What a person chose goes to the server
// at once, only the parts they changed, one request at a time; what cannot be
// saved yet or was refused waits here, so leaving the page loses nothing. Kept
// in memory for this window only.
import { useCallback, useSyncExternalStore } from "react";
import { api, type ScheduleTaskDto } from "@polyth/session/web-api";
import { getLocale } from "../../../apps/web/src/i18n/index.ts";
import { takeRouteChange } from "./agentActions.ts";
import { agentsSnapshot, putAgent, refreshAgents } from "./agentsStore.ts";
import { draftFromTask, draftPatch, rebaseDraft, sameDraft, withParts, type AgentDraftState, type SettingPartId } from "./agentModel.ts";

type Saved = ScheduleTaskDto & { webhookTokens?: Record<string, string> };

interface Pending {
  /** What the server had when the person began. */
  base: AgentDraftState;
  draft: AgentDraftState;
  busy: boolean;
  /** Why the server did not take it, and the words it refused. */
  error: string;
  refused: AgentDraftState | null;
  /** What it still needs before it can be saved. */
  held: string;
}

export interface AgentSettingsView {
  draft: AgentDraftState;
  /** Instructions begun and not confirmed. */
  charter: string | null;
  busy: boolean;
  error: string;
  held: string;
  /** Something here is not saved and will not be by itself. */
  dirty: boolean;
  /** The last change can still be taken back. */
  undo: boolean;
}

/** How long a change can be taken back. */
export const UNDO_MS = 7_000;

const pending = new Map<string, Pending>();
const charters = new Map<string, string>();
const undos = new Map<string, { before: AgentDraftState; parts: SettingPartId[]; timer: ReturnType<typeof setTimeout> }>();
/** The drafts on the page: the same object while the agent stays the same. */
const drafts = new Map<string, { task: ScheduleTaskDto; draft: AgentDraftState }>();
const listeners = new Set<() => void>();
let version = 0;
const changed = (): void => {
  version += 1;
  for (const listener of [...listeners]) listener();
};

function savedDraft(task: ScheduleTaskDto): AgentDraftState {
  const known = drafts.get(task.id);
  if (known?.task === task) return known.draft;
  const fresh = draftFromTask(task, getLocale());
  const draft = known && sameDraft(known.draft, fresh) && JSON.stringify(known.draft.eventTriggers) === JSON.stringify(fresh.eventTriggers) ? known.draft : fresh;
  drafts.set(task.id, { task, draft });
  return draft;
}

function viewOf(task: ScheduleTaskDto): AgentSettingsView {
  const now = pending.get(task.id);
  const draft = now?.draft ?? savedDraft(task);
  const begun = charters.get(task.id);
  const charter = begun !== undefined && begun !== draft.charter ? begun : null;
  return {
    draft, charter, busy: !!now?.busy, error: now?.error ?? "", held: now?.held ?? "",
    dirty: charter !== null || !!now?.error || !!now?.held, undo: undos.has(task.id),
  };
}

export function useAgentSettings(task: ScheduleTaskDto | undefined): AgentSettingsView | null {
  useSyncExternalStore(useCallback((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, []), () => version, () => version);
  return task ? viewOf(task) : null;
}

export function changeAgentSettings(task: ScheduleTaskDto, draft: AgentDraftState): void {
  const now = pending.get(task.id);
  const base = now?.base ?? savedDraft(task);
  if (!now?.busy && sameDraft(base, draft)) pending.delete(task.id);
  else pending.set(task.id, { base, draft, busy: !!now?.busy, error: "", refused: null, held: now?.held ?? "" });
  changed();
}

/** Instructions are saved when the person says so: half a thought is not one. */
export function writeAgentCharter(task: ScheduleTaskDto, text: string | null): void {
  if (text === null) charters.delete(task.id); else charters.set(task.id, text);
  changed();
}

function offerUndo(id: string, before: AgentDraftState, parts: SettingPartId[]): void {
  const last = undos.get(id);
  if (last) clearTimeout(last.timer);
  // Several touches of one thing (day after day) are one change to take back.
  const same = !!last && last.parts.join() === parts.join();
  const timer = setTimeout(() => { undos.delete(id); changed(); }, UNDO_MS);
  undos.set(id, { before: same ? last.before : before, parts, timer });
}

/** Save what is complete. Webhook addresses are told once, to `onTokens`. */
export async function saveAgentSettings(
  task: ScheduleTaskDto,
  options: { again?: boolean; undoing?: boolean; onTokens?(tokens: Record<string, string> | undefined): void } = {},
): Promise<void> {
  const now = pending.get(task.id);
  if (!now || now.busy || (now.refused === now.draft && !options.again)) return;
  const { base, draft: sent } = now;
  const { patch, parts, held } = draftPatch(base, sent);
  const why = held[0]?.reason ?? "";
  if (!parts.length) {
    // Only the way it was typed differs.
    if (!why) pending.delete(task.id); else pending.set(task.id, { ...now, held: why });
    changed();
    return;
  }
  pending.set(task.id, { ...now, busy: true, error: "", refused: null, held: why });
  changed();
  try {
    const saved: Saved = await api.scheduleUpdate(task.id, patch);
    const latest = pending.get(task.id);
    const answer = draftFromTask(saved, getLocale());
    const draft = latest ? rebaseDraft(answer, latest.draft, base, sent, parts) : answer;
    if (latest && !sameDraft(answer, draft)) pending.set(task.id, { base: answer, draft, busy: false, error: "", refused: null, held: why });
    else {
      pending.delete(task.id);
      drafts.set(task.id, { task: saved, draft: { ...draft, eventTriggers: answer.eventTriggers } });
    }
    if (options.undoing) dropUndo(task.id); else offerUndo(task.id, base, parts);
    putAgent(saved);
    options.onTokens?.(saved.webhookTokens);
    changed();
    void refreshAgents();
    // What was chosen meanwhile.
    if (pending.has(task.id)) await saveAgentSettings(saved, { ...(options.onTokens ? { onTokens: options.onTokens } : {}) });
  } catch (cause) {
    const latest = pending.get(task.id);
    if (latest) pending.set(task.id, { ...latest, busy: false, error: cause instanceof Error ? cause.message : String(cause), refused: latest.draft });
    changed();
  }
}

function dropUndo(id: string): void {
  const last = undos.get(id);
  if (!last) return;
  clearTimeout(last.timer);
  undos.delete(id);
}

export async function undoAgentSettings(task: ScheduleTaskDto, onTokens?: (tokens: Record<string, string> | undefined) => void): Promise<void> {
  const last = undos.get(task.id);
  if (!last) return;
  dropUndo(task.id);
  const latest = agentsSnapshot().agents?.find(({ id }) => id === task.id) ?? task;
  changeAgentSettings(latest, withParts(viewOf(latest).draft, last.before, last.parts));
  await saveAgentSettings(latest, { undoing: true, ...(onTokens ? { onTokens } : {}) });
}

/** Back to what is saved. */
export function discardAgentSettings(task: ScheduleTaskDto): void {
  pending.delete(task.id);
  charters.delete(task.id);
  changed();
}

/** The composer saved another route: what waits here follows it, unless the
 *  person has chosen one here too. Nothing is sent, and nothing to take back. */
export function followAgentRoute(task: ScheduleTaskDto): void {
  const now = pending.get(task.id);
  const draft = now?.draft ?? savedDraft(task);
  const route = draft.projectId === task.projectId ? takeRouteChange(task, draft) : null;
  if (!now || !route) return;
  const { model, harness } = route;
  const next = { ...now.draft, model, harness };
  // What was refused stays refused: following is not a new choice.
  pending.set(task.id, { ...now, base: { ...now.base, model, harness }, draft: next, refused: now.refused === now.draft ? next : now.refused });
  changed();
}

/** The wakes were saved on their own: what waits here follows them. */
export function moveAgentWakes(saved: ScheduleTaskDto, rename: (list: AgentDraftState["eventTriggers"]) => AgentDraftState["eventTriggers"]): void {
  const now = pending.get(saved.id);
  if (now) {
    const answer = savedDraft(saved);
    pending.set(saved.id, {
      ...now,
      base: { ...now.base, eventTriggers: answer.eventTriggers },
      draft: { ...now.draft, eventTriggers: rename(now.draft.eventTriggers) },
    });
  }
  changed();
}
