// Settings → Voice → Listening → Models on this computer: every speech
// recognition model the server can run, the ones already downloaded first.
// A person picks by what matters to them — their language, accuracy, speed,
// size — and never needs to know an engine. Choosing one goes through the
// voice guide like every other choice; downloading and deleting call the
// server's model routes.

import { useEffect, useMemo, useRef, useState } from "react";
import {
  languageFit,
  voiceLine,
  type VoiceGuideDownload,
  type VoiceOffer,
} from "../src/browser.ts";
import { planVoice } from "./voiceGuideClient.ts";
import { takeOffer } from "./voiceGuideState.ts";
import { downloadProgress, formatSize, joinFacts, languageName, listNames, sentence } from "./voiceFacts.ts";
import { BackLink, ViewHeading } from "./voiceParts.tsx";
import { setVoicePrefs } from "./voice.tsx";
import type { VoiceViewProps } from "./VoiceLanding.tsx";
import { EmptyState, ErrorState } from "../../../apps/web/src/components/settings/parts.tsx";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import {
  Badge, Button, confirmAlert, DeleteIcon, GlobeIcon, Icon, IconButton, Progress, Select, StorageIcon,
  TextInput, VoiceModeIcon,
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

const fetchJson = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(path, init);
  const body = await response.json().catch(() => ({})) as T & { message?: string; error?: string };
  if (!response.ok) throw new Error(body.message ?? body.error ?? `HTTP ${response.status}`);
  return body;
};

/** A language's name as a word inside a sentence ("including ukrainian" in
 *  Ukrainian, "including Ukrainian" in English): the locale decides the case. */
function languageWord(code: string): string {
  try {
    return new Intl.DisplayNames([getLocale()], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

const localModelOf = (offer: VoiceOffer): string | undefined =>
  offer.apply.kind === "listen" ? offer.apply.localModel : undefined;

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

/** Whether a row is shown for the language filter and the typed words. */
export function rowMatches(row: ModelRow, filter: ModelLanguageFilter, mine: readonly string[], query: string, locale = "en"): boolean {
  const words = query.trim().toLocaleLowerCase();
  if (words) {
    const offer = row.offer;
    const text = [row.label, offer?.vendor, voiceLine(offer?.summary, locale)].filter(Boolean).join(" ").toLocaleLowerCase();
    if (!text.includes(words)) return false;
  }
  const offer = row.offer;
  if (!offer || filter === "all") return true;
  const wanted = filter === "mine" ? mine : [filter];
  return wanted.length === 0 || wanted.some((language) => languageFit(offer, language) > 0);
}

function Meter({ label, value }: { label: string; value: number }) {
  return (
    <div className="vp-meter" role="meter" aria-label={label} aria-valuemin={1} aria-valuemax={5} aria-valuenow={value}
      aria-valuetext={tr("voicepage.models.meterValue", { value, max: 5 })}>
      <span className="vp-meter-label" aria-hidden="true">{label}</span>
      <span className="vp-meter-bar" aria-hidden="true">
        {[1, 2, 3, 4, 5].map((step) => <span key={step} className="vp-meter-step" data-on={step <= value ? "" : undefined} />)}
      </span>
    </div>
  );
}

/** A 1–3 grade spread over the meter's five steps when a list has no finer mark. */
const fromGrade = (grade: number): number => grade === 3 ? 5 : grade === 2 ? 3 : 1;

function LanguagesFact({ offer, mine, id }: { offer: VoiceOffer; mine: readonly string[]; id: string }) {
  const [open, setOpen] = useState(false);
  // "*" is a broad multilingual model: no list to open.
  const broad = offer.languages.includes("*");
  const count = broad ? 1 : offer.languages.length;
  const label = broad ? tr("voicepage.models.anyLanguage")
    : count === 1
      ? sentence(tr("voicepage.models.onlyLanguage", { language: languageWord(offer.languages[0]!) }))
      : tr("voicepage.models.languages", { count });
  const names = useMemo(() => offer.languages.filter((language) => language !== "*").map(languageName)
    .sort((a, b) => a.localeCompare(b, getLocale())), [offer.languages]);
  const yours = mine.filter((language) => languageFit(offer, language) >= 2).map(languageWord);
  return (
    <>
      <li className="vp-model-fact">
        <Icon icon={GlobeIcon} size="sm" />
        {count > 1 ? (
          <button type="button" className="vp-model-langs" aria-expanded={open} aria-controls={id} onClick={() => setOpen((value) => !value)}>
            {label}
          </button>
        ) : <span>{label}</span>}
        {count > 1 && yours.length > 0 && <span className="vp-model-yours">{tr("voicepage.models.includes", { languages: listNames(yours) })}</span>}
      </li>
      {open && <li className="vp-model-langlist" id={id}>{names.join(", ")}</li>}
    </>
  );
}

export default function VoiceModels({ guide, needs, go, focus }: Pick<VoiceViewProps, "guide" | "needs" | "go" | "focus">) {
  const view = guide.view;
  const configurable = guide.configurable === true;
  const [models, setModels] = useState<ModelsResponse | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [filter, setFilter] = useState<ModelLanguageFilter>(needs.languages.length > 0 ? "mine" : "all");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<{ at: string; text: string } | null>(null);
  const [fresh, setFresh] = useState<string[]>([]);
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
  const languageOptions = useLanguageOptions(offers, needs.languages);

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
  const mine = needs.languages;
  const shown = rows.filter((row) => row.installed || row.download
    ? rowMatches(row, "all", mine, query, locale)
    : rowMatches(row, filter, mine, query, locale));
  const downloaded = shown.filter((row) => row.installed);
  const available = shown.filter((row) => !row.installed);
  const hidden = rows.filter((row) => !row.installed && !row.download && rowMatches(row, "all", mine, query, locale)).length - available.length;
  const best = rows.find((row) => row.offer && row.rank === 0)?.id;
  const usedBytes = rows.reduce((sum, row) => sum + (row.installed ? row.diskBytes ?? 0 : 0), 0);

  const tooBig = (offer: VoiceOffer | null): boolean =>
    !!offer?.needs.memoryMb && memoryMb !== undefined && offer.needs.memoryMb > memoryMb * 0.6;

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

  const use = (row: ModelRow) => act(row.id, async () => {
    if (!row.offer) return;
    const languages = mine.filter((language) => languageFit(row.offer!, language) > 0);
    const next = await takeOffer({ offer: row.offer, languages: languages.length ? languages : mine, mainLanguage: mine[0] });
    setVoicePrefs({ guideRevision: next.catalog.revision });
    guide.adopt(next);
    setFresh((list) => list.filter((id) => id !== row.id));
  });

  // Fetching a model never changes what listens now, unless nothing does: then
  // the first model a person fetches is also the one they use.
  const download = (row: ModelRow) => {
    if (!view?.selection.listenReady && row.offer) return use(row);
    return act(row.id, async () => {
      if (view?.environment.runtime !== "ready") await fetchJson("/api/dictation/runtime", { method: "POST" });
      await fetchJson(`/api/dictation/models/${encodeURIComponent(row.id)}/download`, { method: "POST" });
      guide.reload();
    });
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
    await fetchJson(`/api/dictation/models/${encodeURIComponent(row.id)}`, { method: "DELETE" });
    setFresh((list) => list.filter((id) => id !== row.id));
    guide.reload();
    loadModels();
  });

  const renderRow = (row: ModelRow) => {
    const offer = row.offer;
    const progress = row.download
      ? downloadProgress(runtimeDownload && runtimeDownload.state !== "failed" ? [runtimeDownload, row.download] : [row.download])
      : null;
    const failed = progress?.failed !== null && progress?.failed !== undefined;
    const downloading = !!progress && !failed;
    const scores = offer ? offer.scores ?? { accuracy: fromGrade(offer.quality), speed: fromGrade(offer.speed) } : null;
    const missing = offer ? mine.filter((language) => languageFit(offer, language) === 0) : [];
    const weak = offer ? mine.filter((language) => languageFit(offer, language) === 1) : [];
    const big = tooBig(offer);
    const summary = voiceLine(offer?.summary, locale);
    const size = row.installed ? row.diskBytes ?? row.totalBytes : row.totalBytes;
    const notes = [
      missing.length > 0 && tr("voicepage.models.notFor", { languages: listNames(missing.map(languageWord)) }),
      weak.length > 0 && tr("voicepage.models.weakFor", { languages: listNames(weak.map(languageWord)) }),
      big && tr("voicepage.models.tooBig"),
      !big && offer && !row.installed && offer.speed === 1 && tr("voicepage.models.slow"),
      !offer && tr("voicepage.models.noLonger"),
    ].filter((note): note is string => typeof note === "string");
    const nameId = `vp-model-${row.id}`;
    return (
      <div key={row.id} className="vp-model" data-model={row.id} {...(row.inUse ? { "data-in-use": "" } : {})}>
        <div className="vp-model-main">
          <div className="vp-model-head">
            <span className="vp-model-name" id={nameId}>{row.label}</span>
            {row.inUse && <Badge tone="accent">{tr("voicepage.models.inUse")}</Badge>}
            {!row.inUse && row.id === best && <Badge tone="success">{tr("voicepage.models.recommended")}</Badge>}
          </div>
          {summary && <p className="vp-model-summary">{summary}</p>}
          <ul className="vp-model-facts">
            {offer && <LanguagesFact offer={offer} mine={mine} id={`${nameId}-langs`} />}
            {offer?.live && <li className="vp-model-fact"><Icon icon={VoiceModeIcon} size="sm" /><span>{tr("voicepage.models.live")}</span></li>}
            {size > 0 && (
              <li className="vp-model-fact">
                <Icon icon={StorageIcon} size="sm" />
                <span>{row.installed ? tr("voicepage.models.onDisk", { size: formatSize(size) }) : formatSize(size)}</span>
              </li>
            )}
          </ul>
          {notes.map((note) => <span key={note} className="vp-model-note">{note}</span>)}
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
        {scores && (
          <div className="vp-model-meters">
            <Meter label={tr("voicepage.models.accuracy")} value={scores.accuracy} />
            <Meter label={tr("voicepage.models.speed")} value={scores.speed} />
          </div>
        )}
        <div className="vp-model-actions">
          {downloading ? (
            <Button variant="ghost" size="sm" busy={busy === row.id} aria-describedby={nameId} onClick={() => void remove(row, true)}>
              {tr("common.cancel")}
            </Button>
          ) : row.installed ? (
            <>
              {!row.inUse && offer && (
                <Button size="sm" busy={busy === row.id} aria-describedby={nameId} onClick={() => void use(row)}>{tr("voicepage.models.use")}</Button>
              )}
              {!row.inUse && (
                <IconButton icon={DeleteIcon} size="sm" label={tr("voicepage.models.deleteLabel", { name: row.label })}
                  disabled={busy === row.id} onClick={() => void remove(row, false)} />
              )}
            </>
          ) : offer && (
            <Button size="sm" variant={row.id === best ? "primary" : "quiet"} busy={busy === row.id} disabled={big || runtimeUnsupported}
              aria-describedby={nameId} onClick={() => void download(row)}>
              {failed ? tr("voicepage.progress.retry")
                : !view?.selection.listenReady ? tr("voicepage.models.downloadAndUse") : tr("voicepage.models.download")}
            </Button>
          )}
        </div>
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
          {runtimeUnsupported && <p className="vp-role-error" role="alert">{tr("voicepage.models.unsupported")}</p>}
          <div className="vp-model-tools">
            <TextInput type="search" className="vp-filter" value={query} placeholder={tr("voicepage.models.search")}
              aria-label={tr("voicepage.models.search")} onChange={(event) => setQuery(event.target.value)} />
            <Select value={filter} label={languageOptions.find((option) => option.value === filter)?.label ?? ""}
              ariaLabel={tr("voicepage.models.languageFilter")} align="end" options={languageOptions}
              onChange={(value) => setFilter(value)} />
          </div>
          <section className="vp-section" aria-labelledby="vp-models-downloaded">
            <div className="vp-model-group">
              <h3 className="vp-h3" id="vp-models-downloaded">{tr("voicepage.models.downloadedTitle")}</h3>
              {models && (
                <span className="vp-meta">{joinFacts([
                  usedBytes > 0 && tr("voicepage.models.used", { size: formatSize(usedBytes) }),
                  typeof models.freeBytes === "number" && tr("voicepage.models.free", { size: formatSize(models.freeBytes) }),
                ])}</span>
              )}
            </div>
            {downloaded.length > 0
              ? <div className="vp-roles">{downloaded.map(renderRow)}</div>
              : <p className="vp-text">{tr("voicepage.models.noneDownloaded")}</p>}
          </section>
          <section className="vp-section" aria-labelledby="vp-models-available">
            <h3 className="vp-h3" id="vp-models-available">{tr("voicepage.models.availableTitle")}</h3>
            {available.length > 0
              ? <div className="vp-roles">{available.map(renderRow)}</div>
              : <p className="vp-text">{tr("voicepage.models.noneAvailable")}</p>}
            {filter !== "all" && hidden > 0 && (
              <button type="button" className="vp-link vp-link--meta vp-model-more" onClick={() => setFilter("all")}>
                {tr("voicepage.models.showOthers", { count: hidden })}
              </button>
            )}
          </section>
          {loadError !== null && <p className="vp-meta">{tr("voicepage.models.sizesUnavailable")}</p>}
          <p className="vp-meta">{tr("voicepage.models.measured")}</p>
        </>
      )}
    </div>
  );
}

/** "Your languages", "All languages", then every language a model reads. */
function useLanguageOptions(offers: readonly VoiceOffer[], mine: readonly string[]): { value: string; label: string; detail?: string }[] {
  return useMemo(() => {
    const languages = new Set<string>();
    for (const offer of offers) {
      if (offer.role !== "listen" || !localModelOf(offer)) continue;
      for (const language of offer.languages) if (language !== "*") languages.add(language);
    }
    const named = [...languages].map((language) => ({ value: language, label: languageName(language) }))
      .sort((a, b) => a.label.localeCompare(b.label, getLocale()));
    return [
      ...(mine.length > 0 ? [{ value: "mine", label: tr("voicepage.models.mine"), detail: listNames(mine.map(languageName)) }] : []),
      { value: "all", label: tr("voicepage.models.allLanguages") },
      ...named,
    ];
  }, [offers, mine]);
}
