// The studio's Media view: the photo and video library, upload progress and
// the detail sheet of one file. Pure presentation over the studio state; the
// calls (upload, remove, analyse, soundtrack) come in as props so the studio
// keeps one error banner and one refresh path.
import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import type { WebPackageHost } from "@polyth/web-sdk";
import { mediaAssetPaths, studioPaths, type MediaAnalysis, type MediaAsset, type StudioScene, type StudioState } from "../src/index.ts";
import type { StudioClient, StudioScope } from "./client.ts";
import { CloseGlyph, SparkGlyph, UploadGlyph, AlertGlyph } from "./glyphs.tsx";
import { MediaLibraryGlyph, PhotoGlyph, TrashGlyph, VideoGlyph } from "./MediaGlyphs.tsx";
import { fill } from "./strings.ts";
import { type MediaStrings } from "./mediaStrings.ts";
import { formatBytes, MEDIA_ACCEPT, type Rejected, type UploadItem } from "./mediaUploads.ts";
import { clockTime, scenesUsing } from "./studioModel.ts";

export interface MediaViewActions {
  add(files: File[]): void;
  cancel(key: string): void;
  retry(key: string): void;
  dismissRejected(key: string): void;
  /** Re-run the analysis (optionally with speech transcription). */
  analyze(asset: MediaAsset, transcribe: boolean): Promise<void>;
  remove(asset: MediaAsset): Promise<void>;
  soundtrack(asset: MediaAsset): Promise<void>;
  ask(asset: MediaAsset): void;
  openScene(scene: StudioScene): void;
}

interface Props {
  host: WebPackageHost;
  m: MediaStrings;
  state: StudioState;
  scope: StudioScope;
  client: StudioClient;
  scenes: readonly StudioScene[];
  items: readonly UploadItem[];
  rejected: readonly Rejected[];
  mediaUrl(path: string, version?: string | number): string;
  actions: MediaViewActions;
}

const thumbPath = (state: StudioState, asset: MediaAsset) => mediaAssetPaths(studioPaths(state.id).dir, asset.id).thumb;

export function mediaDuration(asset: Pick<MediaAsset, "durationSec">): string {
  return asset.durationSec !== undefined ? clockTime(asset.durationSec) : "";
}

export function MediaView({ host, m, state, scope, client, scenes, items, rejected, mediaUrl, actions }: Props) {
  const { Button } = host.ui.components;
  const input = useRef<HTMLInputElement>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const library = state.media ?? [];
  const opened = openId ? library.find((asset) => asset.id === openId) : undefined;
  useEffect(() => { if (openId && !opened) setOpenId(null); }, [openId, opened]);

  const pick = (
    <input ref={input} hidden multiple type="file" accept={MEDIA_ACCEPT} data-testid="media-input"
      onChange={(event) => { actions.add([...(event.target.files ?? [])]); event.target.value = ""; }} />
  );
  const addButton = (primary: boolean) => (
    <Button variant={primary ? "primary" : "quiet"} size={primary ? "md" : "sm"} iconStart={UploadGlyph} onClick={() => input.current?.click()}>
      {primary ? m.mediaAdd : m.mediaAddMore}
    </Button>
  );

  const notices = (
    <>
      {rejected.length > 0 && (
        <ul className="cs-media-notices" role="alert">
          {rejected.map((item) => (
            <li key={item.key}>
              <AlertGlyph className="cs-inline-glyph" />
              <span dir="auto">{fill(rejectText(m, item.reason), { name: item.name })}</span>
              <button type="button" className="cs-media-x" aria-label={m.uploadDismiss} onClick={() => actions.dismissRejected(item.key)}><CloseGlyph /></button>
            </li>
          ))}
        </ul>
      )}
      {items.length > 0 && (
        <ul className="cs-uploads" aria-label={m.uploading}>
          {items.map((item) => <UploadRow key={item.key} m={m} item={item} actions={actions} />)}
        </ul>
      )}
    </>
  );

  if (library.length === 0 && items.length === 0) {
    return (
      <div className="cs-view cs-media">
        <DropZone onFiles={actions.add}>
          <div className="cs-drop cs-media-empty">
            <span className="cs-drop-art" aria-hidden="true"><MediaLibraryGlyph /></span>
            <strong>{m.mediaEmptyTitle}</strong>
            <p>{m.mediaEmptyBody}</p>
            {addButton(true)}
            <small className="cs-hint">{m.mediaDropHint}</small>
          </div>
        </DropZone>
        {notices}
        {pick}
      </div>
    );
  }

  return (
    <div className="cs-view cs-media">
      <div className="cs-media-head">
        <h3 className="cs-label">{m.mediaTitle} <span className="cs-count-quiet">{fill(m.mediaCount, { count: library.length })}</span></h3>
        {addButton(false)}
      </div>
      {notices}
      <DropZone onFiles={actions.add} compact>
        <ul className="cs-media-grid" aria-label={m.mediaGridLabel}>
          {library.map((asset) => (
            <MediaCard key={asset.id} m={m} asset={asset} used={scenesUsing(state, asset.id).length} thumb={mediaUrl(thumbPath(state, asset), asset.analyzedAt ?? asset.addedAt)}
              onOpen={() => setOpenId(asset.id)} onRetry={() => void actions.analyze(asset, false).catch(() => undefined)} />
          ))}
        </ul>
      </DropZone>
      {pick}
      {opened && (
        <MediaSheet host={host} m={m} state={state} scope={scope} client={client} asset={opened} scenes={scenes} mediaUrl={mediaUrl}
          actions={actions} onClose={() => setOpenId(null)} />
      )}
    </div>
  );
}

const rejectText = (m: MediaStrings, reason: Rejected["reason"]) =>
  reason === "heic" ? m.rejectHeic : reason === "too-large" ? m.rejectTooLarge : reason === "limit" ? m.rejectLimit : m.rejectUnsupported;

/** A region that takes dropped files; the drag-over state is its own so the
 * studio-wide drop (in StudioView) stays a plain forwarder. */
function DropZone({ onFiles, compact, children }: { onFiles(files: File[]): void; compact?: boolean; children: ReactNode }) {
  const [over, setOver] = useState(false);
  const drop = (event: DragEvent) => { event.preventDefault(); event.stopPropagation(); setOver(false); onFiles([...event.dataTransfer.files]); };
  return (
    <div className="cs-dropzone" data-over={over || undefined} data-compact={compact || undefined}
      onDragOver={(event) => { if (event.dataTransfer?.types?.includes("Files")) { event.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)} onDrop={drop}>
      {children}
    </div>
  );
}

function UploadRow({ m, item, actions }: { m: MediaStrings; item: UploadItem; actions: MediaViewActions }) {
  const percent = item.size > 0 ? Math.min(100, Math.round((item.loaded / item.size) * 100)) : 0;
  const Glyph = item.kind === "video" ? VideoGlyph : PhotoGlyph;
  const failed = item.phase === "failed";
  return (
    <li className="cs-upload" data-phase={item.phase}>
      <span className="cs-upload-glyph" aria-hidden="true"><Glyph /></span>
      <span className="cs-upload-text">
        <strong dir="auto">{item.name}</strong>
        <span className={failed ? "cs-upload-error" : undefined}>
          {failed ? item.error : item.phase === "queued" ? m.uploadQueued : `${percent}% · ${fill(m.uploadProgress, { loaded: formatBytes(item.loaded), total: formatBytes(item.size) })}`}
        </span>
        {!failed && <span className="cs-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={item.name}><span style={{ inlineSize: `${percent}%` }} /></span>}
      </span>
      {failed && <button type="button" className="cs-media-link" onClick={() => actions.retry(item.key)}>{m.uploadRetry}</button>}
      <button type="button" className="cs-media-x" aria-label={failed ? m.uploadDismiss : m.uploadCancel} onClick={() => actions.cancel(item.key)}><CloseGlyph /></button>
    </li>
  );
}

function MediaCard({ m, asset, used, thumb, onOpen, onRetry }: { m: MediaStrings; asset: MediaAsset; used: number; thumb: string; onOpen(): void; onRetry(): void }) {
  const busy = asset.status === "uploaded" || asset.status === "analyzing";
  const failed = asset.status === "failed";
  const Glyph = asset.kind === "video" ? VideoGlyph : PhotoGlyph;
  const duration = mediaDuration(asset);
  return (
    <li className="cs-mcard" data-status={asset.status} data-kind={asset.kind}>
      <button type="button" className="cs-mcard-main" aria-label={fill(m.mediaOpen, { name: asset.name })} onClick={onOpen}>
        <span className="cs-mcard-thumb">
          {!failed && <img src={thumb} alt="" loading="lazy" decoding="async" draggable={false} />}
          <span className="cs-mcard-kind"><Glyph className="cs-inline-glyph" />{duration || (asset.kind === "video" ? m.mediaVideo : m.mediaPhoto)}</span>
          {busy && <span className="cs-mcard-busy"><span className="cs-mcard-bar" aria-hidden="true" /><span>{asset.status === "uploaded" ? m.mediaWaiting : m.mediaAnalyzing}</span></span>}
          {failed && <span className="cs-mcard-fail"><AlertGlyph className="cs-inline-glyph" />{m.mediaFailed}</span>}
        </span>
        <span className="cs-mcard-body">
          <strong dir="auto">{asset.name}</strong>
          <span className="cs-mcard-facts">{[asset.kind === "video" ? m.mediaVideo : m.mediaPhoto, asset.width ? `${asset.width}×${asset.height}` : null, formatBytes(asset.bytes)].filter(Boolean).join(" · ")}</span>
          {failed ? <span className="cs-upload-error" dir="auto">{asset.error}</span> : asset.summary ? <span className="cs-mcard-summary" dir="auto">{asset.summary}</span> : null}
          {asset.description && <span className="cs-mcard-desc" dir="auto">{asset.description}</span>}
          {asset.tags?.length ? <span className="cs-mcard-tags">{asset.tags.slice(0, 4).map((tag) => <span key={tag} dir="auto">{tag}</span>)}</span> : null}
          <span className="cs-mcard-used" data-used={used > 0 || undefined}>{used === 0 ? m.mediaUnused : used === 1 ? m.mediaUsed1 : fill(m.mediaUsed, { count: used })}</span>
        </span>
      </button>
      {failed && <button type="button" className="cs-media-link cs-mcard-retry" onClick={onRetry}>{m.mediaAnalyzeAgain}</button>}
    </li>
  );
}

// ------------------------------------------------------------ detail sheet

type Pending = null | "soundtrack" | "transcribe" | "remove";

function MediaSheet({ host, m, state, scope, client, asset, scenes, mediaUrl, actions, onClose }: {
  host: WebPackageHost; m: MediaStrings; state: StudioState; scope: StudioScope; client: StudioClient; asset: MediaAsset;
  scenes: readonly StudioScene[]; mediaUrl(path: string, version?: string | number): string; actions: MediaViewActions; onClose(): void;
}) {
  const Dialog = host.ui.Dialog;
  const { Button } = host.ui.components;
  const paths = mediaAssetPaths(studioPaths(state.id).dir, asset.id);
  const version = asset.analyzedAt ?? asset.addedAt;
  const video = useRef<HTMLVideoElement>(null);
  const [analysis, setAnalysis] = useState<MediaAnalysis | null | "failed" | undefined>(undefined);
  const [pending, setPending] = useState<Pending>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const ready = asset.status === "ready";

  useEffect(() => {
    if (!ready) { setAnalysis(undefined); return; }
    let live = true;
    setAnalysis(undefined);
    client.mediaAnalysis(scope, asset.id).then((response) => { if (live) setAnalysis(response.analysis); }, () => { if (live) setAnalysis("failed"); });
    return () => { live = false; };
  }, [client, scope, asset.id, asset.analyzedAt, ready]);

  const guard = useCallback(async (name: Pending, work: () => Promise<void>, done?: string) => {
    setPending(name);
    setMessage(null);
    try { await work(); if (done) setMessage({ tone: "ok", text: done }); } catch (cause) { setMessage({ tone: "error", text: host.errors.friendly(m.actionFailed, cause) }); } finally { setPending(null); }
  }, [host.errors, m.actionFailed]);

  const confirm = (text: string, options: { confirmLabel: string; destructive?: boolean }) =>
    host.ui.confirm ? host.ui.confirm(text, options) : Promise.resolve(typeof window.confirm === "function" ? window.confirm(text) : true);

  const usedBy = scenesUsing(state, asset.id);
  const loaded = analysis && analysis !== "failed" ? analysis : null;
  const seekTo = (time: number) => { const element = video.current; if (element) { element.currentTime = time; void element.play?.().catch?.(() => undefined); } };
  const canSoundtrack = asset.kind === "video" && asset.hasAudio === true && ready;

  return (
    <Dialog title={asset.name} onClose={onClose} size="lg">
      <div className="creative-studio cs-sheetwrap"><div className="cs-sheet-body" data-kind={asset.kind}>
        <div className="cs-sheet-media">
          {asset.kind === "video"
            ? <video ref={video} controls playsInline preload="metadata" poster={mediaUrl(paths.thumb, version)} src={ready ? mediaUrl(paths.proxy, version) : undefined} aria-label={asset.name} />
            : <img src={mediaUrl(ready ? paths.image : paths.thumb, version)} alt={asset.description ?? asset.name} />}
        </div>
        <div className="cs-sheet-info">
          <p className="cs-sheet-facts">
            {[asset.kind === "video" ? m.mediaVideo : m.mediaPhoto, mediaDuration(asset) || null, asset.width ? `${asset.width}×${asset.height}` : null, asset.fps ? `${Math.round(asset.fps)} fps` : null, formatBytes(asset.bytes), asset.kind === "video" && asset.hasAudio !== undefined ? (asset.hasAudio ? m.detailSound : m.detailSilent) : null].filter(Boolean).join(" · ")}
          </p>
          {asset.status === "failed" && <p className="cs-error" role="alert" dir="auto">{asset.error ?? m.mediaFailed}</p>}
          {asset.summary && <p className="cs-sheet-summary" dir="auto">{asset.summary}</p>}
          <Section title={m.detailDescription}>
            {asset.description ? <p dir="auto">{asset.description}</p> : <p className="cs-hint">{m.mediaNoDescription}</p>}
            {asset.tags?.length ? <p className="cs-mcard-tags">{asset.tags.map((tag) => <span key={tag} dir="auto">{tag}</span>)}</p> : null}
          </Section>

          {ready && analysis === undefined && <p className="cs-hint">{m.detailAnalysisLoading}</p>}
          {analysis === "failed" && <p className="cs-hint">{m.detailAnalysisFailed}</p>}

          {loaded && loaded.kind === "video" && loaded.shots.length > 0 && (
            <Section title={`${m.detailShots} · ${loaded.shots.length}`}>
              <ol className="cs-shots">
                {loaded.shots.map((shot) => (
                  <li key={shot.index}>
                    <button type="button" aria-label={fill(m.detailShotAt, { n: shot.index + 1, time: clockTime(shot.start) })} onClick={() => seekTo(shot.start)}>
                      <img src={mediaUrl(shot.keyframe, version)} alt="" loading="lazy" decoding="async" draggable={false} />
                      <span className="cs-shot-time">{clockTime(shot.start)}</span>
                      <span className="cs-shot-hints" aria-hidden="true">
                        <i style={{ inlineSize: `${Math.round(shot.motion * 100)}%` }} title={m.detailMotion} />
                      </span>
                    </button>
                  </li>
                ))}
              </ol>
            </Section>
          )}

          {loaded && loaded.colors.length > 0 && (
            <Section title={m.detailColors}>
              <ul className="cs-palette" aria-label={m.detailColors}>{loaded.colors.map((color) => <li key={color} style={{ background: color }} title={color} />)}</ul>
            </Section>
          )}

          {asset.kind === "video" && ready && (
            <Section title={m.detailTranscript}>
              {loaded?.audio?.transcript?.lines.length ? (
                <>
                  <p className="cs-hint">{m.detailTranscriptMachine}</p>
                  <ol className="cs-lyrics">
                    {loaded.audio.transcript.lines.slice(0, 200).map((line, index) => (
                      <li key={index}><button type="button" onClick={() => seekTo(line.start)}><span className="cs-time">{clockTime(line.start)}</span><span dir="auto">{line.text}</span></button></li>
                    ))}
                  </ol>
                </>
              ) : <p className="cs-hint">{m.detailTranscriptNone}</p>}
            </Section>
          )}

          <Section title={m.detailScenes}>
            {usedBy.length === 0 ? <p className="cs-hint">{m.detailScenesNone}</p> : (
              <ul className="cs-sheet-scenes">
                {usedBy.map((scene) => (
                  <li key={scene.id}><button type="button" onClick={() => { onClose(); actions.openScene(scene); }}>{fill(m.detailScene, { n: scenes.findIndex((item) => item.id === scene.id) + 1, title: scene.title })}</button></li>
                ))}
              </ul>
            )}
          </Section>

          {message && <p className={message.tone === "error" ? "cs-error" : "cs-hint cs-ok"} role={message.tone === "error" ? "alert" : "status"} dir="auto">{message.text}</p>}

          <div className="cs-sheet-actions">
            <Button variant="primary" iconStart={SparkGlyph} onClick={() => { onClose(); actions.ask(asset); }}>{m.actionAsk}</Button>
            {canSoundtrack && (
              <Button variant="quiet" busy={pending === "soundtrack"} onClick={() => void guard("soundtrack", async () => {
                if (state.audio && !(await confirm(m.actionSoundtrackConfirm, { confirmLabel: m.actionConfirm }))) return;
                await actions.soundtrack(asset);
              }, m.actionSoundtrackDone)}>{m.actionSoundtrack}</Button>
            )}
            {asset.kind === "video" && asset.hasAudio === true && ready && (
              <Button variant="quiet" busy={pending === "transcribe"} onClick={() => void guard("transcribe", async () => {
                if (!(await confirm(m.actionTranscribeWarn, { confirmLabel: m.actionConfirm }))) return;
                await actions.analyze(asset, true);
              })}>{m.actionTranscribe}</Button>
            )}
            {asset.status === "failed" && <Button variant="quiet" onClick={() => void guard(null, () => actions.analyze(asset, false))}>{m.mediaAnalyzeAgain}</Button>}
            <Button variant="ghost" iconStart={TrashGlyph} busy={pending === "remove"} onClick={() => void guard("remove", async () => {
              if (!(await confirm(fill(m.actionRemoveConfirm, { name: asset.name }), { confirmLabel: m.actionRemoveYes, destructive: true }))) return;
              await actions.remove(asset);
              onClose();
            })}>{m.actionRemove}</Button>
          </div>
        </div>
      </div></div>
    </Dialog>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="cs-block"><h3 className="cs-label">{title}</h3>{children}</section>;
}

