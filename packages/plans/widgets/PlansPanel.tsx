// The Plans panel: header (plan name, count, view toggle, hide) and its views.
// The floating card on a desktop and the sheet on a phone both render it.
import { useEffect, useMemo, useState, type HTMLAttributes } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { findItem, planProgress, type Plan } from "../src/model.ts";
import { choosePlan, currentPlan, duplicatePlanRequest, planAction, refreshPlans, updateUi, usePlansUi, useProjectPlans, watchProject } from "./client.ts";
import { iconFor, makeApply, makeStartChat, PanelCtx, showError, type PanelContext } from "./context.ts";
import { FocusView } from "./FocusView.tsx";
import { ListView } from "./ListView.tsx";
import { History, NewPlan, Switcher } from "./Switcher.tsx";
import type { PlansT } from "./strings.ts";

type Route = "plan" | "switcher" | "history" | "new";

export interface PlansPanelProps {
  host: WebPackageHost;
  t: PlansT;
  projectId: string | null;
  sessionId: string | null;
  mode: "card" | "sheet";
  onMinimize?: () => void;
  /** Pointer handlers that make the header a drag handle (card only). */
  headerProps?: HTMLAttributes<HTMLElement>;
}

export function PlansPanel({ host, t, projectId, sessionId, mode, onMinimize, headerProps }: PlansPanelProps) {
  const ui = usePlansUi();
  const state = useProjectPlans(projectId);
  const [route, setRoute] = useState<Route>("plan");
  const [drill, setDrill] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const icon = iconFor(host);
  const Minus = icon("MinusIcon");
  const ChevronDown = icon("ChevronDownIcon");
  const ChevronLeft = icon("ChevronLeftIcon");
  const ListIcon = icon("ListViewIcon");
  const FocusIcon = icon("TasksIcon");

  useEffect(() => (projectId ? watchProject(projectId, sessionId) : undefined), [projectId, sessionId]);
  const plan = projectId ? currentPlan(state.snapshot, projectId, sessionId, ui) : null;
  useEffect(() => { setDrill([]); setExpanded(null); }, [plan?.id]);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1_400);
    return () => clearTimeout(timer);
  }, [copied]);

  const ctx = useMemo<PanelContext | null>(() => {
    if (!plan || !projectId) return null;
    return {
      host, t, projectId, sessionId, plan,
      readOnly: plan.status !== "open",
      apply: makeApply(host, projectId, plan, t),
      startChat: makeStartChat(host, projectId, plan, t),
      copy: (text) => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => undefined); },
      icon,
    };
    // `icon` is stable per host.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, t, projectId, sessionId, plan]);

  const view = mode === "sheet" ? (ui.sheet === "full" ? "list" : "focus") : ui.view;
  const effectiveView = plan && plan.status !== "open" ? "list" : view;
  const setView = (next: "focus" | "list"): void => {
    if (mode === "sheet") updateUi({ sheet: next === "list" ? "full" : "half" });
    else updateUi({ view: next });
  };
  const openItem = (itemId: string): void => {
    if (!plan) return;
    const found = findItem(plan.items, itemId);
    // Drill so the item sits at most one level under the shown level.
    const ancestors = found ? found.path.map((entry) => entry.id) : [];
    setDrill(ancestors.length > 1 ? ancestors.slice(0, ancestors.length - 1) : []);
    setExpanded(itemId);
    setView("list");
  };
  const closePlan = (): void => {
    if (!plan || !projectId) return;
    void planAction(projectId, plan.id, "close").catch((cause: unknown) => showError(host, t("closePlan"), cause));
  };

  const progress = plan ? planProgress(plan.items) : null;
  const backTitle = route === "history" ? t("history") : route === "new" ? t("newPlan") : t("choosePlan");

  let body;
  if (!projectId) {
    body = <div className="plans-empty"><div className="plans-empty-hint">{t("noProject")}</div></div>;
  } else if (state.loading && !state.snapshot) {
    body = <div className="plans-empty"><div className="plans-empty-hint">{t("loading")}</div></div>;
  } else if (state.error && !state.snapshot) {
    body = (
      <div className="plans-empty">
        <div className="plans-empty-hint">{t("unavailable")}</div>
        <button type="button" className="plans-link" onClick={() => { void refreshPlans(projectId); }}>{t("retry")}</button>
      </div>
    );
  } else if (route === "switcher" || (route === "plan" && !plan)) {
    body = (
      <Switcher host={host} t={t} projectId={projectId} sessionId={sessionId} snapshot={state.snapshot}
        currentId={plan?.id ?? null} onDone={() => setRoute("plan")} onHistory={() => setRoute("history")} onNew={() => setRoute("new")} />
    );
  } else if (route === "history") {
    body = <History host={host} t={t} projectId={projectId} sessionId={sessionId} snapshot={state.snapshot} onOpen={() => setRoute("plan")} />;
  } else if (route === "new") {
    body = <NewPlan host={host} t={t} projectId={projectId} sessionId={sessionId} onCreated={() => setRoute("plan")} onCancel={() => setRoute(plan ? "plan" : "switcher")} />;
  } else if (ctx && plan) {
    body = (
      <PanelCtx.Provider value={ctx}>
        {plan.status !== "open" && <ClosedBanner plan={plan} host={host} t={t} projectId={projectId} sessionId={sessionId} />}
        {effectiveView === "focus"
          ? <FocusView onOpenItem={openItem} onShowList={() => setView("list")} onClose={closePlan} />
          : <ListView drill={drill} onDrill={(path) => { setDrill(path); setExpanded(null); }} expanded={expanded} onExpand={setExpanded} />}
      </PanelCtx.Provider>
    );
  }

  const onPlanRoute = route === "plan" && plan !== null;
  return (
    <div className="plans-panel" data-mode={mode} data-view={effectiveView}>
      <header className="plans-head" {...headerProps}>
        {onPlanRoute ? (
          <button type="button" className="plans-title" onClick={() => setRoute("switcher")} aria-haspopup="true" title={t("choosePlan")}>
            <span className="plans-title-text">{plan.title}</span>
            <ChevronDown size={14} aria-hidden="true" className="plans-title-chevron" />
          </button>
        ) : route !== "plan" && plan ? (
          <button type="button" className="plans-title plans-title--back" onClick={() => setRoute(route === "history" || route === "new" ? "switcher" : "plan")}>
            <ChevronLeft size={16} aria-hidden="true" />
            <span className="plans-title-text">{backTitle}</span>
          </button>
        ) : route === "history" || route === "new" ? (
          <button type="button" className="plans-title plans-title--back" onClick={() => setRoute("switcher")}>
            <ChevronLeft size={16} aria-hidden="true" />
            <span className="plans-title-text">{backTitle}</span>
          </button>
        ) : (
          <span className="plans-title plans-title--static"><span className="plans-title-text">{t("title")}</span></span>
        )}
        {onPlanRoute && progress && progress.total > 0 && (
          <span className="plans-count plans-head-count" aria-label={t("progress", progress)}>{progress.done}/{progress.total}</span>
        )}
        <span className="plans-head-spacer" />
        {copied && <span className="plans-copied" role="status">{t("copied")}</span>}
        {onPlanRoute && plan.status === "open" && (
          <button
            type="button"
            className="plans-icon-btn"
            aria-label={effectiveView === "focus" ? t("showList") : t("showFocus")}
            title={effectiveView === "focus" ? t("showList") : t("showFocus")}
            onClick={() => setView(effectiveView === "focus" ? "list" : "focus")}
          >
            {effectiveView === "focus" ? <ListIcon size={16} aria-hidden="true" /> : <FocusIcon size={16} aria-hidden="true" />}
          </button>
        )}
        {onMinimize && (
          <button type="button" className="plans-icon-btn" aria-label={t("minimize")} title={t("minimize")} onClick={onMinimize}>
            <Minus size={16} aria-hidden="true" />
          </button>
        )}
      </header>
      <div className="plans-body">{body}</div>
    </div>
  );
}

function ClosedBanner({ plan, host, t, projectId, sessionId }: { plan: Plan; host: WebPackageHost; t: PlansT; projectId: string; sessionId: string | null }) {
  const date = new Intl.DateTimeFormat(host.ui.locale.get(), { day: "numeric", month: "short" });
  const run = (action: string, work: () => Promise<unknown>): void => { void work().catch((cause: unknown) => showError(host, action, cause)); };
  return (
    <div className="plans-closed">
      <span>{t("closedOn", { date: date.format(new Date(plan.closedAt ?? plan.updatedAt)) })}</span>
      <span className="plans-head-spacer" />
      <button type="button" className="plans-link" onClick={() => run(t("reopen"), () => planAction(projectId, plan.id, "reopen"))}>{t("reopen")}</button>
      <button type="button" className="plans-link" onClick={() => run(t("copyAsNew"), async () => {
        const copy = await duplicatePlanRequest(projectId, plan.id, plan.sessionId === null ? null : sessionId);
        choosePlan(projectId, sessionId, copy.id);
      })}>{t("copyAsNew")}</button>
    </div>
  );
}
