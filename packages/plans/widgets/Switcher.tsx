// Choosing a plan: the open plans this chat sees, History in one row, and a
// new plan. Plan actions (rename, move to project, close, delete) live on each
// row's menu so the plan's own header stays calm.
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { WebPackageHost, WebMenuEntry } from "@polyth/web-sdk";
import { planProgress, type Plan, type PlansSnapshot } from "../src/model.ts";
import {
  applyPlanOps,
  choosePlan,
  createPlanRequest,
  deletePlanRequest,
  duplicatePlanRequest,
  historyPlans,
  planAction,
  visiblePlans,
} from "./client.ts";
import { iconFor, showError } from "./context.ts";
import type { PlansT } from "./strings.ts";

interface SwitcherProps {
  host: WebPackageHost;
  t: PlansT;
  projectId: string;
  sessionId: string | null;
  snapshot: PlansSnapshot | null;
  currentId: string | null;
  onDone: () => void;
  onHistory: () => void;
  onNew: () => void;
}

export function Switcher(props: SwitcherProps) {
  const { host, t, projectId, sessionId, snapshot, currentId, onDone, onHistory, onNew } = props;
  const plans = visiblePlans(snapshot, sessionId);
  const closed = historyPlans(snapshot).length;
  const icon = iconFor(host);
  const Plus = icon("PlusIcon");
  const ChevronRight = icon("ChevronRightIcon");
  return (
    <div className="plans-switcher">
      {plans.length > 0 && <div className="plans-section-label">{t("openPlans")}</div>}
      {plans.map((plan) => (
        <PlanRow key={plan.id} {...props} plan={plan} current={plan.id === currentId}
          onPick={() => { choosePlan(projectId, sessionId, plan.id); onDone(); }} />
      ))}
      {plans.length === 0 && (
        <div className="plans-empty">
          <div className="plans-empty-title">{t("noPlans")}</div>
          <div className="plans-empty-hint">{t("noPlansHint")}</div>
        </div>
      )}
      <div className="plans-switcher-foot">
        <button type="button" className="plans-menu-row" onClick={onNew}>
          <Plus size={16} aria-hidden="true" />
          <span>{t("newPlan")}</span>
        </button>
        <button type="button" className="plans-menu-row" onClick={onHistory}>
          <span className="plans-menu-row-spacer" aria-hidden="true" />
          <span>{t("history")}</span>
          {closed > 0 && <span className="plans-count">{closed}</span>}
          <ChevronRight size={15} aria-hidden="true" className="plans-menu-row-end" />
        </button>
      </div>
    </div>
  );
}

function PlanRow({ host, t, projectId, plan, current, onPick }: SwitcherProps & { plan: Plan; current: boolean; onPick: () => void }) {
  const icon = iconFor(host);
  const More = icon("MoreIcon");
  const Check = icon("CheckIcon");
  const { Menu } = host.ui.components;
  const [renaming, setRenaming] = useState(false);
  const progress = planProgress(plan.items);
  const run = (action: string, work: () => Promise<unknown>): void => {
    void work().catch((cause: unknown) => showError(host, action, cause));
  };
  const entries: WebMenuEntry[] = [
    { id: "rename", label: t("rename"), icon: icon("EditIcon"), onSelect: () => setRenaming(true) },
    ...(plan.sessionId ? [{ id: "project", label: t("moveToProject"), icon: icon("SharedIcon"), onSelect: () => run(t("moveToProject"), () => planAction(projectId, plan.id, "to-project")) }] : []),
    { id: "close", label: t("closePlan"), icon: icon("ArchiveIcon"), onSelect: () => run(t("closePlan"), () => planAction(projectId, plan.id, "close")) },
    "separator",
    {
      id: "delete", label: t("deletePlan"), icon: icon("DeleteIcon"), danger: true,
      onSelect: () => run(t("deletePlan"), async () => {
        const ok = host.ui.confirm
          ? await host.ui.confirm(t("deletePlanConfirm", { title: plan.title }), { confirmLabel: t("delete"), destructive: true })
          : true;
        if (ok) await deletePlanRequest(projectId, plan.id);
      }),
    },
  ];
  if (renaming) {
    return <RenameRow host={host} t={t} initial={plan.title} onCancel={() => setRenaming(false)}
      onSave={(title) => { setRenaming(false); run(t("rename"), () => applyPlanOps(projectId, plan, [{ op: "rename", title }])); }} />;
  }
  return (
    <div className="plans-plan-row" data-current={current || undefined}>
      <button type="button" className="plans-plan-pick" onClick={onPick} aria-current={current || undefined}>
        <span className="plans-plan-mark" aria-hidden="true">{current ? <Check size={15} /> : null}</span>
        <span className="plans-plan-title">{plan.title}</span>
        {plan.sessionId && <span className="plans-badge">{t("scopeChatBadge")}</span>}
        <span className="plans-count">{progress.done}/{progress.total}</span>
      </button>
      <Menu label={t("planMenu")} align="end" entries={entries}>
        {(trigger) => (
          <button {...trigger} type="button" className="plans-icon-btn plans-more" aria-label={t("planMenu")}>
            <More size={16} aria-hidden="true" />
          </button>
        )}
      </Menu>
    </div>
  );
}

function RenameRow({ host, t, initial, onSave, onCancel }: { host: WebPackageHost; t: PlansT; initial: string; onSave: (title: string) => void; onCancel: () => void }) {
  const { TextInput } = host.ui.components;
  const [value, setValue] = useState(initial);
  return (
    <form className="plans-rename" onSubmit={(event) => { event.preventDefault(); if (value.trim()) onSave(value.trim()); }}>
      <TextInput autoFocus uiSize="sm" value={value} maxLength={200} aria-label={t("rename")}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } }}
        onBlur={() => (value.trim() && value.trim() !== initial ? onSave(value.trim()) : onCancel())} />
    </form>
  );
}

export function History({ host, t, projectId, sessionId, snapshot, onOpen }: {
  host: WebPackageHost;
  t: PlansT;
  projectId: string;
  sessionId: string | null;
  snapshot: PlansSnapshot | null;
  onOpen: (planId: string) => void;
}) {
  const plans = historyPlans(snapshot);
  const icon = iconFor(host);
  const More = icon("MoreIcon");
  const { Menu } = host.ui.components;
  const date = new Intl.DateTimeFormat(host.ui.locale.get(), { day: "numeric", month: "short" });
  const run = (action: string, work: () => Promise<unknown>): void => {
    void work().catch((cause: unknown) => showError(host, action, cause));
  };
  if (plans.length === 0) {
    return <div className="plans-empty"><div className="plans-empty-hint">{t("historyEmpty")}</div></div>;
  }
  return (
    <div className="plans-switcher">
      {plans.map((plan) => {
        const progress = planProgress(plan.items);
        const entries: WebMenuEntry[] = [
          { id: "reopen", label: t("reopen"), onSelect: () => run(t("reopen"), async () => { await planAction(projectId, plan.id, "reopen"); choosePlan(projectId, sessionId, plan.id); onOpen(plan.id); }) },
          { id: "copy", label: t("copyAsNew"), icon: icon("CopyIcon"), onSelect: () => run(t("copyAsNew"), async () => {
            const copy = await duplicatePlanRequest(projectId, plan.id, plan.sessionId === null ? null : sessionId);
            choosePlan(projectId, sessionId, copy.id);
            onOpen(copy.id);
          }) },
          "separator",
          { id: "delete", label: t("deletePlan"), icon: icon("DeleteIcon"), danger: true, onSelect: () => run(t("deletePlan"), async () => {
            const ok = host.ui.confirm ? await host.ui.confirm(t("deletePlanConfirm", { title: plan.title }), { confirmLabel: t("delete"), destructive: true }) : true;
            if (ok) await deletePlanRequest(projectId, plan.id);
          }) },
        ];
        return (
          <div className="plans-plan-row" key={plan.id}>
            <button type="button" className="plans-plan-pick" onClick={() => { choosePlan(projectId, sessionId, plan.id); onOpen(plan.id); }}>
              <span className="plans-plan-mark" aria-hidden="true" />
              <span className="plans-plan-title">{plan.title}</span>
              <span className="plans-plan-meta">{t("closedOn", { date: date.format(new Date(plan.closedAt ?? plan.updatedAt)) })}</span>
              <span className="plans-count">{progress.done}/{progress.total}</span>
            </button>
            <Menu label={t("planMenu")} align="end" entries={entries}>
              {(trigger) => (
                <button {...trigger} type="button" className="plans-icon-btn plans-more" aria-label={t("planMenu")}>
                  <More size={16} aria-hidden="true" />
                </button>
              )}
            </Menu>
          </div>
        );
      })}
    </div>
  );
}

export function NewPlan({ host, t, projectId, sessionId, onCreated, onCancel }: {
  host: WebPackageHost;
  t: PlansT;
  projectId: string;
  sessionId: string | null;
  onCreated: (plan: Plan) => void;
  onCancel: () => void;
}) {
  const { Button, TextInput } = host.ui.components;
  const [title, setTitle] = useState("");
  const [scope, setScope] = useState<"project" | "chat">("project");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      const plan = await createPlanRequest(projectId, { title: title.trim(), sessionId: scope === "chat" ? sessionId : null });
      choosePlan(projectId, sessionId, plan.id);
      onCreated(plan);
    } catch (cause) {
      showError(host, t("newPlan"), cause);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="plans-new" onSubmit={(event) => { void submit(event); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } }}>
      <label className="plans-new-label" htmlFor="plans-new-title">{t("newPlanTitle")}</label>
      <TextInput id="plans-new-title" ref={input} value={title} maxLength={200} placeholder={t("newPlanPlaceholder")}
        onChange={(event) => setTitle(event.target.value)} />
      <div className="plans-scope" role="radiogroup" aria-label={t("newPlanTitle")}>
        <button type="button" role="radio" aria-checked={scope === "project"} className="plans-scope-option" onClick={() => setScope("project")}>
          {t("scopeProject")}
        </button>
        <button type="button" role="radio" aria-checked={scope === "chat"} className="plans-scope-option" disabled={!sessionId} onClick={() => setScope("chat")}>
          {t("scopeChat")}
        </button>
      </div>
      <div className="plans-editor-actions">
        <Button type="button" size="sm" variant="quiet" onClick={onCancel}>{t("cancel")}</Button>
        <Button type="submit" size="sm" variant="primary" busy={busy} disabled={!title.trim()}>{t("create")}</Button>
      </div>
    </form>
  );
}
