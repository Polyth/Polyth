// Focus: the step you are on, large, with Done and Start chat, and the next
// few steps under it. The default view of the small window and the sheet.
import { useEffect, useState } from "react";
import { findItem, liveChildren, planProgress, upcomingSteps, type PlanItem } from "../src/model.ts";
import { usePanel } from "./context.ts";
import { AddRow, ChatLinks, CheckButton, ItemPills } from "./ItemParts.tsx";

export function FocusView({ onOpenItem, onShowList, onClose }: {
  onOpenItem: (itemId: string) => void;
  onShowList: () => void;
  onClose: () => void;
}) {
  const ctx = usePanel();
  const { plan, t, apply, host, icon, startChat } = ctx;
  const { Button } = host.ui.components;
  const Check = icon("CheckIcon");
  const NewChat = icon("NewChatIcon");
  const [undo, setUndo] = useState<{ id: string; text: string } | null>(null);
  useEffect(() => {
    if (!undo) return undefined;
    const timer = setTimeout(() => setUndo(null), 5_000);
    return () => clearTimeout(timer);
  }, [undo]);

  const steps = upcomingSteps(plan.items, 4);
  const current = steps[0] ?? null;
  const progress = planProgress(plan.items);

  if (liveChildren(plan.items).length === 0) {
    return (
      <div className="plans-focus plans-focus--empty">
        <div className="plans-empty">
          <div className="plans-empty-title">{t("emptyPlan")}</div>
          <div className="plans-empty-hint">{t("emptyPlanHint")}</div>
        </div>
        <AddRow parentId={null} />
      </div>
    );
  }

  if (!current) {
    return (
      <div className="plans-focus plans-focus--done">
        <div className="plans-done-mark" aria-hidden="true"><Check size={26} /></div>
        <div className="plans-empty-title">{t("allDone")}</div>
        <div className="plans-empty-hint">{t("allDoneHint")}</div>
        <div className="plans-done-actions">
          <Button size="sm" variant="primary" onClick={onClose}>{t("closePlan")}</Button>
          <Button size="sm" variant="quiet" onClick={onShowList}>{t("showList")}</Button>
        </div>
      </div>
    );
  }

  const stage = current.path[current.path.length - 1] ?? null;
  const stageProgress = stage ? planProgress(stage.children) : null;
  const markDone = (item: PlanItem): void => {
    setUndo({ id: item.id, text: item.text });
    void apply([{ op: "check", itemId: item.id, done: true }]);
  };

  return (
    <div className="plans-focus">
      <div className="plans-now" key={current.item.id}>
        {stage && (
          <div className="plans-now-stage">
            <span className="plans-now-stage-name">{current.path.map((entry) => entry.text).join(" · ")}</span>
            {stageProgress && <span className="plans-count">{stageProgress.done}/{stageProgress.total}</span>}
          </div>
        )}
        <button type="button" className="plans-now-text" onClick={() => onOpenItem(current.item.id)}>
          {current.item.text}
        </button>
        {current.item.note && <p className="plans-now-note">{current.item.note}</p>}
        <ItemPills item={current.item} />
        <ChatLinks item={current.item} />
        {!ctx.readOnly && (
          <div className="plans-now-actions">
            <Button size="sm" variant="primary" iconStart={Check} onClick={() => markDone(current.item)}>{t("done")}</Button>
            <Button size="sm" variant="quiet" iconStart={NewChat} onClick={() => startChat(current)}>{t("startChat")}</Button>
          </div>
        )}
      </div>

      {steps.length > 1 && (
        <section className="plans-next" aria-label={t("next")}>
          <div className="plans-section-label">{t("next")}</div>
          {steps.slice(1).map((step) => (
            <div className="plans-row" key={step.item.id}>
              <CheckButton item={step.item} />
              <button type="button" className="plans-row-text" onClick={() => onOpenItem(step.item.id)}>
                {step.item.text}
              </button>
            </div>
          ))}
        </section>
      )}

      <div className="plans-focus-foot">
        {undo && findItem(plan.items, undo.id)?.item.done ? (
          <div className="plans-undo" role="status">
            <span className="plans-undo-text">{undo.text}</span>
            <button
              type="button"
              className="plans-link"
              onClick={() => { const id = undo.id; setUndo(null); void apply([{ op: "check", itemId: id, done: false }]); }}
            >
              {t("undo")}
            </button>
          </div>
        ) : (
          <button type="button" className="plans-link plans-whole" onClick={onShowList}>
            {t("showList")}
            <span className="plans-count">{progress.done}/{progress.total}</span>
          </button>
        )}
      </div>
    </div>
  );
}
