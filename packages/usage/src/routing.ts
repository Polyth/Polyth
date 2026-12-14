// Delegation shortlist: the account's favorites plus its most-used
// harness/model pairs, each annotated with live quota headroom, then every
// other model the enabled harnesses offer, so nothing is invisible. Pure — the
// server entry supplies observations, quota snapshots, favorites, the live
// model catalog and the harness roster. Output is sized for an agent's
// context, not a dashboard.
import type { ModelDescriptor } from "@polyth/contracts";
import { friendlyModelId } from "@polyth/contracts/model-presentation";
import type {
  ServerModelRoutingCandidate,
  ServerModelRoutingOrder,
  ServerModelRoutingOtherModels,
  ServerModelRoutingPlacement,
  ServerModelRoutingQuota,
  ServerModelRoutingReport,
} from "@polyth/plugins";
import type { UsageObservation } from "./analytics/contracts.ts";
import type { UsageLimitSnapshot } from "./limits.ts";
import { currentLimitSources, windowMetersModel } from "./limitSources.ts";
import { canonicalHarnessId, canonicalProviderId, isPlaceholderProviderId } from "./providerIdentity.ts";

export const DEFAULT_ROUTING_LIMIT = 12;
const MAX_ROUTING_LIMIT = 50;
export const DEFAULT_ROUTING_WINDOW_DAYS = 30;
/** Oldest server catalog copy a shortlist may be built from. Harness-level
 *  discovery TTLs still apply beneath it. */
export const ROUTING_CATALOG_MAX_AGE_MS = 60_000;
/** Other (unstarred, unused) models the text names per harness; the rest are
 *  one `harnessId` call away. */
const OTHER_MODELS_PER_HARNESS = 15;
/** The same bound when the caller asked for one harness. */
const OTHER_MODELS_ONE_HARNESS = 200;

interface ModelRoutingInput {
  observations: readonly UsageObservation[];
  snapshots: readonly UsageLimitSnapshot[];
  /** `harness::provider/model` keys in the user's order. */
  favorites: readonly string[];
  /** The live native catalog across harnesses. Every pair is named as the row
   *  a spawn must select: telemetry reports what ran (`claude-opus-5-5`),
   *  which can be an alias row's resolution (`opus`) rather than a row, and
   *  harnesses retire models. A harness without rows here (catalog
   *  unreadable or absent) passes its pairs through unverified. */
  catalog?: readonly ModelDescriptor[];
  available: (harnessId: string) => boolean;
  now: number;
  windowDays?: number;
  limit?: number;
  /** Restrict to one harness; quotas then cover only its candidates. */
  harnessId?: string;
  /** Rank exactly these `harness::provider/model` keys, whether or not they
   *  were used (a caller's own allow-list); pairs the live catalog no longer
   *  offers are left out like any other. */
  pairs?: readonly string[];
  /** Never list these `harness::provider/model` keys. Matched after catalog
   *  naming and by the model an alias runs, so excluding `opus` also hides a
   *  `default` row that runs the same model. */
  exclude?: readonly string[];
  /** Never list a row of these harnesses. */
  excludeHarnesses?: readonly string[];
  /** Rename a pair's harness to the one a spawn must name: a member account
   *  the Space keeps for a family Relay only (disabled in Harness Settings
   *  while the Relay is enabled) runs through that Relay, so its rows are
   *  re-owned to the Relay id and verified against the Relay's catalog. */
  relayHarness?: (harnessId: string) => string | undefined;
  /** The person's own order on top of the automatic one. */
  order?: ServerModelRoutingOrder;
  /** Rows `text` prints when fewer than `limit`. */
  textLimit?: number;
  /** Registry name of a harness, when it is registered. */
  harnessName?: (harnessId: string) => string | undefined;
}

/** `harness::provider/model`; the model id itself may contain `/`. */
export function parseFavoriteKey(key: string): { harnessId: string; providerID: string; modelID: string } | undefined {
  const split = key.indexOf("::");
  const harnessId = split > 0 ? key.slice(0, split) : "opencode";
  const rest = split > 0 ? key.slice(split + 2) : key;
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return undefined;
  return { harnessId: canonicalHarnessId(harnessId), providerID: rest.slice(0, slash), modelID: rest.slice(slash + 1) };
}

/** Metered windows only: balances and zero-limit placeholders carry no headroom. */
const meteredWindows = (snapshot: UsageLimitSnapshot) =>
  snapshot.windows.filter((window) => window.limit > 0
    && !snapshot.balances.some((balance) => balance.id === window.id));

interface Pair {
  harnessId: string;
  providerID: string;
  modelID: string;
}

interface Tally extends Pair {
  turns: number;
  failed: number;
  sessions: Set<string>;
  lastUsedAt: number;
  /** False when the harness's catalog could not confirm the pair. */
  listed: boolean;
  /** The member accounts a Relay re-owning keeps quota attribution on: every
   *  member whose pairs merged into this row (a favorite and real use of the
   *  same Relay model may name different accounts). */
  quotaHarnessIds?: string[];
  /** What an alias row runs now (`Claude Opus 5.5` for `opus`). */
  runs?: string;
  /** Ids a `<model>/<period>` quota window may name: the row and what it runs. */
  quotaModel: string;
  /** The concrete model this selection runs (the row itself when concrete). */
  concrete: string;
}

const pairKey = (harnessId: string, providerID: string, modelID: string): string =>
  `${harnessId}\u0000${providerID}\u0000${modelID}`;

const words = (value: string): string[] => value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** An alias that names part of what it runs (`opus` for `claude-opus-5-5`)
 *  says which model was meant; one that does not (`default`) only follows
 *  whatever the account default is today. */
const aliasNamesModel = (alias: string, concrete: string): boolean => {
  const have = new Set(words(concrete));
  const need = words(alias);
  return need.length > 0 && need.every((word) => have.has(word));
};

type Resolution =
  | { kind: "listed"; row: ModelDescriptor }
  | { kind: "unverified" }
  | { kind: "unlisted" };

/**
 * Name a pair the way its harness's live catalog does. The exact row wins;
 * then a row whose provider is only spelled differently (`claude-code` and
 * `anthropic`); then an alias row that resolves to the reported id; then the
 * row whose advertised variant the id spells out (`gemini-3.8-flash-high` for
 * `gemini-3.8-flash` with a `high` variant). A catalog that lists none of
 * these no longer offers the pair.
 */
const createCatalogResolver = (catalog: readonly ModelDescriptor[]) => {
  const byHarness = new Map<string, ModelDescriptor[]>();
  for (const row of catalog) {
    if (!row.harnessId) continue;
    const harnessId = canonicalHarnessId(row.harnessId);
    byHarness.set(harnessId, [...byHarness.get(harnessId) ?? [], row]);
  }
  const provider = (id: string): string => canonicalProviderId(id) || id.trim();
  return (pair: Pair, preferred: (row: ModelDescriptor) => number | undefined): Resolution => {
    const rows = byHarness.get(pair.harnessId);
    if (!rows?.length) return { kind: "unverified" };
    const sameProvider = (row: ModelDescriptor): boolean => provider(row.providerID) === provider(pair.providerID);
    const exact = rows.find((row) => row.providerID === pair.providerID && row.modelID === pair.modelID)
      ?? rows.find((row) => sameProvider(row) && row.modelID === pair.modelID);
    if (exact) return { kind: "listed", row: exact };
    const aliases = rows.filter((row) => sameProvider(row) && row.resolvedModelID === pair.modelID);
    if (!aliases.length) {
      const variant = rows.find((row) => sameProvider(row)
        && row.variants?.some((name) => pair.modelID === `${row.modelID}-${name}`));
      return variant ? { kind: "listed", row: variant } : { kind: "unlisted" };
    }
    // Several aliases can run the same model (`default` and `opus`): the
    // user's own star decides first, then the alias that names the model,
    // then catalog order.
    const starred = aliases
      .filter((row) => preferred(row) !== undefined)
      .sort((a, b) => preferred(a)! - preferred(b)!)[0];
    return {
      kind: "listed",
      row: starred ?? aliases.find((row) => aliasNamesModel(row.modelID, pair.modelID)) ?? aliases[0]!,
    };
  };
};

export function buildModelRouting(input: ModelRoutingInput): ServerModelRoutingReport {
  const { report, textReport } = rankModelRouting(input);
  return { ...report, text: formatModelRouting(textReport, Boolean(input.harnessId)) };
}

type RankedReport = Omit<ServerModelRoutingReport, "text">;

function rankModelRouting(input: ModelRoutingInput): { report: RankedReport; textReport: RankedReport } {
  const windowDays = Math.max(1, Math.min(365, Math.round(input.windowDays ?? DEFAULT_ROUTING_WINDOW_DAYS)));
  const limit = Math.max(1, Math.min(MAX_ROUTING_LIMIT, Math.round(input.limit ?? DEFAULT_ROUTING_LIMIT)));
  const textLimit = input.textLimit === undefined ? limit : Math.max(1, Math.min(limit, Math.round(input.textLimit)));
  const from = input.now - windowDays * 86_400_000;
  const onlyHarness = input.harnessId ? canonicalHarnessId(input.harnessId) : undefined;

  // What telemetry reported, before naming it as a catalog row.
  const observed = new Map<string, Omit<Tally, "listed" | "runs" | "quotaModel" | "concrete">>();
  for (const observation of input.observations) {
    if (observation.timestamp < from || !observation.modelId) continue;
    const harnessId = canonicalHarnessId(observation.harnessId);
    if (harnessId === "unknown" || isPlaceholderProviderId(observation.providerId)) continue;
    if (onlyHarness && harnessId !== onlyHarness) continue;
    const providerID = observation.providerId!.trim();
    const key = pairKey(harnessId, providerID, observation.modelId);
    const tally = observed.get(key) ?? {
      harnessId, providerID, modelID: observation.modelId, turns: 0, failed: 0, sessions: new Set<string>(), lastUsedAt: 0,
    };
    tally.turns += 1;
    if (observation.status === "failed") tally.failed += 1;
    tally.sessions.add(observation.sessionId);
    tally.lastUsedAt = Math.max(tally.lastUsedAt, observation.timestamp);
    observed.set(key, tally);
  }

  const resolve = createCatalogResolver(input.catalog ?? []);
  // A member account kept for a Relay only runs through that Relay: its pairs
  // are re-owned before anything else, so catalog resolution, exclusions,
  // allow-lists and candidate keys all agree on the spawn's harness id.
  const relayOf = input.relayHarness ?? (() => undefined);
  const spawnPair = (pair: Pair): { pair: Pair; from?: string } => {
    const relay = relayOf(pair.harnessId);
    return relay ? { pair: { ...pair, harnessId: canonicalHarnessId(relay) }, from: pair.harnessId } : { pair };
  };
  const tallies = new Map<string, Tally>();
  const unlisted = new Set<string>();
  /** The tally a pair counts toward, keyed by the selection a spawn names. */
  const target = (raw: Pair, preferred: (row: ModelDescriptor) => number | undefined): [string, Tally] | undefined => {
    const { pair, from } = spawnPair(raw);
    const resolution = resolve(pair, preferred);
    if (resolution.kind === "unlisted") {
      unlisted.add(pairKey(raw.harnessId, raw.providerID, raw.modelID));
      return undefined;
    }
    const selection: Pair = resolution.kind === "listed"
      ? { harnessId: pair.harnessId, providerID: resolution.row.providerID, modelID: resolution.row.modelID }
      : { harnessId: pair.harnessId, providerID: pair.providerID, modelID: pair.modelID };
    const key = pairKey(selection.harnessId, selection.providerID, selection.modelID);
    let tally = tallies.get(key);
    if (tally && from && !tally.quotaHarnessIds?.includes(from)) {
      tally.quotaHarnessIds = [...tally.quotaHarnessIds ?? [], from];
    }
    if (!tally) {
      const runs = resolution.kind === "listed" && resolution.row.resolvedModelID !== resolution.row.modelID
        ? resolution.row.resolvedModelID
        : undefined;
      tally = {
        ...selection, turns: 0, failed: 0, sessions: new Set(), lastUsedAt: 0,
        listed: resolution.kind === "listed",
        ...(from ? { quotaHarnessIds: [from] } : {}),
        ...(runs ? { runs: friendlyModelId(runs) } : {}),
        quotaModel: runs ? `${selection.modelID} ${runs}` : selection.modelID,
        concrete: runs ?? selection.modelID,
      };
      tallies.set(key, tally);
    }
    return [key, tally];
  };

  const favoriteRank = new Map<string, number>();
  input.favorites.forEach((raw, index) => {
    const parsed = parseFavoriteKey(raw);
    if (!parsed || onlyHarness && parsed.harnessId !== onlyHarness) return;
    const resolved = target(parsed, () => undefined);
    if (resolved && !favoriteRank.has(resolved[0])) favoriteRank.set(resolved[0], index);
  });
  const starred = (harnessId: string) => (row: ModelDescriptor): number | undefined =>
    favoriteRank.get(pairKey(harnessId, row.providerID, row.modelID));
  // A pin is an explicit choice: like a favorite it is listed even unused.
  const pinRank = new Map<string, number>();
  (input.order?.pin ?? []).forEach((raw, index) => {
    const parsed = parseFavoriteKey(raw);
    if (!parsed || onlyHarness && parsed.harnessId !== onlyHarness) return;
    const resolved = target(parsed, starred(parsed.harnessId));
    if (resolved && !pinRank.has(resolved[0])) pinRank.set(resolved[0], index);
  });
  for (const pair of observed.values()) {
    const resolved = target(pair, starred(pair.harnessId));
    if (!resolved) continue;
    const tally = resolved[1];
    tally.turns += pair.turns;
    tally.failed += pair.failed;
    for (const sessionId of pair.sessions) tally.sessions.add(sessionId);
    tally.lastUsedAt = Math.max(tally.lastUsedAt, pair.lastUsedAt);
  }

  // An explicit allow-list replaces the usage shortlist: unused pairs are
  // ranked too, and nothing outside the list is.
  let only: Set<string> | undefined;
  if (input.pairs) {
    only = new Set();
    for (const raw of input.pairs) {
      const parsed = parseFavoriteKey(raw);
      if (!parsed || onlyHarness && parsed.harnessId !== onlyHarness) continue;
      const resolved = target(parsed, starred(parsed.harnessId));
      if (resolved) only.add(resolved[0]);
    }
  }

  // Exclusions name a model, not a spelling of it: the row a key resolves to
  // and the concrete model that row runs are both hidden.
  const sameModel = (harnessId: string, providerID: string, modelID: string): string =>
    pairKey(harnessId, canonicalProviderId(providerID) || providerID.trim(), modelID);
  const excludedRows = new Set<string>();
  const excludedModels = new Set<string>();
  for (const raw of input.exclude ?? []) {
    const parsed = parseFavoriteKey(raw);
    if (!parsed) continue;
    const { pair } = spawnPair(parsed);
    const resolution = resolve(pair, starred(parsed.harnessId));
    if (resolution.kind === "unlisted") continue;
    const row = resolution.kind === "listed" ? resolution.row : undefined;
    const providerID = row?.providerID ?? pair.providerID;
    const modelID = row?.modelID ?? pair.modelID;
    excludedRows.add(pairKey(pair.harnessId, providerID, modelID));
    excludedModels.add(sameModel(pair.harnessId, providerID, row?.resolvedModelID ?? modelID));
  }
  const excludedHarnesses = new Set((input.excludeHarnesses ?? []).map(canonicalHarnessId));
  // Demotions name a row the same way, without listing an unused one.
  const demoteRank = new Map<string, number>();
  (input.order?.demote ?? []).forEach((raw, index) => {
    const parsed = parseFavoriteKey(raw);
    if (!parsed) return;
    const { pair } = spawnPair(parsed);
    const resolution = resolve(pair, starred(parsed.harnessId));
    if (resolution.kind === "unlisted") return;
    const row = resolution.kind === "listed" ? resolution.row : undefined;
    const key = pairKey(pair.harnessId, row?.providerID ?? pair.providerID, row?.modelID ?? pair.modelID);
    if (!demoteRank.has(key)) demoteRank.set(key, index);
  });
  const harnessRules = new Map<string, "prefer" | "avoid">();
  for (const [harnessId, rule] of Object.entries(input.order?.harnesses ?? {})) {
    if (rule === "prefer" || rule === "avoid") harnessRules.set(canonicalHarnessId(harnessId), rule);
  }
  let excluded = 0;
  const kept = ([key, tally]: [string, Tally]): boolean => {
    if (only && !only.has(key)) return false;
    if (excludedHarnesses.has(tally.harnessId)
      || excludedRows.has(key) || excludedModels.has(sameModel(tally.harnessId, tally.providerID, tally.concrete))) {
      excluded += 1;
      return false;
    }
    return true;
  };

  const snapshots = input.snapshots;
  const sourcesOf = (pair: { harnessId: string; quotaHarnessIds?: readonly string[]; providerID: string; modelID: string }): Set<string> =>
    // Quotas stay attributed to the member accounts a Relay row runs on; the
    // Relay itself has no plan of its own.
    new Set((pair.quotaHarnessIds ?? [pair.harnessId]).flatMap((resolvedHarnessId) =>
      currentLimitSources(
        { resolvedHarnessId, model: { providerID: pair.providerID, modelID: pair.modelID } },
        snapshots,
      )));

  const sourcesByPair = new Map<string, Set<string>>();
  const candidates: ServerModelRoutingCandidate[] = [...tallies.entries()].filter(kept).map(([key, tally]) => {
    let quotaUsed: number | undefined;
    let quotaWindow: ServerModelRoutingCandidate["quotaWindow"];
    let blockedUntil: number | undefined;
    let blocked = false;
    const quotaWindows: Array<{ sourceId: string; windowId: string }> = [];
    const sources = sourcesOf(tally);
    sourcesByPair.set(key, sources);
    for (const snapshot of snapshots) {
      if (!sources.has(snapshot.providerId)) continue;
      for (const window of meteredWindows(snapshot)) {
        if (!windowMetersModel(snapshot, window.id, tally.quotaModel)) continue;
        // A window whose reset already passed no longer constrains anything.
        if (window.resetsAt !== undefined && window.resetsAt <= input.now) continue;
        quotaWindows.push({ sourceId: snapshot.providerId, windowId: window.id });
        const used = Math.min(1, window.used / window.limit);
        if (quotaUsed === undefined || used > quotaUsed) {
          const pace = snapshot.pace[window.id]?.pace;
          quotaWindow = {
            sourceId: snapshot.providerId,
            label: window.label,
            ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
            ...(pace ? { pace } : {}),
          };
        }
        quotaUsed = Math.max(quotaUsed ?? 0, used);
        if (used >= 1) {
          blocked = true;
          if (window.resetsAt !== undefined) blockedUntil = Math.max(blockedUntil ?? 0, window.resetsAt);
        }
      }
    }
    const available = input.available(tally.harnessId);
    const harnessName = input.harnessName?.(tally.harnessId);
    const favoriteIndex = favoriteRank.get(key);
    const harnessRule = harnessRules.get(tally.harnessId);
    const placed: ServerModelRoutingPlacement | undefined = pinRank.has(key) ? "pinned"
      : demoteRank.has(key) ? "demoted"
        : harnessRule === "prefer" ? "preferred"
          : harnessRule === "avoid" ? "avoided"
            : undefined;
    return {
      harnessId: tally.harnessId,
      providerID: tally.providerID,
      modelID: tally.modelID,
      ...(tally.runs ? { runs: tally.runs } : {}),
      listed: tally.listed,
      favorite: favoriteIndex !== undefined,
      turns: tally.turns,
      sessions: tally.sessions.size,
      failed: tally.failed,
      ...(tally.lastUsedAt ? { lastUsedAt: tally.lastUsedAt } : {}),
      available,
      ...(quotaUsed !== undefined ? { quotaUsed } : {}),
      ...(quotaWindow ? { quotaWindow } : {}),
      ...(blockedUntil !== undefined ? { blockedUntil } : {}),
      blocked,
      ...(harnessName ? { harnessName } : {}),
      ...(favoriteIndex !== undefined ? { favoriteIndex } : {}),
      ...(placed ? { placed } : {}),
      ...(quotaWindows.length ? { quotaWindows } : {}),
    };
  });

  // Usable before unusable; then the person's own order (pins, preferred
  // harnesses, the rest, avoided harnesses, demotions); inside each tier
  // favorites in the user's order weighted by real use, then everything else
  // by use. A favorite nobody has run in the window still outranks an
  // unstarred model with a handful of turns.
  const usable = (candidate: ServerModelRoutingCandidate): number => candidate.available && !candidate.blocked ? 0 : 1;
  const rankKey = (candidate: ServerModelRoutingCandidate): string =>
    pairKey(candidate.harnessId, candidate.providerID, candidate.modelID);
  const TIER: Record<ServerModelRoutingPlacement | "none", number> = { pinned: 0, preferred: 1, none: 2, avoided: 3, demoted: 4 };
  const tier = (candidate: ServerModelRoutingCandidate): number => TIER[candidate.placed ?? "none"];
  const within = (candidate: ServerModelRoutingCandidate): number =>
    candidate.placed === "pinned" ? pinRank.get(rankKey(candidate)) ?? 0
      : candidate.placed === "demoted" ? demoteRank.get(rankKey(candidate)) ?? 0
        : 0;
  candidates.sort((a, b) =>
    usable(a) - usable(b)
    || tier(a) - tier(b)
    || within(a) - within(b)
    || Number(b.favorite) - Number(a.favorite)
    || b.turns - a.turns
    || (favoriteRank.get(rankKey(a)) ?? 0) - (favoriteRank.get(rankKey(b)) ?? 0)
    || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));

  // Everything else the enabled harnesses offer, so an agent never mistakes
  // "not starred and not used lately" for "not available". An allow-list
  // caller asked for exactly its pairs; never-delegate models and providers
  // without credentials stay out.
  const others: ServerModelRoutingOtherModels[] = [];
  if (!only) {
    const byHarness = new Map<string, ServerModelRoutingOtherModels>();
    for (const row of input.catalog ?? []) {
      if (!row.harnessId || row.connected === false) continue;
      const harnessId = canonicalHarnessId(row.harnessId);
      if (onlyHarness && harnessId !== onlyHarness) continue;
      if (excludedHarnesses.has(harnessId) || relayOf(harnessId) || !input.available(harnessId)) continue;
      const key = pairKey(harnessId, row.providerID, row.modelID);
      const runs = row.resolvedModelID && row.resolvedModelID !== row.modelID ? row.resolvedModelID : undefined;
      if (tallies.has(key) || excludedRows.has(key)
        || excludedModels.has(sameModel(harnessId, row.providerID, runs ?? row.modelID))) continue;
      let group = byHarness.get(harnessId);
      if (!group) {
        const harnessName = input.harnessName?.(harnessId);
        group = { harnessId, ...(harnessName ? { harnessName } : {}), models: [] };
        byHarness.set(harnessId, group);
        others.push(group);
      }
      if (group.models.some((model) => model.providerID === row.providerID && model.modelID === row.modelID)) continue;
      group.models.push({ providerID: row.providerID, modelID: row.modelID, ...(runs ? { runs: friendlyModelId(runs) } : {}) });
    }
  }

  const cut = (rows: number): RankedReport => {
    const shown = candidates.slice(0, rows);
    const quotas: ServerModelRoutingQuota[] = snapshots
      .filter((snapshot) => shown.some((candidate) => sourcesByPair.get(rankKey(candidate))?.has(snapshot.providerId)))
      .map((snapshot) => {
        const metered = new Set(shown
          .filter((candidate) => sourcesByPair.get(rankKey(candidate))?.has(snapshot.providerId))
          .map((candidate) => candidate.harnessId));
        const harnessName = metered.size === 1 ? input.harnessName?.([...metered][0]!) : undefined;
        return {
          sourceId: snapshot.providerId,
          // A plan or account name ("max", "Work") helps choose; an email
          // address or a repeat of the source id is noise in model context.
          ...(snapshot.accountLabel && !snapshot.accountLabel.includes("@")
            && snapshot.accountLabel.toLowerCase() !== snapshot.providerId.toLowerCase()
            ? { label: snapshot.accountLabel }
            : {}),
          ...(harnessName ? { harnessName } : {}),
          windows: meteredWindows(snapshot).map((window) => {
            const pace = snapshot.pace[window.id]?.pace;
            return {
              id: window.id,
              label: window.label,
              used: Math.min(1, window.used / window.limit),
              ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
              ...(pace ? { pace } : {}),
            };
          }),
          stale: snapshot.stale,
          fetchedAt: snapshot.fetchedAt,
        };
      })
      .filter((quota) => quota.windows.length > 0);
    return {
      windowDays,
      generatedAt: input.now,
      candidates: shown,
      quotas,
      omitted: candidates.length - shown.length,
      unlisted: unlisted.size,
      ...(excluded ? { excluded } : {}),
      ...(input.catalog?.length ? {} : { catalogUnavailable: true }),
      ...(others.length ? { others } : {}),
    };
  };
  const report = cut(limit);
  return { report, textReport: textLimit === limit ? report : cut(textLimit) };
}

const percent = (fraction: number): string => `${Math.round(fraction * 100)}%`;

export function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 10) return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d${hours % 24 ? `${hours % 24}h` : ""}`;
}

/** One line per candidate and per quota source — the agent-facing form. */
function formatModelRouting(report: Omit<ServerModelRoutingReport, "text">, oneHarness: boolean): string {
  const naming = report.catalogUnavailable ? "" : "; models as each harness's live catalog names them";
  const lines = [
    `Delegation candidates (★=favorite, ${report.windowDays}d use, quota = fullest applicable window used${naming}). Spawn: agent.spawn harnessId=<harness> model={providerID,modelID}.`,
  ];
  if (report.catalogUnavailable && report.candidates.length) {
    lines.push("(no live model catalog could be read: model ids below are unverified)");
  }
  if (!report.candidates.length) lines.push("(no favorites or recent usage; agent.spawn without a model uses Polyth Auto)");
  report.candidates.forEach((candidate, index) => {
    const parts = [
      `${index + 1}. ${candidate.favorite ? "★ " : ""}${candidate.harnessId} ${candidate.providerID}/${candidate.modelID}${candidate.runs ? ` (${candidate.runs})` : ""}`,
      candidate.turns
        ? `${candidate.turns}t/${candidate.sessions}s${candidate.failed ? ` ${percent(candidate.failed / candidate.turns)} fail` : ""}${candidate.lastUsedAt ? ` last ${formatDuration(report.generatedAt - candidate.lastUsedAt)} ago` : ""}`
        : "unused",
      candidate.placed === "pinned" ? "pinned by the person" : "",
      candidate.quotaUsed !== undefined ? `quota ${percent(candidate.quotaUsed)}` : "",
      !candidate.available ? "UNAVAILABLE: harness not running" : "",
      candidate.available && !candidate.listed && !report.catalogUnavailable ? "model unverified: no live catalog" : "",
      candidate.blocked
        ? `BLOCKED${candidate.blockedUntil ? ` ~${formatDuration(candidate.blockedUntil - report.generatedAt)}` : ""}`
        : "",
    ].filter(Boolean);
    lines.push(parts.join(" · "));
  });
  if (report.omitted > 0) lines.push(`(+${report.omitted} more; raise parameters.limit)`);
  if (report.unlisted > 0) {
    lines.push(`(${report.unlisted} used or starred model${report.unlisted === 1 ? " is" : "s are"} no longer offered by ${report.unlisted === 1 ? "its harness" : "their harnesses"}; left out)`);
  }
  if (report.excluded) {
    lines.push(`(${report.excluded} model${report.excluded === 1 ? " is" : "s are"} hidden by the person's routing policy; never delegate to ${report.excluded === 1 ? "it" : "them"})`);
  }
  if (report.others?.length) {
    const shown = oneHarness ? OTHER_MODELS_ONE_HARNESS : OTHER_MODELS_PER_HARNESS;
    lines.push(`Other models the enabled harnesses offer (not starred, unused in ${report.windowDays}d). Prefer the list above; when it has nothing usable or nothing fit for this task, propose one of these and ask the person before spawning it:`);
    for (const group of report.others) {
      const models = group.models.slice(0, shown)
        .map((model) => `${model.providerID}/${model.modelID}${model.runs ? ` (${model.runs})` : ""}`);
      const more = group.models.length - models.length;
      lines.push(`- ${group.harnessId}: ${models.join(", ")}${more > 0 ? ` (+${more} more: agent.models harnessId=${group.harnessId})` : ""}`);
    }
  }
  if (report.quotas.length) {
    lines.push("Quotas:");
    for (const quota of report.quotas) {
      const windows = quota.windows.map((window) =>
        `${window.label.split(" · ")[0]} ${percent(window.used)}${window.resetsAt && window.resetsAt > report.generatedAt ? ` ↻${formatDuration(window.resetsAt - report.generatedAt)}` : ""}${window.pace === "over" ? " over-pace" : ""}`);
      lines.push(`- ${quota.sourceId}${quota.label ? ` (${quota.label})` : ""}: ${windows.join(", ")}${quota.stale ? " [stale]" : ""}`);
    }
  }
  return lines.join("\n");
}
