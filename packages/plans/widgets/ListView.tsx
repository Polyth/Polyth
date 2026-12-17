// List: the whole plan, in the manner of a quiet reminders list. Top-level
// items with steps read as stages; a step with steps of its own opens by
// drilling in (with a breadcrumb) so a narrow window never indents past two
// levels. A row opens in place to show what the step carries.
import { useEffect, useRef, useState } from "react";
import type { WebMenuEntry } from "@polyth/web-sdk";
import { findItem, isComplete, liveChildren, planProgress, removedItems, type PlanItem } from "../src/model.ts";
import { usePlansUi, updateUi } from "./client.ts";
import { hasLiveChildren, usePanel } from "./context.ts";
import { AddRow, ChatLinks, CheckButton, ItemEditor, ItemPills } from "./ItemParts.tsx";

export function ListView({ drill, onDrill, expanded, onExpand }: {
  drill: string[];
  onDrill: (path: string[]) => void;
  expanded: string | null;
  onExpand: (id: string | null) => void;
}) {
  const { plan, t, icon, readOnly } = usePanel();
  const ChevronLeft = icon("ChevronLeftIcon");
  const root = drill.length > 0 ? findItem(plan.items, drill[drill.length - 1]!)?.item ?? null : null;
  const level = liveChildren(root ? root.children : plan.items);
  const scroller = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!expanded) return;
    const row = scroller.current?.querySelector<HTMLElement>(`[data-item="${CSS.escape(expanded)}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [expanded]);

  return (
    <div className="plans-list" ref={scroller}>
      {root && (
        <nav className="plans-crumbs" aria-label={t("back")}>
          <button type="button" className="plans-crumb-back" onClick={() => onDrill(drill.slice(0, -1))} aria-label={t("back")}>
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <button type="button" className="plans-crumb" onClick={() => onDrill([])}>{plan.title}</button>
          {drill.map((id, index) => {
            const item = findItem(plan.items, id)?.item;
            if (!item) return null;
            const last = index === drill.length - 1;
            return (
              <span key={id} className="plans-crumb-part">
                <span className="plans-crumb-sep" aria-hidden="true">›</span>
                {last
                  ? <span className="plans-crumb plans-crumb--current" aria-current="page">{item.text}</span>
                  : <button type="button" className="plans-crumb" onClick={() => onDrill(drill.slice(0, index + 1))}>{item.text}</button>}
              </span>
            );
          })}
        </nav>
      )}

      {level.map((item) => hasLiveChildren(item)
        ? <Stage key={item.id} item={item} drill={drill} onDrill={onDrill} expanded={expanded} onExpand={onExpand} />
        : <Step key={item.id} item={item} depth={0} drill={drill} onDrill={onDrill} expanded={expanded} onExpand={onExpand} />)}

      {level.length === 0 && !readOnly && (
        <div className="plans-empty plans-empty--inline">
          <div className="plans-empty-title">{t("emptyPlan")}</div>
        </div>
      )}
      <AddRow parentId={root ? root.id : null} />
      {!root && <RemovedReview />}
    </div>
  );
}

function itemMenu(ctx: ReturnType<typeof usePanel>, item: PlanItem, actions: { edit: () => void; addInside: () => void }): WebMenuEntry[] {
  const { t, apply, plan, startChat } = ctx;
  const found = findItem(plan.items, item.id);
  const index = found?.index ?? 0;
  const siblings = found?.siblings ?? [];
  const parentId = found?.parent?.id ?? null;
  return [
    { id: "chat", label: t("startChat"), icon: ctx.icon("NewChatIcon"), onSelect: () => { if (found) startChat(found); } },
    { id: "edit", label: t("edit"), icon: ctx.icon("EditIcon"), onSelect: actions.edit },
    { id: "inside", label: t("addInside"), icon: ctx.icon("PlusIcon"), onSelect: actions.addInside },
    "separator",
    { id: "up", label: t("moveUp"), icon: ctx.icon("ChevronUpIcon"), disabled: index === 0,
      onSelect: () => { void apply([{ op: "move", itemId: item.id, parentId, index: index - 1 }]); } },
    { id: "down", label: t("moveDown"), icon: ctx.icon("ChevronDownIcon"), disabled: index >= siblings.length - 1,
      onSelect: () => { void apply([{ op: "move", itemId: item.id, parentId, index: index + 1 }]); } },
    "separator",
    { id: "delete", label: t("deleteStep"), icon: ctx.icon("DeleteIcon"), danger: true,
      onSelect: () => { void apply([{ op: "remove", itemId: item.id }]); } },
  ];
}

function MoreMenu({ item, onEdit, onAddInside }: { item: PlanItem; onEdit: () => void; onAddInside: () => void }) {
  const ctx = usePanel();
  const { Menu } = ctx.host.ui.components;
  const More = ctx.icon("MoreIcon");
  if (ctx.readOnly) return null;
  return (
    <Menu label={ctx.t("itemMenu")} align="end" entries={itemMenu(ctx, item, { edit: onEdit, addInside: onAddInside })}>
      {(trigger) => (
        <button {...trigger} type="button" className="plans-icon-btn plans-more" aria-label={ctx.t("itemMenu")}>
          <More size={16} aria-hidden="true" />
        </button>
      )}
    </Menu>
  );
}

function Stage({ item, drill, onDrill, expanded, onExpand }: {
  item: PlanItem;
  drill: string[];
  onDrill: (path: string[]) => void;
  expanded: string | null;
  onExpand: (id: string | null) => void;
}) {
  const { plan, t, icon } = usePanel();
  const ui = usePlansUi();
  const ChevronDown = icon("ChevronDownIcon");
  const collapsed = (ui.collapsed[plan.id] ?? []).includes(item.id);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const progress = planProgress(item.children);
  const complete = isComplete(item);
  const toggle = (): void => updateUi((current) => {
    const list = current.collapsed[plan.id] ?? [];
    const next = list.includes(item.id) ? list.filter((id) => id !== item.id) : [...list, item.id];
    return { collapsed: { ...current.collapsed, [plan.id]: next } };
  });
  return (
    <section className="plans-stage" data-item={item.id} data-collapsed={collapsed || undefined} data-complete={complete || undefined}>
      {editing ? <ItemEditor item={item} onDone={() => setEditing(false)} /> : (
        <div className="plans-stage-head">
          <button type="button" className="plans-stage-toggle" aria-expanded={!collapsed} onClick={toggle}>
            <ChevronDown size={14} aria-hidden="true" className="plans-stage-chevron" />
            <span className="plans-stage-title">{item.text}</span>
            <span className="plans-count" aria-label={t("progress", progress)}>{progress.done}/{progress.total}</span>
          </button>
          <MoreMenu item={item} onEdit={() => setEditing(true)} onAddInside={() => { if (collapsed) toggle(); setAdding(true); }} />
        </div>
      )}
      {!collapsed && (
        <div className="plans-stage-body">
          {item.note && !editing && <p className="plans-stage-note">{item.note}</p>}
          {liveChildren(item.children).map((child) => (
            <Step key={child.id} item={child} depth={1} drill={drill} onDrill={onDrill} expanded={expanded} onExpand={onExpand} />
          ))}
          {adding ? <AddRowOpen parentId={item.id} onClose={() => setAdding(false)} /> : <AddRow parentId={item.id} depth={1} />}
        </div>
      )}
    </section>
  );
}

/** An add row that starts open (from a menu's "Add a step inside"). */
function AddRowOpen({ parentId, onClose }: { parentId: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>(".plans-add")?.click(); }, []);
  return <div ref={ref} onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onClose(); }}><AddRow parentId={parentId} depth={1} /></div>;
}

function Step({ item, depth, drill, onDrill, expanded, onExpand }: {
  item: PlanItem;
  depth: number;
  drill: string[];
  onDrill: (path: string[]) => void;
  expanded: string | null;
  onExpand: (id: string | null) => void;
}) {
  const ctx = usePanel();
  const { t, icon, startChat, plan } = ctx;
  const { Button } = ctx.host.ui.components;
  const ChevronRight = icon("ChevronRightIcon");
  const NewChat = icon("NewChatIcon");
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const open = expanded === item.id;
  const nested = hasLiveChildren(item);
  const progress = nested ? planProgress(item.children) : null;
  const hasDetails = Boolean(item.note || item.fields?.length || item.files?.length || item.chats?.length);
  const drillIn = (): void => {
    const location = findItem(plan.items, item.id);
    onDrill(location ? [...location.path.map((entry) => entry.id), item.id] : [...drill, item.id]);
  };

  if (editing) {
    return <div className="plans-row-wrap" data-item={item.id} data-depth={depth}><ItemEditor item={item} onDone={() => setEditing(false)} /></div>;
  }
  return (
    <div className="plans-row-wrap" data-item={item.id} data-depth={depth} data-open={open || undefined}>
      <div className="plans-row" data-done={(!nested && item.done) || undefined}>
        {nested
          ? <span className="plans-group-dot" data-complete={isComplete(item) || undefined} aria-hidden="true" />
          : <CheckButton item={item} />}
        <button
          type="button"
          className="plans-row-text"
          aria-expanded={nested ? undefined : open}
          onClick={() => (nested ? drillIn() : onExpand(open ? null : item.id))}
        >
          {item.text}
          {!open && hasDetails && !nested && !item.done && <span className="plans-row-hint" aria-hidden="true" />}
        </button>
        {nested && progress && (
          <button type="button" className="plans-drill" onClick={drillIn} aria-label={item.text}>
            <span className="plans-count">{progress.done}/{progress.total}</span>
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        )}
        <MoreMenu item={item} onEdit={() => setEditing(true)} onAddInside={() => setAdding(true)} />
      </div>
      {open && (
        <div className="plans-detail">
          {item.note && <p className="plans-detail-note">{item.note}</p>}
          <ItemPills item={item} />
          <ChatLinks item={item} />
          {!ctx.readOnly && (
            <div className="plans-detail-actions">
              <Button size="sm" variant="quiet" iconStart={NewChat} onClick={() => { const found = findItem(plan.items, item.id); if (found) startChat(found); }}>
                {t("startChat")}
              </Button>
            </div>
          )}
        </div>
      )}
      {adding && <div className="plans-row-inner-add"><AddRowOpen parentId={item.id} onClose={() => setAdding(false)} /></div>}
    </div>
  );
}

function RemovedReview() {
  const { plan, t, apply, readOnly } = usePanel();
  const [open, setOpen] = useState(false);
  const removed = removedItems(plan.items);
  if (removed.length === 0 || readOnly) return null;
  return (
    <div className="plans-removed">
      <button type="button" className="plans-removed-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{t("removedByAgent", { count: removed.length })}</span>
        <span className="plans-link">{t("removedReview")}</span>
      </button>
      {open && removed.map((item) => (
        <div className="plans-removed-row" key={item.id}>
          <span className="plans-removed-text">{item.text}</span>
          <button type="button" className="plans-link" onClick={() => { void apply([{ op: "restore", itemId: item.id }]); }}>{t("restore")}</button>
          <button type="button" className="plans-link plans-link--danger" onClick={() => { void apply([{ op: "purge", itemId: item.id }]); }}>{t("confirmRemove")}</button>
        </div>
      ))}
    </div>
  );
}
