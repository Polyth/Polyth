// A scope's report: the host's per-source sizes and states, summed, plus the
// provider-counted size of a chat's first request when it has made one.
import type { SessionEvent } from "@polyth/contracts";
import type { ContextSourceReport } from "@polyth/plugins";
import type { ContextReportTotals } from "./types.ts";

export function reportTotals(sources: readonly ContextSourceReport[]): ContextReportTotals {
  const totals = { chars: 0, deferredChars: 0, savedChars: 0 };
  for (const source of sources) {
    if (source.state === "off") totals.savedChars += source.chars;
    else {
      totals.chars += source.chars;
      totals.deferredChars += source.deferredChars;
    }
  }
  return totals;
}

const PAGE = 500;
const MAX_PAGES = 4;

/** Input of a chat's first model request (input + cache read + cache write),
 *  from its first `usage/recorded` sample. Summed turn totals (`aggregate`) are
 *  not one request and are skipped. Reads at most the first 2000 events: a
 *  first request is recorded long before that. */
export async function firstRequestTokens(
  events: (afterSeq: number, limit: number) => Promise<SessionEvent[]>,
): Promise<number | undefined> {
  let after = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const batch = await events(after, PAGE);
    for (const event of batch) {
      if (event.type !== "usage/recorded") continue;
      const data = event.data as { aggregate?: boolean; tokens?: { input?: number; cacheRead?: number; cacheWrite?: number } };
      if (data.aggregate || !data.tokens) continue;
      const total = (data.tokens.input ?? 0) + (data.tokens.cacheRead ?? 0) + (data.tokens.cacheWrite ?? 0);
      if (total > 0) return total;
    }
    if (batch.length < PAGE) return undefined;
    after = batch.at(-1)!.seq;
  }
  return undefined;
}
