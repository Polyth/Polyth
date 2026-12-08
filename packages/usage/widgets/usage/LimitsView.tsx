import { useCallback, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { QuotaPace, QuotaWindow } from "@polyth/contracts";
import { Button, EmptyState } from "../../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../../apps/web/src/i18n/index.ts";
import {
  ARRANGE_LIST_LIFT_MS,
  useArrange,
  type ArrangeItem,
} from "../../../../apps/web/src/workspaceArrange.ts";
import {
  balanceValue,
  classifyLimitPace,
  formatLimitPaceBudget,
  formatLimitReset,
  limitBarColor,
  limitSourceName,
  measurableValue,
  mergeLimitSourceOrder,
  orderLimitSources,
  paceLabel,
  placeRelayBlocks,
  relayBlockId,
  pacePressure,
  paceProjection,
  relativeTime,
  remainingFraction,
  splitWindowLabel,
  type LimitBarColorView,
} from "./limitsModel.ts";
import {
  isLimitSourceVisible,
  setLimitSourceOrder,
  sourceId,
  useUsageLimitsPrefs,
} from "./limitsPrefs.ts";
import { useUsageLimits, type UsageLimitSnapshotDto } from "./limitsClient.ts";
import { placementClass, placementProps, type PanelPlacement } from "./panelPlacement.ts";
import { RelayPoolCard, relayPoolName } from "./RelayPoolCard.tsx";
import { includedMembers, relayBadgeFor, relayMemberHarnesses, useUsageRelays, type UsageRelay } from "./relayClient.ts";

/** One panel in the Limits list: a source's own card or a Relay's. */
type LimitBlock =
  | { id: string; provider: UsageLimitSnapshotDto; relay?: undefined }
  | { id: string; relay: UsageRelay; provider?: undefined };

export { classifyLimitPace, formatLimitPaceBudget, formatLimitReset, pacePressure, paceProjection };

/** CSS custom properties a fill reads for its colour; `--usage-limit-color` is only set in static mode. */
const barStyle = (bar: LimitBarColorView): CSSProperties => {
  const style = {} as Record<string, string>;
  if (bar.pressure !== null) style["--usage-limit-pace"] = String(bar.pressure);
  if (bar.color) style["--usage-limit-color"] = `var(--usage-bar-${bar.color})`;
  return style as CSSProperties;
};

function LimitWindowRow({
  window,
  pace,
  now,
}: {
  window: QuotaWindow;
  pace: QuotaPace | null | undefined;
  now: number;
}) {
  const prefs = useUsageLimitsPrefs();
  const remaining = remainingFraction(window);
  const remainingPercent = remaining === null ? null : Math.round(remaining * 100);
  const usedPercent = remaining === null ? null : Math.round((1 - remaining) * 100);
  const { label } = splitWindowLabel(window.label);
  const value = measurableValue(window, prefs.displayMode);
  const reset = formatLimitReset(window.resetsAt, prefs.resetFormat, now);
  const state = classifyLimitPace(pace, window, prefs.paceSensitivity);
  const budget = pace ? formatLimitPaceBudget(pace) : null;
  const projection = prefs.showProjections && pace ? paceProjection(pace, window, now) : null;
  // The fill follows the bar-colour preference (`percent`, `pace` or a static
  // colour); the window itself stays neutral, so a low remaining share no
  // longer tints the whole row. The pace reading, shown as text, is unchanged.
  const bar = limitBarColor(window, pace, prefs);
  const paceEligible = window.resetsAt !== undefined && window.periodMs !== undefined;

  return (
    <div
      className="usage-limit-window"
      data-pace={bar.pressure === null ? "none" : undefined}
      data-color={bar.factor}
      style={barStyle(bar)}
    >
      <div className="usage-limit-window-head">
        <div>
          <strong>{label}</strong>
          {/* A measurable row's value and meter already carry the numbers; the
              sub-line only explains a row that has no meter to read. */}
          {usedPercent === null ? <small>{value.detail}</small> : null}
        </div>
        <span className="usage-limit-window-value">{value.primary}</span>
      </div>

      {usedPercent !== null ? (
        <div
          className="usage-limit-progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={prefs.displayMode === "remaining" ? remainingPercent ?? 0 : usedPercent}
          aria-label={`${label}: ${value.primary}`}
        >
          <i style={{ width: `${usedPercent}%` }} />
        </div>
      ) : null}

      <div className="usage-limit-window-meta ui-meta">
        {reset ? <span>{tr("usage.limitResetsWhen", { when: reset })}</span> : <span>{tr("usage.limitNoReset")}</span>}
        {prefs.showPace && paceEligible ? (
          state && pace ? (
            <span className={`usage-limit-pace ${state}`}>
              {paceLabel(state)}
              {budget ? ` · ${budget}` : ""}
              {projection ? ` · ${projection}` : ""}
            </span>
          ) : (
            <span className="usage-limit-pace unavailable">{pace ? tr("usage.paceCollecting") : tr("usage.paceUnavailable")}</span>
          )
        ) : null}
      </div>
    </div>
  );
}

/** A source's readings: its error, balances and windows. A source card and an
 *  opened Relay member row show the same thing. */
function SourceLimits({ provider, now }: { provider: UsageLimitSnapshotDto; now: number }) {
  return (
    <>
      {provider.error ? (
        <div className="usage-limit-source-error" role="status">{provider.error.message}</div>
      ) : null}

      {provider.balances.length ? (
        <div className="usage-limit-balances">
          {provider.balances.map((balance) => (
            <div className="usage-limit-balance" key={balance.id}>
              <span>{balance.label}</span>
              <strong>{balanceValue(balance)}</strong>
            </div>
          ))}
        </div>
      ) : null}

      {provider.windows.length ? (
        <div className="usage-limit-windows">
          {provider.windows.map((window) => (
            <LimitWindowRow
              key={window.id}
              window={window}
              pace={provider.pace?.[window.id]}
              now={now}
            />
          ))}
        </div>
      ) : provider.balances.length === 0 ? (
        <div className="usage-limit-empty ui-meta">{tr("usage.limitNoWindows")}</div>
      ) : null}
    </>
  );
}

/** The harness a source's account runs on; a family's own login is its id. */
const sourceHarness = (provider: UsageLimitSnapshotDto): string => provider.account?.harnessId ?? provider.providerId;

function ProviderCard({
  provider,
  now,
  onRefresh,
  placement,
  relayBadge,
}: {
  provider: UsageLimitSnapshotDto;
  now: number;
  onRefresh(providerId: string): Promise<void>;
  placement: PanelPlacement;
  relayBadge?: ReturnType<typeof relayBadgeFor>;
}) {
  const [refreshing, setRefreshing] = useState(false);
  const label = limitSourceName(provider);
  const refresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh(provider.providerId);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <section
      className={`usage-limit-provider${provider.stale ? " stale" : ""}${placementClass(placement)}`}
      {...placementProps(placement)}
    >
      <header className="usage-limit-provider-head">
        <div className="usage-limit-provider-copy">
          <h3>{label}{relayBadge ? <span className="usage-relay-badge ui-meta" data-state={relayBadge.state}>{tr(relayBadge.state === "now" ? "usage.relayBadgeNow" : relayBadge.state === "next" ? "usage.relayBadgeNext" : "usage.relayBadge", { n: relayBadge.n })}</span> : null}</h3>
          <p>
            {provider.accountLabel ? <span>{provider.accountLabel}</span> : null}
            {provider.fetchedAt > 0 ? <span>{tr("usage.limitUpdatedWhen", { when: relativeTime(provider.fetchedAt, now) })}</span> : <span>{tr("usage.limitNotFetched")}</span>}
            {provider.stale ? <span className="usage-limit-stale">{tr("usage.limitStale")}</span> : null}
          </p>
        </div>
        <div className="usage-limit-provider-actions" data-arrange-control="">
          <Button size="sm" variant="quiet" busy={refreshing} onClick={() => void refresh()}>
            {tr("usage.limitRefresh")}
          </Button>
        </div>
      </header>

      <SourceLimits provider={provider} now={now} />
    </section>
  );
}

function SummaryStat({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail?: string;
}) {
  return (
    <div className="usage-limit-summary-stat">
      <span>{label}</span>
      <strong>{value}</strong>
      {detail ? <small>{detail}</small> : null}
    </div>
  );
}

export function LimitsView(): ReactNode {
  const limits = useUsageLimits();
  const relays = useUsageRelays();
  const prefs = useUsageLimitsPrefs();
  const now = Date.now();
  const listRef = useRef<HTMLDivElement | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const allOrdered = useMemo(
    () => orderLimitSources(limits.providers, prefs.sourceOrder),
    [limits.providers, prefs.sourceOrder],
  );
  const visible = useMemo(
    () => allOrdered.filter((provider) => isLimitSourceVisible(provider.providerId, prefs)),
    [allOrdered, prefs],
  );
  // An account in a Relay shows inside the Relay's card; its own card is
  // listed only when the person asks for it in Settings.
  const relayAccounts = useMemo(() => relayMemberHarnesses(relays), [relays]);
  const listed = useMemo(
    () => prefs.showRelayMembers ? visible : visible.filter((provider) => !relayAccounts.has(sourceHarness(provider))),
    [visible, relayAccounts, prefs.showRelayMembers],
  );
  const sourcesByHarness = useMemo(
    () => new Map(limits.providers.map((provider) => [sourceHarness(provider), provider])),
    [limits.providers],
  );
  const refreshSources = useCallback(
    async (providerIds: string[]) => { await Promise.all(providerIds.map((id) => limits.refreshProvider(id))); },
    [limits.refreshProvider],
  );
  // A Relay's card is one more panel in the same list: it moves, lands and is
  // saved exactly like a source's card. A Relay of one account rotates
  // nothing; that account's own card stands for it.
  const shownRelays = useMemo(() => relays.filter((relay) => includedMembers(relay).length >= 2), [relays]);
  const allBlockIds = useMemo(() => placeRelayBlocks(
    allOrdered.map((provider) => sourceId(provider.providerId)),
    shownRelays.map((relay) => ({
      id: relayBlockId(relay.id),
      members: includedMembers(relay).flatMap((member) => {
        const source = sourcesByHarness.get(member.harnessId);
        return source ? [sourceId(source.providerId)] : [];
      }),
    })),
    prefs.sourceOrder,
  ), [allOrdered, shownRelays, sourcesByHarness, prefs.sourceOrder]);
  const blocks = useMemo<LimitBlock[]>(() => {
    const providerById = new Map(listed.map((provider) => [sourceId(provider.providerId), provider]));
    const relayById = new Map(shownRelays.map((relay) => [relayBlockId(relay.id), relay]));
    return allBlockIds.flatMap((id): LimitBlock[] => {
      const provider = providerById.get(id);
      if (provider) return [{ id, provider }];
      const relay = relayById.get(id);
      return relay ? [{ id, relay }] : [];
    });
  }, [allBlockIds, listed, shownRelays]);
  const arrangeItems = useMemo<ArrangeItem[]>(
    () => blocks.map((block) => ({ id: block.id, shape: "row" })),
    [blocks],
  );
  const commitOrder = useCallback((next: readonly string[], id: string) => {
    // Hidden panels keep their slots: showing one again returns it where it was.
    setLimitSourceOrder(mergeLimitSourceOrder(allBlockIds, blocks.map((block) => block.id), next));
    const moved = blocks.find((block) => block.id === id);
    setAnnouncement(tr("usage.blockMoved", {
      block: moved ? moved.provider ? limitSourceName(moved.provider) : relayPoolName(moved.relay) : id,
      position: next.indexOf(id) + 1,
      count: next.length,
    }));
  }, [allBlockIds, blocks]);
  const arrange = useArrange({
    items: arrangeItems,
    enabled: blocks.length > 1,
    // A still press lifts a panel, exactly like a project row in the navigator;
    // a tap or a scroll still belongs to the page.
    touchLiftMs: ARRANGE_LIST_LIFT_MS,
    scroller: () => listRef.current?.closest<HTMLElement>(".usage-clean") ?? listRef.current,
    ghostHost: () => listRef.current,
    onCommit: (next, id) => commitOrder(next, id),
  });
  const moveSourceBy = (id: string, delta: -1 | 1) => {
    const shown = blocks.map((block) => block.id);
    const index = shown.indexOf(id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= shown.length) return;
    [shown[index], shown[target]] = [shown[target]!, shown[index]!];
    arrange.engine.animateNextLayout();
    commitOrder(shown, id);
  };
  const listElement = useCallback((element: HTMLDivElement | null) => {
    listRef.current = element;
    arrange.engine.listRef(element);
  }, [arrange.engine]);
  const shownBlocks = useMemo(() => {
    if (!arrange.draggingId) return blocks;
    const byId = new Map(blocks.map((block) => [block.id, block]));
    return arrange.order.flatMap((id) => byId.get(id) ?? []);
  }, [arrange.draggingId, arrange.order, blocks]);

  const summary = useMemo(() => {
    const measurable = visible.flatMap((provider) =>
      provider.windows.flatMap((window) => {
        const remaining = remainingFraction(window);
        return remaining === null
          ? []
          : [{ provider, window, remaining, pace: provider.pace?.[window.id] }];
      }));
    const lowest = [...measurable].sort((a, b) => a.remaining - b.remaining)[0];
    const resets = visible.flatMap((provider) => provider.windows
      .filter((window) => typeof window.resetsAt === "number" && window.resetsAt > now)
      .map((window) => ({ provider, window })));
    const nextReset = resets.sort((a, b) => a.window.resetsAt! - b.window.resetsAt!)[0];
    const needsAttention = measurable.filter((row) => {
      const remainingPercent = row.remaining * 100;
      const state = classifyLimitPace(row.pace, row.window, prefs.paceSensitivity);
      return remainingPercent <= prefs.lowRemainingPercent
        || (prefs.paceWarnings && (state === "likely" || state === "exhausted"));
    }).length;
    return { lowest, nextReset, needsAttention };
  }, [visible, now, prefs.lowRemainingPercent, prefs.paceSensitivity, prefs.paceWarnings]);

  if (limits.loading && limits.providers.length === 0) {
    return <EmptyState variant="panel" title={tr("usage.limitsLoading")} description={tr("usage.limitsReading")} />;
  }

  if (limits.error && limits.providers.length === 0) {
    return (
      <EmptyState
        variant="panel"
        title={tr("usage.limitsUnavailable")}
        description={limits.error}
        actionLabel={tr("usage.limitsRetry")}
        onAction={limits.refresh}
      />
    );
  }

  return (
    <div className="usage-limits">
      <div className="usage-limits-intro">
        <div>
          <h2>{tr("usage.limits")}</h2>
          <p>{tr("usage.limitsIntro")}</p>
        </div>
        <Button size="sm" variant="quiet" busy={limits.refreshing} onClick={limits.refresh}>
          {tr("usage.limitRefreshAll")}
        </Button>
      </div>

      {limits.error ? (
        <div className="usage-limit-source-error" role="status">
          {tr("usage.limitsRefreshFailed", { error: limits.error })}
        </div>
      ) : null}

      <div className="usage-limit-summary">
        <SummaryStat label={tr("usage.limitsSummarySources")} value={String(visible.length)} />
        <SummaryStat
          label={tr("usage.limitsSummaryLowest")}
          value={summary.lowest ? `${Math.round(summary.lowest.remaining * 100)}%` : "—"}
          detail={summary.lowest ? limitSourceName(summary.lowest.provider) : undefined}
        />
        <SummaryStat
          label={tr("usage.limitsSummaryNextReset")}
          value={summary.nextReset?.window.resetsAt ? relativeTime(summary.nextReset.window.resetsAt, now) : "—"}
          detail={summary.nextReset ? limitSourceName(summary.nextReset.provider) : undefined}
        />
        <SummaryStat
          label={tr("usage.limitsSummaryAttention")}
          value={String(summary.needsAttention)}
          detail={tr(prefs.paceWarnings ? "usage.limitsAttentionBoth" : "usage.limitsAttentionLow")}
        />
      </div>

      {blocks.length ? (
        <div
          ref={listElement}
          className="usage-limit-provider-list"
          data-arranging={arrange.draggingId ? "" : undefined}
        >
          {shownBlocks.map((block) => {
            const placement = {
              id: block.id,
              engine: arrange.engine,
              held: arrange.draggingId === block.id,
              reorderable: blocks.length > 1,
              onMove: moveSourceBy,
            };
            return block.provider ? (
              <ProviderCard
                key={block.id}
                provider={block.provider}
                now={now}
                onRefresh={limits.refreshProvider}
                placement={placement}
                relayBadge={relayBadgeFor(relays, sourceHarness(block.provider))}
              />
            ) : (
              <RelayPoolCard
                key={block.id}
                relay={block.relay}
                now={now}
                sources={sourcesByHarness}
                renderSource={(source) => <SourceLimits provider={source} now={now} />}
                onRefresh={refreshSources}
                placement={placement}
              />
            );
          })}
        </div>
      ) : visible.length ? null : (
        <EmptyState
          variant="panel"
          title={tr(limits.providers.length ? "usage.limitsAllHidden" : "usage.limitsNoneDetected")}
          description={tr(limits.providers.length ? "usage.limitsEnableSource" : "usage.limitsWillShow")}
        />
      )}

      <p className="sr-only" aria-live="polite">{announcement}</p>
    </div>
  );
}

export default LimitsView;
