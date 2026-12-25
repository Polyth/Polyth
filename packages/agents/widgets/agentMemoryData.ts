// What the Memory tab reads and does, kept per agent: a late answer is dropped,
// a second press sends nothing, and a refusal never looks done.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type AgentMemoryItemDto } from "@polyth/session/web-api";
import { formatDate, tr } from "../../../apps/web/src/i18n/index.ts";

export const PAGE_MAX = 50;
export const FACT_LIMIT = 300;

export const day = (at: number): string => formatDate(at, { dateStyle: "medium" });

/** A server list read from its start as far as asked. `key` reads it again;
 *  `question` (search, filter) says what it is an answer to. */
export function usePaged<T>(read: (offset: number, limit: number) => Promise<{ items: T[]; total: number }>, first: number, key: string, question = "") {
  const [state, setState] = useState<{ items: T[]; total: number; question: string } | null>(null);
  /** The question whose last read failed. */
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const asked = useRef(question);
  asked.current = question;
  const wanted = useRef(first);
  const seq = useRef(0);
  const reader = useRef(read);
  reader.current = read;
  const load = useCallback(async () => {
    const mine = ++seq.current;
    const about = asked.current;
    try {
      const items: T[] = [];
      let total = 0;
      do {
        const page = await reader.current(items.length, Math.min(PAGE_MAX, wanted.current - items.length));
        if (mine !== seq.current) return;
        items.push(...page.items);
        total = page.total;
        if (!page.items.length) break;
      } while (items.length < Math.min(total, wanted.current));
      setState({ items, total, question: about });
      setFailedFor(null);
    } catch {
      if (mine === seq.current) setFailedFor(about);
    }
  }, []);
  useEffect(() => {
    void load();
    return () => { seq.current += 1; };
  }, [key, load]);
  const more = useCallback(() => {
    wanted.current += first;
    void load();
  }, [first, load]);
  // A failed read is never answered with what was there before.
  const failed = failedFor === question;
  return {
    items: failed ? null : state?.items ?? null, total: failed ? 0 : state?.total ?? 0,
    failed, pending: !failed && !!state && state.question !== question, reload: load, more,
  };
}

/** True until the tab of this agent is gone, so nothing answered late is shown. */
export function useAlive(): { readonly current: boolean } {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  return alive;
}

export const errorOf = (cause: unknown): { status?: number; code?: string } =>
  (cause ?? {}) as { status?: number; code?: string };

/** What a refused write says to the person. */
export function refusalText(cause: unknown): string {
  const { code, status } = errorOf(cause);
  if (code === "forgotten") return tr("agents.mem.forgottenWords");
  if (code === "conflict" || status === 404) return tr("agents.mem.stale");
  return tr("agents.mem.failed");
}

/** The record, or the memory itself, is not what the page shows any more. */
export const isStale = (cause: unknown): boolean =>
  errorOf(cause).status === 404 || ["conflict", "memory-off", "no-owner"].includes(errorOf(cause).code ?? "");

/** One action on one record. `reload` reads the list and the counts again. */
export function useActions(agentId: string, reload: () => Promise<unknown>) {
  const alive = useAlive();
  const busy = useRef(new Set<string>());
  const [working, setWorking] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState("");
  const act = useCallback(async (
    item: AgentMemoryItemDto,
    action: Parameters<typeof api.agentMemoryAct>[2]["action"],
    words?: string,
  ): Promise<boolean> => {
    if (!alive.current || busy.current.has(item.id)) return false;
    busy.current.add(item.id);
    setWorking(new Set(busy.current));
    setNotice("");
    try {
      await api.agentMemoryAct(agentId, item.id, {
        action, expectedRevision: item.revision, ...(words !== undefined ? { body: words } : {}),
      });
      await reload();
      return true;
    } catch (cause) {
      if (isStale(cause)) await reload();
      if (alive.current) setNotice(refusalText(cause));
      return false;
    } finally {
      busy.current.delete(item.id);
      if (alive.current) setWorking(new Set(busy.current));
    }
  }, [agentId, alive, reload]);
  return { act, working, notice };
}
