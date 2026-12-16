import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { CoachConversationsDto, CoachProposalDto } from "./api.ts";
import type { CoachUiProps } from "./parts.tsx";
import { t } from "./strings.ts";

export const PLAN_POLL_MS = 3000;
/** The longest the coach is awaited before the person is handed the conversation. */
export const PLAN_WAIT_MS = 180_000;

type Phase = "waiting" | "plan" | "fallback";

/** Polls the proposals and conversations of a plan being built, never both at once with a stale answer. */
function usePlanProgress(api: CoachUiProps["api"], pollMs: number, waitMs: number) {
  const [proposals, setProposals] = useState<CoachProposalDto[]>([]);
  const [conv, setConv] = useState<CoachConversationsDto | undefined>();
  const [idlePolls, setIdlePolls] = useState(0);
  const [timedOut, setTimedOut] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    setIdlePolls(0); setTimedOut(false);
    const poll = async () => {
      try {
        const [nextProposals, nextConv] = await Promise.all([api.proposals(), api.conversations()]);
        if (!live) return;
        setProposals(nextProposals);
        setConv(nextConv);
        setIdlePolls((n) => nextConv.conversations.some((c) => c.busy) ? 0 : n + 1);
      } catch { /* a missed poll is retried on the next tick */ }
    };
    void poll();
    const interval = setInterval(() => { void poll(); }, pollMs);
    const limit = setTimeout(() => { if (live) setTimedOut(true); }, waitMs);
    return () => { live = false; clearInterval(interval); clearTimeout(limit); };
  }, [api, pollMs, waitMs, round]);
  const busy = conv?.conversations.some((c) => c.busy) === true;
  const settled = idlePolls >= 2;
  const phase: Phase = proposals.length > 0 && (!busy || timedOut) ? "plan" : settled || timedOut ? "fallback" : "waiting";
  return { proposals, conv, phase, restart: useCallback(() => setRound((n) => n + 1), []) };
}

/**
 * `onboardingState: "started"`: the coach is building the plan. Waits, then shows
 * the plan (pending proposals) or, when the coach asked a question instead, its
 * latest message with a reply box.
 */
export default function PlanGate({ api, client, ui, timeZone, renderPlan, onManual, pollMs = PLAN_POLL_MS, waitMs = PLAN_WAIT_MS }: CoachUiProps & {
  timeZone: string;
  renderPlan(proposals: CoachProposalDto[]): ReactNode;
  onManual(): void;
  pollMs?: number;
  waitMs?: number;
}) {
  const { Button, Textarea } = ui;
  const { phase, proposals, conv, restart } = usePlanProgress(api, pollMs, waitMs);
  const [reply, setReply] = useState("");
  const [sending, setSending] = useState(false);
  const clientId = useRef<string | null>(null);
  const id = useId();
  if (phase === "plan") return <>{renderPlan(proposals)}</>;
  if (phase === "waiting") {
    return <div className="coach-intake coach-intake-wait" aria-busy="true">
      <p className="coach-intake-title" role="status">{t("coach.intake.waiting")}</p>
    </div>;
  }
  const latest = conv?.whisper?.text ?? conv?.conversations.find((c) => c.preview)?.preview;
  const sessionId = conv?.whisper?.sessionId ?? conv?.conversations[0]?.sessionId;
  const send = async () => {
    const text = reply.trim();
    if (!text || sending) return;
    setSending(true);
    clientId.current ??= crypto.randomUUID();
    try {
      if (await client.sendToDay(text, timeZone, clientId.current)) { clientId.current = null; setReply(""); restart(); }
    } finally { setSending(false); }
  };
  return <div className="coach-intake coach-intake-fallback">
    <h2 className="coach-intake-title">{t("coach.intake.fallbackTitle")}</h2>
    <p className="coach-intake-quote">{latest ?? t("coach.intake.noMessage")}</p>
    <label className="coach-intake-sub" htmlFor={`${id}-reply`}>{t("coach.intake.replyPlaceholder")}</label>
    <Textarea id={`${id}-reply`} rows={2} value={reply} onChange={(event: { target: { value: string } }) => setReply(event.target.value)} />
    <div className="coach-intake-actions">
      <Button type="button" variant="ghost" onClick={() => { void (sessionId ? client.openChat(sessionId) : client.openToday()); }}>{t("coach.intake.openChat")}</Button>
      <Button type="button" variant="primary" busy={sending} disabled={!reply.trim() || sending} onClick={() => void send()}>{t("coach.intake.send")}</Button>
    </div>
    <button type="button" className="coach-intake-manual" onClick={onManual}>{t("coach.intake.manual")}</button>
  </div>;
}
