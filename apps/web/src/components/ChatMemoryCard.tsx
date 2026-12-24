import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  COMPACTION_EARLIER_PERCENT,
  COMPACTION_REMINDER_PERCENT,
  compactionMarkPercent,
  compactionTargetPercent,
  type CompactionPreference,
} from "@polyth/contracts/compaction-policy";
import { api } from "@polyth/session/web-api";
import { contextPicture, shortenedText, useContextBreakdown, useMemoryShortened } from "../contextCard.ts";
import { chatMemoryOverrideFor, type ChatMemoryState } from "../chatMemory.ts";
import { fmtTokens } from "../format.ts";
import { tr } from "../i18n/index.ts";
import { contextTone, formatContextPercent, type ContextGauge } from "../reduce.ts";
import { contextUsageLabel } from "../sessionMetrics.ts";
import { friendlyError } from "../settings.ts";
import { openSettingsPage, setUiError } from "../store.ts";
import ContextPicture from "./ContextPicture.tsx";
import SlotHost from "./slots/SlotHost.ts";
import { Button, Icon } from "./ui/index.ts";
import { ChevronDownIcon, HistoryIcon } from "./ui/icons.ts";
import "./ChatMemoryCard.css";

const percentText = (value: number): string => `${Math.round(value)}%`;

/** The one sentence that says what happens with the current choice. */
function chatMemorySentence(preference: CompactionPreference, mark: number | undefined): string {
  if (preference.mode === "manual") return tr("chatmemory.sayManual");
  const target = compactionTargetPercent(preference);
  if (target !== undefined) return tr("chatmemory.sayTarget", { percent: percentText(mark ?? target) });
  return tr("chatmemory.sayAuto");
}

/** Context pie's card, in the order a person asks: how full the chat's memory
 *  is, what fills it, what the agent may have forgotten, and compacting now.
 *  When to compact, its explanations and the package lines (`children`) wait
 *  under one folded row, so the card fits a phone without scrolling. */
export default function ChatMemoryCard({ sessionId, gauge, state, personDefault, compact, projectId, children }: {
  sessionId: string;
  gauge: ContextGauge;
  state: ChatMemoryState;
  personDefault: CompactionPreference;
  compact?: { pending: boolean; disabled: boolean; run: () => void } | undefined;
  projectId?: string | undefined;
  children?: ReactNode;
}) {
  // The pick shows at once; the projection confirms it through the session feed.
  const [picked, setPicked] = useState<CompactionPreference | null>(null);
  const [manualRefused, setManualRefused] = useState(false);
  const [howOpen, setHowOpen] = useState(false);
  const preference = picked ?? state.effective;
  const limitTokens = gauge.contextTokens && gauge.contextTokens > 0 ? gauge.contextTokens : undefined;
  const mark = compactionMarkPercent(preference, { limitTokens });
  const { breakdown, waiting } = useContextBreakdown(sessionId);
  const picture = contextPicture(gauge, breakdown);
  const percentLabel = formatContextPercent(gauge.known && picture.percent !== null ? { ...gauge, percent: picture.percent } : gauge);
  const approx = gauge.quality === "estimated" ? "~" : "";
  const usage = gauge.known && picture.limit !== undefined
    ? tr("chatmemory.usedOf", { used: `${approx}${fmtTokens(picture.used)}`, total: fmtTokens(picture.limit) })
    : contextUsageLabel(gauge, percentLabel, null, tr("common.unavailable"), fmtTokens);
  const tone = contextTone(gauge);
  const shortened = useMemoryShortened(sessionId);
  const lost = shortened && shortenedText(shortened);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreId = useId();
  const moreRef = useRef<HTMLButtonElement>(null);
  // On a phone the opened part starts below the card's edge: bring it in.
  useEffect(() => { if (moreOpen) moreRef.current?.scrollIntoView?.({ block: "start" }); }, [moreOpen]);

  const save = (next: CompactionPreference | null) => {
    setPicked(next ?? personDefault);
    void api.setCompactionPreference(sessionId, next)
      .catch((error: unknown) => setUiError(friendlyError(tr("chatmemory.saveFailed"), error)))
      .finally(() => setPicked(null));
  };
  const choose = (pick: CompactionPreference) => {
    setManualRefused(false);
    if (pick.mode === "manual" && !state.canSwitchOffAutoCompaction) {
      setManualRefused(true);
      return;
    }
    if (pick.mode === preference.mode && pick.percent === preference.percent) return;
    save(chatMemoryOverrideFor(pick, personDefault));
  };

  const options: Array<{ pick: CompactionPreference; label: string; refused?: boolean }> = [
    { pick: { mode: "earlier" }, label: tr("chatmemory.modeEarlier") },
    { pick: { mode: "auto" }, label: tr("chatmemory.modeAuto") },
    ...(preference.mode === "custom"
      ? [{ pick: preference, label: percentText(preference.percent ?? COMPACTION_EARLIER_PERCENT) }]
      : []),
    { pick: { mode: "manual" }, label: tr("chatmemory.modeManual"), refused: !state.canSwitchOffAutoCompaction },
  ];
  const hint = manualRefused || (state.chosen.mode === "manual" && !state.canSwitchOffAutoCompaction)
    ? tr("chatmemory.hintManualUnavailable")
    : preference.mode === "earlier" ? tr("chatmemory.hintEarlier")
    : preference.mode === "custom" ? tr("chatmemory.hintCustom")
    : preference.mode === "manual" ? tr("chatmemory.hintManual", { percent: percentText(COMPACTION_REMINDER_PERCENT) })
    : tr("chatmemory.hintAuto");

  return (
    <div className="chat-memory">
      <ContextPicture
        picture={picture}
        waiting={waiting}
        tone={tone}
        percentLabel={percentLabel}
        usage={usage}
        marks={[
          ...(mark !== undefined ? [{ at: mark }] : []),
          ...(preference.mode === "manual" ? [{ at: COMPACTION_REMINDER_PERCENT, reminder: true }] : []),
        ]}
        markText={mark !== undefined
          ? tr("chatmemory.markAt", { percent: percentText(mark) })
          : preference.mode === "manual" ? tr("chatmemory.markReminder", { percent: percentText(COMPACTION_REMINDER_PERCENT) }) : undefined}
      >
        {tone === "red" && <p className="chat-memory-say">{tr(preference.mode === "manual" ? "chatmemory.nearlyFullManual" : "chatmemory.nearlyFull")}</p>}
        {!picture.rows && !waiting && percentLabel && (
          <>
            <p className="chat-memory-say">{tr("chatmemory.totalOnly")}</p>
            <SlotHost slot="composer.context.share" context={{ sessionId, projectId: projectId ?? null }} />
          </>
        )}
      </ContextPicture>
      {lost && (
        <div className="chat-memory-lost">
          <Icon icon={HistoryIcon} size="sm" />
          <p>
            <strong>{lost.title}</strong>
            <span>{lost.detail}{lost.hint && ` ${lost.hint}`}</span>
          </p>
        </div>
      )}
      {compact && (
        <div className="chat-memory-actions">
          <Button
            type="button"
            size="sm"
            title={tr("commands.compactDescription")}
            disabled={compact.disabled || compact.pending}
            busy={compact.pending}
            onClick={compact.run}
          >
            {tr("chatmemory.compactNow")}
          </Button>
        </div>
      )}
      <button ref={moreRef} type="button" className="chat-memory-more" aria-expanded={moreOpen} aria-controls={moreId} onClick={() => setMoreOpen((open) => !open)}>
        {tr("common.more")}
        <Icon icon={ChevronDownIcon} size="sm" />
      </button>
      <div id={moreId} className="chat-memory-details" hidden={!moreOpen}>
        {moreOpen && (
          <>
            <p className="chat-memory-say">{chatMemorySentence(preference, mark)}</p>
            <div className="seg chat-memory-modes" role="group" aria-label={tr("chatmemory.modesLabel")} data-count={options.length}>
              {options.map(({ pick, label, refused }) => (
                <Button
                  key={pick.mode}
                  variant="ghost"
                  size="sm"
                  className={preference.mode === pick.mode ? "on" : ""}
                  aria-pressed={preference.mode === pick.mode}
                  {...(refused ? { "aria-disabled": true, "data-refused": "true" } : {})}
                  onClick={() => choose(pick)}
                >
                  {label}
                </Button>
              ))}
            </div>
            <p className="chat-memory-hint ui-meta" aria-live="polite">{hint}</p>
            <div>
              <button type="button" className="chat-memory-link" aria-expanded={howOpen} onClick={() => setHowOpen((open) => !open)}>
                {tr("chatmemory.how")}
              </button>
            </div>
            {howOpen && (
              <ol className="chat-memory-steps ui-meta">
                <li>{tr("chatmemory.step1")}</li>
                <li>{tr("chatmemory.step2")}</li>
                <li>{tr("chatmemory.step3")}</li>
              </ol>
            )}
            <div className="chat-memory-foot ui-meta">
              {state.overridden
                ? (
                  <>
                    <span>{tr("chatmemory.scopeChat")}</span>
                    <button type="button" className="chat-memory-link" onClick={() => { setManualRefused(false); save(null); }}>{tr("chatmemory.useDefault")}</button>
                  </>
                )
                : (
                  <>
                    <span>{tr("chatmemory.scopeDefault")}</span>
                    <button type="button" className="chat-memory-link" onClick={() => openSettingsPage("sessions", { itemId: "sessions.chatMemory" })}>{tr("chatmemory.allChats")}</button>
                  </>
                )}
            </div>
            <div className="chat-memory-packages">{children}</div>
          </>
        )}
      </div>
    </div>
  );
}
