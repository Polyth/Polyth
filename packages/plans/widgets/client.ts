// The browser's copy of one project's plans plus the window's own UI state.
// Data: one snapshot per project from GET /api/plans, refreshed while a Plans
// view is mounted (slow timer, window focus, and at once when an agent's
// polyth_plans call lands). UI state (shown, geometry, chosen plan, view) is a
// presentation preference kept in localStorage, never in session history.
import { useSyncExternalStore } from "react";
import { createApiTransport, type Unregister, type WebPackageHost } from "@polyth/web-sdk";
import {
  PLANS_API,
  PLANS_TOOL_NAME,
  type Plan,
  type PlanItemInput,
  type PlanOp,
  type PlansSnapshot,
} from "../src/model.ts";

const api = createApiTransport();
const POLL_MS = 5_000;

// ---- data -------------------------------------------------------------------

export interface ProjectPlansState {
  snapshot: PlansSnapshot | null;
  error: string | null;
  loading: boolean;
}

const EMPTY: ProjectPlansState = { snapshot: null, error: null, loading: true };
const states = new Map<string, ProjectPlansState>();
const listeners = new Set<() => void>();
const inflight = new Map<string, Promise<void>>();
const watchers = new Map<string, number>();
let sessionHint: string | null = null;

const emit = (): void => { for (const listener of listeners) listener(); };
const set = (projectId: string, patch: Partial<ProjectPlansState>): void => {
  states.set(projectId, { ...(states.get(projectId) ?? EMPTY), ...patch });
  emit();
};

const query = (projectId: string, since?: number): string => {
  const params = new URLSearchParams({ projectId });
  if (sessionHint) params.set("sessionId", sessionHint);
  if (since !== undefined) params.set("since", String(since));
  return `${PLANS_API}?${params.toString()}`;
};

export function refreshPlans(projectId: string): Promise<void> {
  const running = inflight.get(projectId);
  if (running) return running;
  const since = states.get(projectId)?.snapshot?.revision;
  const run = api.get<PlansSnapshot | { unchanged: true; revision: number }>(query(projectId, since))
    .then((result) => {
      if ("unchanged" in result && result.unchanged) {
        if (states.get(projectId)?.loading) set(projectId, { loading: false, error: null });
        return;
      }
      set(projectId, { snapshot: result as PlansSnapshot, error: null, loading: false });
    })
    .catch((cause: unknown) => {
      set(projectId, { error: cause instanceof Error ? cause.message : String(cause), loading: false });
    })
    .finally(() => { inflight.delete(projectId); });
  inflight.set(projectId, run);
  return run;
}

/** Keep `projectId` fresh while at least one view watches it. */
export function watchProject(projectId: string, sessionId: string | null): Unregister {
  if (sessionHint !== sessionId) {
    sessionHint = sessionId;
    // A different chat may see different chat-only plans: refetch fully.
    const state = states.get(projectId);
    if (state?.snapshot) states.set(projectId, { ...state, snapshot: { ...state.snapshot, revision: -1 } });
  }
  watchers.set(projectId, (watchers.get(projectId) ?? 0) + 1);
  void refreshPlans(projectId);
  return () => {
    const count = (watchers.get(projectId) ?? 1) - 1;
    if (count <= 0) watchers.delete(projectId); else watchers.set(projectId, count);
  };
}

/** One page-wide timer, focus listener and agent-tool listener. */
export function connectPlans(host: WebPackageHost): Unregister {
  const tick = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    for (const projectId of watchers.keys()) void refreshPlans(projectId);
  };
  const timer = setInterval(tick, POLL_MS);
  const onVisible = (): void => { if (document.visibilityState === "visible") tick(); };
  document.addEventListener("visibilitychange", onVisible);
  const offEvents = host.sessions.subscribeEvents((event) => {
    // An agent's plans call names the tool; its result means the change is stored.
    if (event.type !== "tool/result") return;
    const tool = (event.data as { tool?: unknown }).tool;
    if (typeof tool === "string" && tool.includes(PLANS_TOOL_NAME)) tick();
  });
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
    offEvents();
  };
}

const subscribe = (listener: () => void): Unregister => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useProjectPlans(projectId: string | null): ProjectPlansState {
  return useSyncExternalStore(subscribe, () => (projectId ? states.get(projectId) ?? EMPTY : EMPTY));
}

const replacePlan = (projectId: string, plan: Plan): void => {
  const state = states.get(projectId);
  if (!state?.snapshot) return;
  const plans = state.snapshot.plans.some((entry) => entry.id === plan.id)
    ? state.snapshot.plans.map((entry) => (entry.id === plan.id ? plan : entry))
    : [...state.snapshot.plans, plan];
  set(projectId, { snapshot: { ...state.snapshot, plans } });
};

const dropPlan = (projectId: string, planId: string): void => {
  const state = states.get(projectId);
  if (!state?.snapshot) return;
  set(projectId, { snapshot: { ...state.snapshot, plans: state.snapshot.plans.filter((plan) => plan.id !== planId) } });
};

/** Apply locally first so a check feels instant; the server answer wins. */
export async function applyPlanOps(projectId: string, plan: Plan, ops: PlanOp[], optimistic?: Plan): Promise<{ plan: Plan; added: string[] }> {
  if (optimistic) replacePlan(projectId, optimistic);
  try {
    const result = await api.post<{ plan: Plan; added: string[] }>(`${PLANS_API}/${encodeURIComponent(plan.id)}/ops`, { projectId, ops });
    replacePlan(projectId, result.plan);
    return result;
  } catch (cause) {
    replacePlan(projectId, plan);
    void refreshPlans(projectId);
    throw cause;
  }
}

export async function createPlanRequest(projectId: string, input: { title: string; sessionId: string | null; items?: PlanItemInput[] }): Promise<Plan> {
  const plan = await api.post<Plan>(PLANS_API, { projectId, ...input });
  replacePlan(projectId, plan);
  return plan;
}

export type PlanAction = "close" | "reopen" | "to-project";

export async function planAction(projectId: string, planId: string, action: PlanAction): Promise<Plan> {
  const plan = await api.post<Plan>(`${PLANS_API}/${encodeURIComponent(planId)}/${action}`, { projectId });
  replacePlan(projectId, plan);
  return plan;
}

export async function duplicatePlanRequest(projectId: string, planId: string, sessionId: string | null): Promise<Plan> {
  const plan = await api.post<Plan>(`${PLANS_API}/${encodeURIComponent(planId)}/duplicate`, { projectId, sessionId });
  replacePlan(projectId, plan);
  return plan;
}

export async function deletePlanRequest(projectId: string, planId: string): Promise<void> {
  await api.delete(`${PLANS_API}/${encodeURIComponent(planId)}?projectId=${encodeURIComponent(projectId)}`);
  dropPlan(projectId, planId);
}

export async function linkChat(projectId: string, planId: string, itemId: string, sessionId: string): Promise<void> {
  await api.post(`${PLANS_API}/link`, { projectId, planId, itemId, sessionId });
  void refreshPlans(projectId);
}

// ---- UI state ---------------------------------------------------------------

export type PlansView = "focus" | "list";

export interface CardGeometry {
  /** Distance from the anchored edges, px. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Which corner the card keeps its distance from, so it stays put when the
   *  window resizes. Dragging near an edge snaps (pins) it there. */
  anchor: "top-left" | "top-right" | "bottom-left" | "bottom-right";
}

export interface PlansUiState {
  /** Desktop floating card shown. */
  shown: boolean;
  view: PlansView;
  geometry: CardGeometry;
  /** Chosen plan per `${projectId}:${sessionId|"new"}`. */
  chosen: Record<string, string>;
  /** Collapsed stages per plan id. */
  collapsed: Record<string, string[]>;
  /** Phone sheet open (not persisted). */
  sheet: "closed" | "half" | "full";
}

const UI_KEY = "polyth.plans.ui.v1";
export const DEFAULT_GEOMETRY: CardGeometry = { x: 72, y: 88, w: 340, h: 420, anchor: "top-right" };
const DEFAULT_UI: PlansUiState = { shown: false, view: "focus", geometry: DEFAULT_GEOMETRY, chosen: {}, collapsed: {}, sheet: "closed" };

const readUi = (): PlansUiState => {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(UI_KEY);
    if (!raw) return DEFAULT_UI;
    const parsed = JSON.parse(raw) as Partial<PlansUiState>;
    const geometry = { ...DEFAULT_GEOMETRY, ...(parsed.geometry ?? {}) };
    return {
      ...DEFAULT_UI,
      shown: parsed.shown === true,
      view: parsed.view === "list" ? "list" : "focus",
      geometry,
      chosen: parsed.chosen && typeof parsed.chosen === "object" ? parsed.chosen : {},
      collapsed: parsed.collapsed && typeof parsed.collapsed === "object" ? parsed.collapsed : {},
    };
  } catch {
    return DEFAULT_UI;
  }
};

let ui: PlansUiState = readUi();
const uiListeners = new Set<() => void>();

export function getUi(): PlansUiState { return ui; }

export function updateUi(patch: Partial<PlansUiState> | ((current: PlansUiState) => Partial<PlansUiState>)): void {
  const next = { ...ui, ...(typeof patch === "function" ? patch(ui) : patch) };
  ui = next;
  try {
    const { sheet: _sheet, ...persisted } = next;
    localStorage.setItem(UI_KEY, JSON.stringify(persisted));
  } catch {
    // Storage full or blocked: the preference lasts for this tab only.
  }
  for (const listener of uiListeners) listener();
}

const subscribeUi = (listener: () => void): Unregister => {
  uiListeners.add(listener);
  return () => uiListeners.delete(listener);
};

export function usePlansUi(): PlansUiState {
  return useSyncExternalStore(subscribeUi, getUi);
}

export const chosenKey = (projectId: string, sessionId: string | null): string => `${projectId}:${sessionId ?? "new"}`;

/** Open plans this chat sees: its own chat plans first, then project plans,
 *  each newest first. */
export function visiblePlans(snapshot: PlansSnapshot | null, sessionId: string | null): Plan[] {
  if (!snapshot) return [];
  const open = snapshot.plans.filter((plan) => plan.status === "open");
  const mine = open.filter((plan) => plan.sessionId !== null && plan.sessionId === sessionId);
  const project = open.filter((plan) => plan.sessionId === null);
  const byRecent = (a: Plan, b: Plan): number => b.updatedAt - a.updatedAt;
  return [...mine.sort(byRecent), ...project.sort(byRecent)];
}

export function historyPlans(snapshot: PlansSnapshot | null): Plan[] {
  if (!snapshot) return [];
  return snapshot.plans
    .filter((plan) => plan.status === "closed")
    .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt));
}

/** The plan this chat shows: the chosen one if it still exists, else the
 *  first visible open plan. A chosen closed plan stays (read-only view). */
export function currentPlan(snapshot: PlansSnapshot | null, projectId: string, sessionId: string | null, state: PlansUiState): Plan | null {
  if (!snapshot) return null;
  const chosenId = state.chosen[chosenKey(projectId, sessionId)];
  const chosen = chosenId ? snapshot.plans.find((plan) => plan.id === chosenId) : undefined;
  if (chosen && (chosen.sessionId === null || chosen.sessionId === sessionId)) return chosen;
  return visiblePlans(snapshot, sessionId)[0] ?? null;
}

export function choosePlan(projectId: string, sessionId: string | null, planId: string): void {
  updateUi((current) => ({ chosen: { ...current.chosen, [chosenKey(projectId, sessionId)]: planId } }));
}

// ---- start chat from an item --------------------------------------------------

export interface PendingLink { projectId: string; planId: string; itemId: string; at: number }
let pendingLink: PendingLink | null = null;

export function setPendingLink(link: PendingLink | null): void { pendingLink = link; }

/** Taken once by the composer's start step for a new chat in the project. */
export function takePendingLink(projectId: string): PendingLink | null {
  const link = pendingLink;
  // A link older than an hour is a forgotten draft, not this send.
  if (!link || link.projectId !== projectId || Date.now() - link.at > 3_600_000) return null;
  pendingLink = null;
  return link;
}
