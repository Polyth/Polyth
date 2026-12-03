// Settings → Voice → Listening → Models on this computer: every speech
// recognition model the server can run. The page opens on what listens now,
// then the models already on the server, then the ones to download. A person
// picks by what matters to them — their language, accuracy, speed, size — and
// never needs to know an engine. Choosing one goes through the voice guide
// like every other choice; downloading and deleting call the server's model
// routes.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  languageFit,
  voiceLine,
  type VoiceGuideDownload,
  type VoiceOffer,
} from "../src/browser.ts";
import { takeOffer } from "./voiceGuideState.ts";
import { planVoice } from "./voiceGuideClient.ts";
import { downloadProgress, formatSize, joinFacts, languageName, listNames, sentence } from "./voiceFacts.ts";
import { BackLink, ViewHeading } from "./voiceParts.tsx";
import { setVoicePrefs } from "./voice.tsx";
import type { VoiceViewProps } from "./VoiceLanding.tsx";
import { EmptyState, ErrorState } from "../../../apps/web/src/components/settings/parts.tsx";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import {
  Badge, Button, ChevronDownIcon, confirmAlert, DeleteIcon, Icon, IconButton, InfoIcon, Menu, MoreIcon, Progress,
  SearchIcon, TextInput, type MenuEntry,
} from "../../../apps/web/src/components/ui/index.ts";

/** One model as the server's model routes report it. */
export interface ModelState {
  id: string;
  label: string;
  state: "missing" | "downloading" | "installed" | "failed";
  downloadedBytes: number;
  totalBytes: number;
  diskBytes?: number;
  error?: string;
}

interface ModelsResponse {
  models: ModelState[];
  freeBytes?: number;
  runtime?: { state: string };
}

/** A local listening offer joined with what the server holds of its model. */
export interface ModelRow {
  offer: VoiceOffer | null;
  id: string;
  label: string;
  installed: boolean;
  inUse: boolean;
  download: VoiceGuideDownload | null;
  /** Position in the recommendation for the person's needs; lower is better. */
  rank: number;
  diskBytes?: number;
  totalBytes: number;
}

export type ModelLanguageFilter = "mine" | "all" | string;

/** What makes one model a better pick than another the person holds. */
export type BetterReason = "accuracy" | "speed" | "size" | "languages";

const fetchJson = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(path, init);
  const body = await response.json().catch(() => ({})) as T & { message?: string; error?: string };
  if (!response.ok) throw new Error(body.message ?? body.error ?? `HTTP ${response.status}`);
  return body;
};

const displayNames = new Map<string, Intl.DisplayNames | null>();

/** A language's name in `locale`, as a word inside a sentence ("including
 *  ukrainian" in Ukrainian, "including Ukrainian" in English). */
function languageIn(locale: string, code: string): string {
  let names = displayNames.get(locale);
  if (names === undefined) {
    try {
      names = new Intl.DisplayNames([locale], { type: "language" });
    } catch {
      names = null;
    }
    displayNames.set(locale, names);
  }
  try {
    return names?.of(code) ?? code;
  } catch {
    return code;
  }
}

const languageWord = (code: string): string => languageIn(getLocale(), code);

const localModelOf = (offer: VoiceOffer): string | undefined =>
  offer.apply.kind === "listen" ? offer.apply.localModel : undefined;

/** A 1–3 grade spread over the meter's five steps when a list has no finer mark. */
const fromGrade = (grade: number): number => grade === 3 ? 5 : grade === 2 ? 3 : 1;

const scoresOf = (offer: VoiceOffer): { accuracy: number; speed: number } =>
  offer.scores ?? { accuracy: fromGrade(offer.quality), speed: fromGrade(offer.speed) };

/** The rows of the page: every local listening offer in recommended order,
 *  then models on disk that no offer names (an older preset), so they can
 *  still be deleted. */
export function modelRows(input: {
  offers: readonly VoiceOffer[];
  ranked: readonly string[];
  installed: readonly string[];
  downloads: readonly VoiceGuideDownload[];
  selected: string | null;
  models: readonly ModelState[];
}): ModelRow[] {
  const byId = new Map(input.models.map((model) => [model.id, model]));
  const rankOf = (offerId: string): number => {
    const index = input.ranked.indexOf(offerId);
    return index === -1 ? input.ranked.length + 1 : index;
  };
  const rows: ModelRow[] = [];
  const named = new Set<string>();
  for (const offer of input.offers) {
    const id = localModelOf(offer);
    if (!id || offer.role !== "listen" || offer.status === "retired" || named.has(id)) continue;
    named.add(id);
    const model = byId.get(id);
    rows.push({
      offer,
      id,
      label: offer.label,
      installed: input.installed.includes(id),
      inUse: offer.id === input.selected,
      download: input.downloads.find((item) => item.kind === "model" && item.id === id) ?? null,
      rank: rankOf(offer.id),
      ...(model?.diskBytes ? { diskBytes: model.diskBytes } : {}),
      totalBytes: model?.totalBytes || offer.needs.downloadBytes || 0,
    });
  }
  for (const model of input.models) {
    if (named.has(model.id) || model.state !== "installed") continue;
    rows.push({
      offer: null, id: model.id, label: model.label, installed: true, inUse: false, download: null,
      rank: Number.MAX_SAFE_INTEGER, ...(model.diskBytes ? { diskBytes: model.diskBytes } : {}), totalBytes: model.totalBytes,
    });
  }
  // A selected model still downloading stays "in use": it is what the person chose.
  return rows.sort((a, b) => Number(b.inUse) - Number(a.inUse) || a.rank - b.rank || a.label.localeCompare(b.label));
}

/** Whether a row is shown for the language filter and the typed words. The
 *  words also find a model by a language it hears, by its name in the page's
 *  language or in English ("Chinese", "китайська"). */
export function rowMatches(row: ModelRow, filter: ModelLanguageFilter, mine: readonly string[], query: string, locale = "en"): boolean {
  const offer = row.offer;
  const words = query.trim().toLocaleLowerCase();
  if (words) {
    const languages = (offer?.languages ?? []).filter((language) => language !== "*")
      .flatMap((language) => [languageIn(locale, language), languageIn("en", language)]);
    const text = [row.label, offer?.vendor, voiceLine(offer?.summary, locale), ...languages].filter(Boolean).join(" ").toLocaleLowerCase();
    if (!text.includes(words)) return false;
  }
  if (!offer || filter === "all") return true;
  const wanted = filter === "mine" ? mine : [filter];
  return wanted.length === 0 || wanted.some((language) => languageFit(offer, language) > 0);
}

/** Why `candidate` is worth taking in place of `current`, or null when it is
 *  not at least as good in everything the page shows: it hears each of the
 *  person's languages at least as well, is at least as accurate and as fast,
 *  and keeps text-as-you-speak when `current` has it. It must also improve on
 *  something: accuracy, speed, size or the number of languages. */
export function replacementReasons(current: ModelRow, candidate: ModelRow, mine: readonly string[]): BetterReason[] | null {
  const now = current.offer;
  const next = candidate.offer;
  if (!now || !next || current.id === candidate.id) return null;
  if (mine.some((language) => languageFit(next, language) < languageFit(now, language))) return null;
  if (now.live && !next.live) return null;
  const was = scoresOf(now);
  const will = scoresOf(next);
  if (will.accuracy < was.accuracy || will.speed < was.speed) return null;
  const reasons: BetterReason[] = [];
  if (will.accuracy > was.accuracy) reasons.push("accuracy");
  if (will.speed > was.speed) reasons.push("speed");
  const size = current.diskBytes ?? current.totalBytes;
  if (candidate.totalBytes > 0 && size > 0 && candidate.totalBytes < size) reasons.push("size");
  const broad = (offer: VoiceOffer) => offer.languages.includes("*");
  if (!broad(now) && !broad(next) && next.languages.length > now.languages.length) reasons.push("languages");
  return reasons.length > 0 ? reasons : null;
}

function Meter({ label, value }: { label: string; value: number }) {
  return (
    <span className="vp-meter" role="meter" aria-label={label} aria-valuemin={1} aria-valuemax={5} aria-valuenow={value}
      aria-valuetext={tr("voicepage.models.meterValue", { value, max: 5 })}>
      <span className="vp-meter-label" aria-hidden="true">{label}</span>
      <span className="vp-meter-dots" aria-hidden="true">
        {[1, 2, 3, 4, 5].map((step) => <span key={step} className="vp-meter-dot" data-on={step <= value ? "" : undefined} />)}
      </span>
    </span>
  );
}

function LanguagesFact({ offer, yours, listId, open, onToggle }: {
  offer: VoiceOffer;
  /** The person's languages to name when the model hears them well. */
  yours: readonly string[];
  listId: string;
  open: boolean;
  onToggle: () => void;
}) {
  // "*" is a broad multilingual model: no list to open.
  const broad = offer.languages.includes("*");
  const count = broad ? 1 : offer.languages.length;
  const label = broad ? tr("voicepage.models.anyLanguage")
    : count === 1
      ? sentence(tr("voicepage.models.onlyLanguage", { language: languageWord(offer.languages[0]!) }))
      : tr("voicepage.models.languages", { count });
  const named = count > 1 ? yours.filter((language) => languageFit(offer, language) >= 2).map(languageWord) : [];
  return (
    <li className="vp-model-fact">
      {count > 1 ? (
        <button type="button" className="vp-model-langs" aria-expanded={open} aria-controls={listId} onClick={onToggle}>
          <span>{label}</span>
          <Icon icon={ChevronDownIcon} size="sm" />
        </button>
      ) : <span className="vp-model-strong">{label}</span>}
      {named.length > 0 && <span className="vp-model-yours">{tr("voicepage.models.includes", { languages: listNames(named) })}</span>}
    </li>
  );
}

const languageList = (offer: VoiceOffer): string => offer.languages.filter((language) => language !== "*").map(languageName)
  .sort((a, b) => a.localeCompare(b, getLocale())).join(", ");

/** What listens now, said first: the page is where a person changes it. */
function NowListening({ label, ready, onChange }: { label: string; ready: boolean; onChange: () => void }) {
  const state = !label ? "none" : ready ? "ready" : "waiting";
  return (
    <div className="vp-model-now" data-state={state}>
      <span className="vp-model-now-dot" aria-hidden="true" />
      <div className="vp-model-now-text">
        <span className="vp-meta">{state === "waiting" ? tr("voicepage.models.notReady") : tr("voicepage.models.nowListening")}</span>
        <span className="vp-model-now-name">{label || tr("voicepage.models.nothingYet")}</span>
      </div>
      <Button size="sm" onClick={onChange}>{tr("voicepage.models.change")}</Button>
    </div>
  );
}

const SCOPES = ["mine", "all"] as const;

/** "Your languages | All languages": one choice, one tap. */
function ScopeSwitch({ value, mine, onChange }: { value: "mine" | "all"; mine: readonly string[]; onChange: (value: "mine" | "all") => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + SCOPES.length) % SCOPES.length;
    onChange(SCOPES[next]!);
    refs.current[next]?.focus();
  };
  return (
    <div className="vp-narrow" role="radiogroup" aria-label={tr("voicepage.models.languageFilter")}>
      {SCOPES.map((scope, index) => (
        <button
          key={scope}
          ref={(element) => { refs.current[index] = element; }}
          type="button"
          role="radio"
          className="vp-narrow-option"
          aria-checked={value === scope}
          tabIndex={value === scope ? 0 : -1}
          title={scope === "mine" ? listNames(mine.map(languageName)) : undefined}
          onKeyDown={(event) => move(event, index)}
          onClick={() => onChange(scope)}
        >{scope === "mine" ? tr("voicepage.models.mine") : tr("voicepage.models.allLanguages")}</button>
      ))}
    </div>
  );
}

export default function VoiceModels({ guide, needs, go, focus }: Pick<VoiceViewProps, "guide" | "needs" | "go" | "focus">) {
  const view = guide.view;
  const configurable = guide.configurable === true;
  const mine = needs.languages;
  const [models, setModels] = useState<ModelsResponse | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [filter, setFilter] = useState<ModelLanguageFilter>(mine.length > 0 ? "mine" : "all");
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<{ at: string; text: string } | null>(null);
  const [fresh, setFresh] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [aboutScores, setAboutScores] = useState<string | null>(null);
  // A model being replaced goes once the one taking its place is on the server.
  const [replacing, setReplacing] = useState<{ from: string; to: string } | null>(null);
  const searchButton = useRef<HTMLButtonElement | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const installedKey = view?.environment.installedModels.join("|") ?? "";
  const downloadKey = view?.downloads.map((item) => `${item.id}:${item.state}`).join("|") ?? "";
  const loadModels = () => {
    void fetchJson<ModelsResponse>("/api/dictation/models").then(
      (next) => { if (alive.current) { setModels(next); setLoadError(null); } },
      (cause) => { if (alive.current) setLoadError(cause); },
    );
  };
  // Sizes on disk and free space change when a download lands or a model goes.
  useEffect(() => { if (configurable) loadModels(); }, [configurable, installedKey, downloadKey]);

  // A model that finished downloading on this screen says so until it is used.
  const seenInstalled = useRef<string[] | null>(null);
  useEffect(() => {
    // What was already here when the list first arrived is not news.
    if (!view) return;
    const now = view.environment.installedModels;
    if (seenInstalled.current) {
      const added = now.filter((id) => !seenInstalled.current!.includes(id));
      if (added.length) setFresh((list) => [...list, ...added]);
    }
    seenInstalled.current = [...now];
  }, [installedKey]);

  const offers = view?.catalog.offers ?? [];
  const ranked = useMemo(() => view
    ? planVoice(view, { ...needs, privacy: "computer" }, guide.device).listen.map((pick) => pick.offer.id)
    : [], [view, needs, guide.device]);
  const rows = useMemo(() => view ? modelRows({
    offers,
    ranked,
    installed: view.environment.installedModels,
    downloads: view.downloads,
    selected: view.selection.listen,
    models: models?.models ?? [],
  }) : [], [view, offers, ranked, models]);

  const act = async (at: string, run: () => Promise<void>) => {
    setBusy(at);
    setError(null);
    try {
      await run();
    } catch (cause) {
      if (alive.current) setError({ at, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      if (alive.current) setBusy("");
    }
  };

  // Choosing a model goes through the guide; one not downloaded yet is
  // fetched on the way.
  const choose = async (row: ModelRow) => {
    if (!row.offer) return;
    const languages = mine.filter((language) => languageFit(row.offer!, language) > 0);
    const next = await takeOffer({ offer: row.offer, languages: languages.length ? languages : mine, mainLanguage: mine[0] });
    setVoicePrefs({ guideRevision: next.catalog.revision });
    guide.adopt(next);
    setFresh((list) => list.filter((id) => id !== row.id));
  };

  const fetchModel = async (row: ModelRow) => {
    if (view?.environment.runtime !== "ready") await fetchJson("/api/dictation/runtime", { method: "POST" });
    await fetchJson(`/api/dictation/models/${encodeURIComponent(row.id)}/download`, { method: "POST" });
    guide.reload();
  };

  const deleteModel = async (row: ModelRow) => {
    await fetchJson(`/api/dictation/models/${encodeURIComponent(row.id)}`, { method: "DELETE" });
    setFresh((list) => list.filter((id) => id !== row.id));
    guide.reload();
    loadModels();
  };

  useEffect(() => {
    if (!replacing || !view) return;
    const fetching = view.downloads.find((item) => item.kind === "model" && item.id === replacing.to);
    if (fetching?.state === "failed") {
      setReplacing(null);
      return;
    }
    if (!view.environment.installedModels.includes(replacing.to)) return;
    const from = rows.find((row) => row.id === replacing.from);
    setReplacing(null);
    if (from?.installed && !from.inUse) void act(from.id, () => deleteModel(from));
  }, [installedKey, downloadKey, replacing]);

  const use = (row: ModelRow) => act(row.id, () => choose(row));

  // Fetching a model never changes what listens now, unless nothing does: then
  // the first model a person fetches is also the one they use.
  const download = (row: ModelRow) => {
    if (!view?.selection.listenReady && row.offer) return use(row);
    return act(row.id, () => fetchModel(row));
  };

  const remove = (row: ModelRow, cancel: boolean) => act(row.id, async () => {
    if (!cancel) {
      const size = row.diskBytes ?? row.totalBytes;
      const ok = await confirmAlert(tr("voicepage.models.deleteBody", { name: row.label, size: formatSize(size) }), {
        title: tr("voicepage.models.deleteTitle", { name: row.label }),
        confirmLabel: tr("voicepage.models.delete"),
        destructive: true,
      });
      if (!ok) return;
    }
    await deleteModel(row);
    if (replacing?.to === row.id) setReplacing(null);
  });

  // Replacing: the better model takes the old one's place (it listens if the
  // old one did), and the old one is deleted once the new one is here.
  const replace = (row: ModelRow, by: ModelRow) => act(row.id, async () => {
    const freed = formatSize(row.diskBytes ?? row.totalBytes);
    const ok = await confirmAlert(by.installed
      ? tr("voicepage.models.replaceBodyReady", { name: by.label, old: row.label, freed })
      : tr("voicepage.models.replaceBody", { name: by.label, old: row.label, size: formatSize(by.totalBytes), freed }), {
      title: tr("voicepage.models.replaceTitle", { name: by.label, old: row.label }),
      confirmLabel: tr("voicepage.models.replace"),
    });
    if (!ok) return;
    if (row.inUse || !view?.selection.listenReady) await choose(by);
    else if (!by.installed && !by.download) await fetchModel(by);
    if (by.installed) await deleteModel(row);
    else setReplacing({ from: row.id, to: by.id });
  });

  if (!configurable) {
    return (
      <div className="vp-stack" data-voice-view="models">
        <BackLink label={tr("voicepage.role.listening")} onClick={() => go({ view: "listening" })} />
        <ViewHeading title={tr("voicepage.models.title")} focus={focus} />
        <p className="vp-text">{guide.configurable === false ? tr("voicepage.models.elsewhere") : tr("settings.voicepage.loading")}</p>
      </div>
    );
  }

  const memoryMb = view?.environment.memoryMb;
  const runtimeUnsupported = view?.environment.runtime === "unsupported";
  const runtimeDownload = view?.downloads.find((item) => item.kind === "runtime") ?? null;
  const locale = getLocale();
  // Typed words look through every language; the filter is for browsing.
  const scope = query.trim() ? "all" : filter;
  const shown = rows.filter((row) => row.installed || row.download
    ? rowMatches(row, "all", mine, query, locale)
    : rowMatches(row, scope, mine, query, locale));
  const downloaded = shown.filter((row) => row.installed);
  const available = shown.filter((row) => !row.installed);
  const hidden = rows.filter((row) => !row.installed && !row.download && rowMatches(row, "all", mine, query, locale)).length - available.length;
  const bestRow = rows.find((row) => row.offer && row.rank === 0);
  const best = bestRow?.id;
  const usedBytes = rows.reduce((sum, row) => sum + (row.installed ? row.diskBytes ?? 0 : 0), 0);

  const tooBig = (offer: VoiceOffer | null): boolean =>
    !!offer?.needs.memoryMb && memoryMb !== undefined && offer.needs.memoryMb > memoryMb * 0.6;

  const betterFor = (row: ModelRow): { by: ModelRow; reasons: BetterReason[] } | null => {
    if (!bestRow || !row.installed || row.download || runtimeUnsupported || tooBig(bestRow.offer)) return null;
    const reasons = replacementReasons(row, bestRow, mine);
    return reasons ? { by: bestRow, reasons } : null;
  };

  // One filled button per view: when Replace offers the best model, its own
  // Download steps back.
  const replaceShown = shown.some((row) => betterFor(row) !== null);

  const reasonText = (reason: BetterReason, by: ModelRow): string =>
    reason === "accuracy" ? tr("voicepage.models.moreAccurate")
      : reason === "speed" ? tr("voicepage.models.faster")
        : reason === "size" ? tr("voicepage.models.smaller")
          : tr("voicepage.models.moreLanguages", { count: by.offer?.languages.length ?? 0 });

  const closeSearch = () => {
    setQuery("");
    setSearching(false);
    searchButton.current?.focus();
  };

  const renderRow = (row: ModelRow) => {
    const offer = row.offer;
    const progress = row.download
      ? downloadProgress(runtimeDownload && runtimeDownload.state !== "failed" ? [runtimeDownload, row.download] : [row.download])
      : null;
    const failed = progress?.failed !== null && progress?.failed !== undefined;
    const downloading = !!progress && !failed;
    const scores = offer ? scoresOf(offer) : null;
    const missing = offer ? mine.filter((language) => languageFit(offer, language) === 0) : [];
    const weak = offer ? mine.filter((language) => languageFit(offer, language) === 1) : [];
    const big = tooBig(offer);
    const slow = !!offer && !big && offer.speed === 1;
    const summary = voiceLine(offer?.summary, locale);
    const size = row.installed ? row.diskBytes ?? row.totalBytes : row.totalBytes;
    const warnings = [
      missing.length > 0 && tr("voicepage.models.notFor", { languages: listNames(missing.map(languageWord)) }),
      weak.length > 0 && tr("voicepage.models.weakFor", { languages: listNames(weak.map(languageWord)) }),
    ].filter((note): note is string => typeof note === "string");
    const nameId = `vp-model-${row.id}`;
    const better = betterFor(row);
    const pending = replacing?.from === row.id ? rows.find((item) => item.id === replacing.to) : undefined;
    const open = expanded.includes(row.id);
    const about = aboutScores === row.id;
    const more = tr("voicepage.models.moreLabel", { name: row.label });
    const menu: MenuEntry[] = row.installed && !row.inUse && !downloading
      ? [{ id: "delete", label: tr("voicepage.models.delete"), icon: DeleteIcon, danger: true, disabled: busy === row.id, onSelect: () => void remove(row, false) }]
      : [];
    const action = downloading ? (
      <Button variant="ghost" size="sm" busy={busy === row.id} aria-describedby={nameId} onClick={() => void remove(row, true)}>
        {tr("common.cancel")}
      </Button>
    ) : row.installed ? (
      !row.inUse && offer
        ? <Button size="sm" busy={busy === row.id} aria-describedby={nameId} onClick={() => void use(row)}>{tr("voicepage.models.use")}</Button>
        : null
    ) : offer ? (
      <Button size="sm" variant={row.id === best && !replaceShown ? "primary" : "quiet"} busy={busy === row.id} disabled={big || runtimeUnsupported}
        aria-describedby={nameId} onClick={() => void download(row)}>
        {failed ? tr("voicepage.progress.retry")
          : !view?.selection.listenReady ? tr("voicepage.models.downloadAndUse") : tr("voicepage.models.download")}
      </Button>
    ) : null;
    return (
      <div key={row.id} className="vp-model" data-model={row.id} {...(row.inUse ? { "data-in-use": "" } : {})}>
        <div className="vp-model-title">
          <span className="vp-model-name" id={nameId}>{row.label}</span>
          {row.inUse && <Badge tone="accent">{tr("voicepage.models.inUse")}</Badge>}
          {!row.inUse && row.id === best && <Badge tone="success">{tr("voicepage.models.recommended")}</Badge>}
          {big && <Badge tone="warning">{tr("voicepage.models.tooBigBadge")}</Badge>}
          {slow && <Badge tone="warning">{tr("voicepage.models.slowBadge")}</Badge>}
        </div>
        {(action || menu.length > 0) && (
          <div className="vp-model-actions">
            {action}
            {menu.length > 0 && (
              <Menu label={more} entries={menu} align="end">
                {(trigger) => <IconButton {...trigger} icon={MoreIcon} size="sm" variant="ghost" label={more} disabled={busy === row.id} />}
              </Menu>
            )}
          </div>
        )}
        {summary && <p className="vp-model-summary">{summary}</p>}
        <ul className="vp-model-facts">
          {offer && (
            // Under "Your languages" every row already hears them: no need to say so.
            <LanguagesFact offer={offer} yours={scope === "all" ? mine : []} listId={`${nameId}-langs`} open={open}
              onToggle={() => setExpanded((list) => open ? list.filter((id) => id !== row.id) : [...list, row.id])} />
          )}
          {size > 0 && <li className="vp-model-fact">{formatSize(size)}</li>}
          {offer && <li className="vp-model-fact">{offer.live ? tr("voicepage.models.liveFact") : tr("voicepage.models.afterStop")}</li>}
        </ul>
        {open && offer && <p className="vp-model-langlist" id={`${nameId}-langs`}>{languageList(offer)}</p>}
        {scores && (
          <div className="vp-model-scores">
            <Meter label={tr("voicepage.models.accuracy")} value={scores.accuracy} />
            <Meter label={tr("voicepage.models.speed")} value={scores.speed} />
            <IconButton icon={InfoIcon} size="sm" variant="ghost" className="vp-model-about" label={tr("voicepage.models.aboutScores")}
              aria-expanded={about} aria-controls={`${nameId}-about`} onClick={() => setAboutScores(about ? null : row.id)} />
          </div>
        )}
        {about && <p className="vp-meta vp-model-about-text" id={`${nameId}-about`}>{tr("voicepage.models.measured")}</p>}
        {warnings.map((note) => <span key={note} className="vp-model-gap">{note}</span>)}
        {!offer && <span className="vp-model-note">{tr("voicepage.models.noLonger")}</span>}
        {better && !pending && (
          <div className="vp-model-better">
            <span>{tr("voicepage.models.better", {
              name: better.by.label,
              reasons: listNames(better.reasons.map((reason) => reasonText(reason, better.by))),
            })}</span>
            <Button size="sm" variant="primary" busy={busy === row.id} aria-describedby={nameId} onClick={() => void replace(row, better.by)}>
              {tr("voicepage.models.replace")}
            </Button>
          </div>
        )}
        {pending && <span className="vp-model-note" role="status">{tr("voicepage.models.replacing", { name: pending.label })}</span>}
        {fresh.includes(row.id) && !row.inUse && <span className="vp-model-done" role="status">{tr("voicepage.models.downloaded")}</span>}
        {downloading && progress && (
          <>
            <span className="vp-model-note" aria-hidden="true">{progress.text}</span>
            <Progress className="vp-role-progress" label={progress.text}
              {...(progress.fraction === null ? { value: 0, indeterminate: true } : { value: progress.fraction })} />
          </>
        )}
        {failed && <span className="vp-role-error" role="alert">{progress?.failed || tr("voicepage.progress.failed")}</span>}
        {error?.at === row.id && <span className="vp-role-error" role="alert">{error.text}</span>}
      </div>
    );
  };

  return (
    <div className="vp-stack" data-voice-view="models">
      <BackLink label={tr("voicepage.role.listening")} onClick={() => go({ view: "listening" })} />
      <ViewHeading title={tr("voicepage.models.title")} note={tr("voicepage.models.note")} focus={focus} />
      <p className="vp-text">{tr("voicepage.models.intro")}</p>
      {!view ? (
        guide.loading
          ? <EmptyState compact busy title={tr("settings.voicepage.loading")} />
          : <ErrorState compact title={tr("voicepage.unavailable")} error={guide.error} onRetry={guide.reload} />
      ) : (
        <>
          <NowListening label={view.selection.listenLabel} ready={view.selection.listenReady} onChange={() => go({ view: "listening" })} />
          {runtimeUnsupported && <p className="vp-role-error" role="alert">{tr("voicepage.models.unsupported")}</p>}
          <div className="vp-model-tools">
            {mine.length > 0
              ? <ScopeSwitch value={filter === "all" ? "all" : "mine"} mine={mine} onChange={setFilter} />
              : <span />}
            <IconButton ref={searchButton} icon={SearchIcon} size="sm" variant="ghost" label={tr("voicepage.models.search")} pressed={searching}
              onClick={() => searching ? closeSearch() : setSearching(true)} />
          </div>
          {searching && (
            <TextInput type="search" className="vp-model-search" value={query} placeholder={tr("voicepage.models.search")} autoFocus
              aria-label={tr("voicepage.models.search")} onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                closeSearch();
              }} />
          )}
          <section className="vp-section" aria-labelledby="vp-models-server">
            <div className="vp-model-group">
              <h3 className="vp-h3" id="vp-models-server">{tr("voicepage.models.onServer")}</h3>
              {models && (
                <span className="vp-meta">{joinFacts([
                  usedBytes > 0 && tr("voicepage.models.used", { size: formatSize(usedBytes) }),
                  typeof models.freeBytes === "number" && tr("voicepage.models.free", { size: formatSize(models.freeBytes) }),
                ])}</span>
              )}
            </div>
            {downloaded.length > 0
              ? <div className="vp-model-list">{downloaded.map(renderRow)}</div>
              : <p className="vp-text">{tr("voicepage.models.noneDownloaded")}</p>}
          </section>
          <section className="vp-section" aria-labelledby="vp-models-available">
            <h3 className="vp-h3" id="vp-models-available">{tr("voicepage.models.available")}</h3>
            {available.length > 0
              ? <div className="vp-model-list">{available.map(renderRow)}</div>
              : <p className="vp-text">{tr("voicepage.models.noneAvailable")}</p>}
            {scope !== "all" && hidden > 0 && (
              <button type="button" className="vp-link vp-link--meta vp-model-more" onClick={() => setFilter("all")}>
                {tr("voicepage.models.showOthers", { count: hidden })}
              </button>
            )}
          </section>
          {loadError !== null && <p className="vp-meta">{tr("voicepage.models.sizesUnavailable")}</p>}
        </>
      )}
    </div>
  );
}
