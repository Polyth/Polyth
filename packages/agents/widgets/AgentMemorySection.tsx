// The parts every section of the Memory tab shares.
import { useId, type ReactNode } from "react";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, Notice, Skeleton } from "../../../apps/web/src/components/ui/index.ts";

/** One labelled region with its single heading. */
export function MemorySection({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className={`agents-section agent-mem-section${className ? ` ${className}` : ""}`} aria-labelledby={id}>
      <h2 className="agents-section-title" id={id}>{title}</h2>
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
