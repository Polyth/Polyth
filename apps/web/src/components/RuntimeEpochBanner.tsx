import { useEffect, useState } from "react";
import type { SessionDebugDto, SessionEvent, SessionProjection } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { registerSlot } from "../slots.ts";
import { setUiError, upsertSession, useActiveModel, useStore } from "../store.ts";
import { friendlyError } from "../settings.ts";
import { tr } from "../i18n/index.ts";
import { runtimeDiagnosticFacts, uncertainRecoveryWarning } from "../runtimeDiagnostics.ts";
import { plannedHarnessEpoch } from "../sessionStatus.ts";
import {
  fetchPromptPrefixDiagnostics,
  type PromptPrefixDiagnostics,
} from "../promptPrefixDiagnostics.ts";
import Button from "./ui/Button.tsx";
import ComposerNoticeRow from "./ui/ComposerNoticeRow.tsx";
import DockCard from "./ui/DockCard.tsx";
import Icon from "./ui/Icon.tsx";
import { SuccessIcon, WarningIcon } from "./ui/icons.ts";

const EMPTY_EVENTS: never[] = [];

function RuntimeRecoveryDetails({
  sessionId,
  session,
  events,
}: {
  sessionId: string;
  session: SessionProjection;
  events: readonly SessionEvent[];
}) {
  const [open, setOpen] = useState(false);
  const [debug, setDebug] = useState<SessionDebugDto | null>(null);
  const [promptPrefix, setPromptPrefix] = useState<PromptPrefixDiagnostics | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void Promise.all([
      api.sessionDebug(sessionId),
      fetchPromptPrefixDiagnostics(session.projectId, sessionId).catch(() => null),
    ]).then(([row, prefix]) => {
      if (cancelled) return;
      setDebug(row.debug);
      setPromptPrefix(prefix);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [open, session.projectId, sessionId]);

  const facts = runtimeDiagnosticFacts({
    status: session.status,
    runtimeControl: session.runtimeControl,
    binding: session.runtimeBinding,
    events,
    debug,
    promptPrefix,
  });

  return (
    <details
      className="runtime-recovery-details ui-meta"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{tr("runtimeRecovery.technicalDetails")}</summary>
      <dl className="runtime-recovery-facts">
        {facts.map((fact) => (
          <div key={fact.label} className="runtime-recovery-fact">
            <dt>{fact.label}</dt>
            <dd>{fact.value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

/** A planned harness/runtime handoff owns its own status. The generic recovery
 *  notice returns only when an epoch change has no transition explaining it —
 *  the same suppression the harness transition row applies, so a switch that is
 *  still running never flashes "Runtime changed". */
export function shouldShowUnownedEpochNotice(
  session: (Pick<SessionProjection, "status" | "runtimeControl">
    & Partial<Pick<SessionProjection, "harnessTransition">>) | null,
  transitionActive: boolean,
): boolean {
  return session?.status === "epoch-pending"
    && session.runtimeControl !== "owned"
    && session.runtimeControl !== "borrowed"
    && !transitionActive
    && !plannedHarnessEpoch(session);
}

export function RuntimeEpochBanner({ sessionId, transitionActive = false }: {
  sessionId: string;
  transitionActive?: boolean;
}) {
  const session = useStore((state) =>
    state.sessions.find((candidate) => candidate.id === sessionId) ?? null);
  const events = useStore((state) => state.events[sessionId] ?? EMPTY_EVENTS);
  const model = useActiveModel();
  const [busy, setBusy] = useState(false);
  const [completedFor, setCompletedFor] = useState<string | null>(null);
  const [debug, setDebug] = useState<SessionDebugDto | null>(null);

  useEffect(() => {
    if (completedFor !== sessionId) return;
    if (session?.status === "working") setCompletedFor(null);
  }, [completedFor, sessionId, session?.status]);

  useEffect(() => {
    if (session?.status !== "epoch-pending" || session.runtimeControl === "owned") return;
    let cancelled = false;
    void api.sessionDebug(sessionId).then((row) => {
      if (!cancelled) setDebug(row.debug);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [sessionId, session?.status, session?.runtimeControl]);

  if (!session) return <ComposerNoticeRow open={false} />;

  if (session.status !== "epoch-pending") {
    if (completedFor === sessionId) {
      return (
        <ComposerNoticeRow open>
          <DockCard
            tone="success"
            className="runtime-recovery"
            role="status"
            glyph={<Icon icon={SuccessIcon} size="sm" />}
            title={tr("runtimeRecovery.completed")}
          >
            <RuntimeRecoveryDetails sessionId={sessionId} session={session} events={events} />
          </DockCard>
        </ComposerNoticeRow>
      );
    }
    return <ComposerNoticeRow open={false} />;
  }

  // Owned runtimes recover their epoch in the background. Only borrowed
  // runtimes need a user-facing confirmation before changing identity.
  if (session.runtimeControl === "owned") return <ComposerNoticeRow open={false} />;

  const turnActive = model.turn?.status === "working";
  const hasUncertainTurn = uncertainRecoveryWarning({ events, debug });

  if (session.runtimeControl !== "borrowed") {
    if (!shouldShowUnownedEpochNotice(session, transitionActive)) return <ComposerNoticeRow open={false} />;
    return (
      <ComposerNoticeRow open>
        <DockCard
          tone="warning"
          className="runtime-recovery"
          role="status"
          glyph={<Icon icon={WarningIcon} size="sm" />}
          title={tr("sessionStatus.runtimeChanged")}
        >
          <RuntimeRecoveryDetails sessionId={sessionId} session={session} events={events} />
        </DockCard>
      </ComposerNoticeRow>
    );
  }

  const confirm = async () => {
    if (busy || turnActive) return;
    setBusy(true);
    try {
      const ready = await api.confirmBorrowedRuntimeEpoch(sessionId);
      upsertSession(ready);
      setCompletedFor(sessionId);
    } catch (error) {
      setUiError(friendlyError(tr("common.error"), error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ComposerNoticeRow open>
      <DockCard
        tone="warning"
        className="runtime-recovery"
        role="status"
        glyph={<Icon icon={WarningIcon} size="sm" />}
        title={tr("runtimeRecovery.borrowedTitle")}
        meta={tr("runtimeRecovery.borrowedDetail")}
        actions={
          <Button
            variant="primary"
            size="sm"
            className="ui-dock-card-lead"
            busy={busy}
            disabled={turnActive}
            onClick={() => void confirm()}
          >
            {tr("runtimeRecovery.confirm")}
          </Button>
        }
      >
        {turnActive && <p className="ui-dock-card-note">{tr("runtimeRecovery.busy")}</p>}
        {hasUncertainTurn && <p className="ui-dock-card-note">{tr("runtimeRecovery.uncertainTurn")}</p>}
        <p className="ui-dock-card-note">{tr("runtimeRecovery.leaveBlocked")}</p>
        <RuntimeRecoveryDetails sessionId={sessionId} session={session} events={events} />
      </DockCard>
    </ComposerNoticeRow>
  );
}

let installed = false;

export function installRuntimeEpochBanner(): void {
  if (installed) return;
  installed = true;
  registerSlot(
    "session.composer.before",
    "session.runtime-epoch-recovery",
    (ctx) => {
      const sessionId = typeof ctx.sessionId === "string" ? ctx.sessionId : "";
      if (!sessionId) return null;
      return <RuntimeEpochBanner
        sessionId={sessionId}
        transitionActive={Boolean(ctx.harnessTransition)}
      />;
    },
    -50,
  );
}
