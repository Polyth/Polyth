// What memory costs: the size of the last runs' prompts, told in words and as
// two short series.
import type { ReactNode } from "react";
import type { AgentMemoryOverviewDto } from "@polyth/session/web-api";
import { formatNumber, tr } from "../../../apps/web/src/i18n/index.ts";
import { MemorySection } from "./AgentMemorySection.tsx";

const tokens = (bytes: number): number => Math.ceil(bytes / 4);
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

function Series({ label, values }: { label: string; values: readonly number[] }) {
  if (!values.length) return null;
  return (
    <div className="agent-mem-series">
      <span>{label}</span>
      <ol>{values.map((value, index) => <li key={index}>{formatNumber(tokens(value))}</li>)}</ol>
    </div>
  );
}

export function AgentMemoryCosts({ costs, children }: { costs: AgentMemoryOverviewDto["costs"]; children: ReactNode }) {
  const { promptBytes, recallBytes } = costs;
  return (
    <MemorySection title={tr("agents.mem.costs")}>
      {promptBytes.length === 0 && <p className="agent-memory-hint">{tr("agents.mem.noCosts")}</p>}
      {(promptBytes.length > 0 || recallBytes.length > 0) && (
        <>
          <p className="agent-mem-text">
            {[
              promptBytes.length > 0 && tr("agents.mem.promptMedian", { count: formatNumber(median(promptBytes.map(tokens))) }),
              recallBytes.length > 0 && tr("agents.mem.recallMedian", { count: formatNumber(median(recallBytes.map(tokens))) }),
            ].filter(Boolean).join(" ")}
          </p>
          <details className="agent-mem-runs">
            <summary>{tr("agents.mem.lastRuns")}</summary>
            <Series label={tr("agents.mem.startSeries")} values={promptBytes} />
            <Series label={tr("agents.mem.memorySeries")} values={recallBytes} />
          </details>
        </>
      )}
      <p className="agent-mem-meta">{tr("agents.mem.summaries", { used: costs.summaryCallsToday, limit: costs.summaryCallsLimit })}</p>
      {children}
    </MemorySection>
  );
}
