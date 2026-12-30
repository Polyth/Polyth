// The parts every section of the Memory tab shares.
import { useId, useLayoutEffect, useRef, type FocusEvent, type ReactNode } from "react";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, Notice, Skeleton } from "../../../apps/web/src/components/ui/index.ts";

const rowsIn = (section: Element): HTMLElement[] => [...section.querySelectorAll<HTMLElement>("[data-row]")];

/** A row that leaves takes the focus with it: it goes on to the next row, else
 *  the one before, else the heading. */
function useRowFocus() {
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const held = useRef<{ key: string; at: number } | null>(null);
  const onFocus = (event: FocusEvent) => {
    const row = event.target.closest<HTMLElement>("[data-row]");
    held.current = row ? { key: row.dataset.row!, at: rowsIn(section.current!).indexOf(row) } : null;
  };
  useLayoutEffect(() => {
    const was = held.current;
    if (!was || !section.current) return;
    const rows = rowsIn(section.current);
    if (rows.some((row) => row.dataset.row === was.key)) return;
    // Focus put somewhere else on purpose stays there.
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    held.current = null;
    const next = rows[was.at] ?? rows[was.at - 1];
    (next?.querySelector<HTMLElement>("button:not(:disabled), textarea, input, [href]") ?? heading.current)?.focus();
  });
  return { section, heading, onFocus };
}

/** One labelled region with its single heading. */
export function MemorySection({ title, className, guide, children }: {
  title: string; className?: string; /** What a guide points at it by. */ guide?: string; children: ReactNode;
}) {
  const id = useId();
  const focus = useRowFocus();
  return (
    <section ref={focus.section} onFocus={focus.onFocus} className={`agents-section agent-mem-section${className ? ` ${className}` : ""}`} aria-labelledby={id} data-guide={guide}>
      <h2 ref={focus.heading} tabIndex={-1} className="agents-section-title" id={id}>{title}</h2>
      {children}
    </section>
  );
}

/** What a list shows before it has anything: still loading, or failed. */
export function MemoryPending({ failed, retry }: { failed: boolean; retry: () => void }) {
  if (!failed) return <div role="status" aria-label={tr("common.loading")}><Skeleton shape="block" /></div>;
  return (
    <Notice tone="error" role="alert" actions={<Button size="sm" onClick={retry}>{tr("common.retry")}</Button>}>
      {tr("agents.mem.loadFailed")}
    </Notice>
  );
}

export function MemoryMore({ shown, total, more }: { shown: number; total: number; more: () => void }) {
  return shown < total
    ? <Button size="sm" variant="ghost" className="agent-mem-more" onClick={more}>{tr("agents.mem.showMore")}</Button>
    : null;
}
