// A letter or an invitation the agent wants to send, as one message of the
// conversation: whom, about what, every word of it. It is let out, rewritten,
// changed by hand and taken back where it stands, and exactly the words on the
// screen go. What it says lives in the server's memory and here, never in the
// journal: after a reload only whom, about what and when are left.
import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode, type RefObject } from "react";
import type { JsonObject, PermissionInputDto } from "@polyth/contracts";
import { api, errorCodeOf, type AgentRunLetterDto } from "@polyth/session/web-api";
import { dayOf, leavingOf, outgoingContent, secondsLeft, type Leaving, type OutgoingContent, type OutgoingFact } from "@polyth/standing-chat";
import {
  factWords, leavingWords, StandingAct, StandingIcon, StandingLong, StandingMishap, StandingReplies, StandingUnder, StandingWait, StandingWhole, useChatLog,
  useEntryPress, useLeft, useStanding, type StandingEntryProps,
} from "@polyth/standing-chat/widgets";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { refreshBackgroundSession } from "../../../apps/web/src/init.ts";
import { guardedMayAllow, useGuardrails } from "../../../apps/web/src/guardrails.ts";
import { useShellMode } from "../../../apps/web/src/responsiveShell.ts";
import Sheet from "../../../apps/web/src/components/mobile/Sheet.tsx";
import {
  CalendarIcon, ChatIcon, CheckIcon, CloseIcon, EditIcon, FileIcon, Icon, MailIcon, MoreIcon, Popover, StopTaskIcon, UndoIcon,
} from "../../../apps/web/src/components/ui/index.ts";
import { stopAgent } from "./agentActions.ts";
import { unansweredWords } from "./AgentRequests.tsx";
import { useAgentPage } from "./agentPage.tsx";
import { LetterEditor, letterDrafts } from "./AgentLetterEdit.tsx";
import { freshWords, isInvite, latestRequest, letterState, letterVersions, versionBefore, type LetterState, type LetterVersion } from "./letterModel.ts";

export interface LetterData { runId: string; letter: AgentRunLetterDto }
export const letterEntryId = (runId: string, letter: Pick<AgentRunLetterDto, "id">): string => `${runId}:letter:${letter.id}`;

/** Longer than the server itself asks for the names. */
const READ_MS = 8_000;
/** What was read stays while this page is open, for the letters looked at last. */
const KEPT = 40;
const kept = new Map<string, PermissionInputDto>();
const keepRead = (id: string, dto: PermissionInputDto): void => {
  kept.delete(id);
  kept.set(id, dto);
  for (const old of kept.keys()) { if (kept.size <= KEPT) break; kept.delete(old); }
};
/** For tests only. */
export const forgetLetters = (): void => { kept.clear(); letterDrafts.clear(); };

interface Look {
  dto: PermissionInputDto | null;
  /** What is shown is not known to be what would go: it is being read. */
  old: boolean;
  failed: boolean;
  again(): void;
  put(dto: PermissionInputDto): void;
}

/** The whole of what waits to go, read anew whenever it has changed. */
function useLetterRead(id: string, sessionId: string | null, request: { requestId: string; edits?: number; back?: string } | undefined, open: boolean): Look {
  const requestId = request?.requestId;
  const [, draw] = useReducer((count: number) => count + 1, 0);
  const [times, ask] = useReducer((count: number) => count + 1, 0);
  const [failed, setFailed] = useState(false);
  const turn = `${requestId ?? ""}:${request?.edits ?? 0}:${request?.back ?? ""}:${times}`;
  const read = useRef("");
  useEffect(() => {
    if (!sessionId || !requestId || !open || read.current === turn) return;
    let here = true;
    const over = (ok: boolean): void => { if (!here) return; here = false; clearTimeout(timer); read.current = ok ? turn : ""; setFailed(!ok); draw(); };
    const timer = setTimeout(() => over(false), READ_MS);
    api.permissionInput(sessionId, requestId, times > 0).then((dto) => {
      if (!here) return;
      keepRead(id, dto);
      over(!!dto.input && !(dto.about && "failed" in dto.about));
    }, () => over(false));
    return () => { here = false; clearTimeout(timer); };
  }, [id, sessionId, requestId, turn, open, times]);
  const dto = kept.get(id) ?? null;
  return {
    dto, failed: failed && open,
    // An edit of this very request may be read late: the server lets nothing go but what was shown.
    old: open && !failed && (dto?.requestId !== requestId || (request?.back === "changed" && read.current !== turn)),
    again: () => { setFailed(false); ask(); },
    put: (next) => { keepRead(id, next); draw(); },
  };
}

/** Told once in the head of the bubble, or never. */
const NOT_SAID = new Set<OutgoingFact["key"]>(["way", "subject", "what", "files"]);
const FIRST = new Set<OutgoingFact["key"]>(["to", "cc", "bcc"]);
const baseName = (path: string): string => path.split("/").at(-1) || path;

const Said = ({ fact }: { fact: OutgoingFact }): ReactNode => (
  <p className="agent-letter-fact" dir="auto">
    <span>{`${fact.key ? tr(`standing.hold.fact.${fact.key}`) : fact.name}: `}</span>
    {fact.wait && !fact.value ? "…" : factWords(fact).replaceAll("\n", ", ")}
    {fact.was !== undefined && fact.was !== fact.value && <span>{` (${tr("standing.hold.was", { value: fact.was || tr("standing.hold.empty") })})`}</span>}
  </p>
);

/** Words with those that are new marked. */
function Marked({ text, before }: { text: string; before: string | null }) {
  const parts = useMemo(() => (before === null ? null : freshWords(before, text)), [before, text]);
  if (!parts) return text;
  return parts.map((part, index) => (part.fresh ? <mark key={index}>{part.text}</mark> : part.text));
}

const nameOf = (content: OutgoingContent): string => content.facts.find(({ key }) => key === "subject" || key === "what")?.value ?? "";

function LetterText({ content, before, files, corner, onFile }: {
  content: OutgoingContent;
  /** What it said before the agent wrote it anew. */
  before: OutgoingContent | null;
  files: readonly { name: string; path?: string }[];
  corner?: ReactNode;
  onFile?(path: string, from: HTMLElement): void;
}) {
  // Whoever is invited is written to: only silence has to be told, and that is among the missing.
  const facts = [...content.facts, ...content.after].filter(({ key }) => !NOT_SAID.has(key) && !(key === "told" && content.act === "invite"));
  const name = nameOf(content);
  return (
    <>
      {corner}
      {facts.filter(({ key }) => FIRST.has(key)).map((fact) => <Said key={fact.key} fact={fact} />)}
      {name && <p className="agent-letter-name" dir="auto"><Marked text={name} before={before && nameOf(before)} /></p>}
      {facts.filter(({ key }) => !FIRST.has(key)).map((fact, index) => <Said key={`${fact.key ?? fact.name}:${index}`} fact={fact} />)}
      {content.text && <div className="agent-letter-text" dir="auto"><Marked text={content.text} before={before && (before.text ?? "")} /></div>}
      {content.original && (
        <blockquote className="agent-letter-original">
          <p className="agent-letter-fact">{tr("standing.hold.original")}</p>
          <StandingLong long={content.original.length > 900}><div className="agent-letter-text" dir="auto">{content.original}</div></StandingLong>
        </blockquote>
      )}
      {files.length > 0 && (
        <ul className="agent-letter-files" aria-label={tr("standing.hold.fact.files")}>
          {files.map(({ name: file, path }, index) => (
            <li key={`${path ?? file}:${index}`}>
              {path && onFile
                ? <button type="button" title={path} onClick={(event) => onFile(path, event.currentTarget)}><Icon icon={FileIcon} size="sm" /><span>{file}</span></button>
                : <span><Icon icon={FileIcon} size="sm" /><span>{file}</span></span>}
            </li>
          ))}
        </ul>
      )}
      {content.missing.map((one) => <p key={one} className="agent-letter-fact">{tr(`standing.hold.missing.${one}`)}</p>)}
      {content.more && <p className="agent-letter-fact">{tr("standing.hold.more")}</p>}
    </>
  );
}

const HOLD_MS = 10_000;

/** The ten seconds: a ring that runs out, and the number for the eye. */
function Countdown({ until }: { until: number }) {
  const { stream } = useStanding();
  const left = useLeft(until) ?? 0;
  const [delay] = useState(() => Math.min(0, until - stream.now() - HOLD_MS));
  return (
    <span aria-hidden="true">
      <svg className="agent-letter-ring" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.5" /><circle cx="8" cy="8" r="6.5" pathLength="1" style={{ animationDelay: `${delay}ms` }} /></svg>
      {left ? tr("standing.hold.send.in", { seconds: secondsLeft(until, stream.now()) }) : tr("standing.hold.send.going")}
    </span>
  );
}

const versionIcon = (sort: LetterVersion["sort"], invite: boolean) => (sort === "person" ? EditIcon : sort === "words" ? ChatIcon : invite ? CalendarIcon : MailIcon);
const versionName = ({ sort, words }: LetterVersion): string => (sort === "words" ? words! : tr(sort === "person" ? "agents.letter.versionYours" : sort === "first" ? "agents.letter.versionFirst" : "agents.letter.versionAgent"));

function Versions({ dto, invite, anchor, onPick, onClose }: { dto: PermissionInputDto; invite: boolean; anchor: RefObject<HTMLElement | null>; onPick(index: number): void; onClose(): void }) {
  const phone = useShellMode() !== "wide";
  const title = tr(invite ? "agents.letter.versionsInvite" : "agents.letter.versions");
  const rows = (
    <ul className="standing-sheet-rows">
      {letterVersions(dto).map((version) => (
        <li key={version.index}>
          <button type="button" className="standing-sheet-row" aria-current={version.current || undefined} onClick={() => { if (version.current) onClose(); else onPick(version.index); }}>
            <Icon icon={versionIcon(version.sort, invite)} size="lg" /><span dir="auto">{versionName(version)}</span>{version.current && <Icon icon={CheckIcon} size="lg" />}
          </button>
        </li>
      ))}
    </ul>
  );
  if (phone) return <Sheet title={title} className="agent-letter-versions" onClose={onClose}>{rows}</Sheet>;
  return <Popover open onClose={onClose} anchorRef={anchor} align="end" className="standing-about-pop agent-letter-versions" ariaLabel={title} initialFocus=".standing-sheet-row">{rows}</Popover>;
}

export function LetterView({ entry }: StandingEntryProps) {
  const { runId, letter } = entry.data as unknown as LetterData;
  const page = useAgentPage();
  const { agent, live, host, main, aim, setAim, openSession } = page;
  const { stream, labels, compose, hold } = useStanding();
  const { timeZone, today } = stream.getState();
  const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const run = live.running?.runId === runId ? live.running : null;
  const told = run ?? (agent.history ?? []).find((one) => one.runId === runId);
  const sessionId = run?.sessionId ?? null;
  const { feed, model } = useChatLog(sessionId);
  const guardrails = useGuardrails();
  const phone = useShellMode() !== "wide";
  const asked = sessionId ? latestRequest(model.permissions, letter) : undefined;
  const calls = model.messages.flatMap((message) => (message.kind === "tool" && !message.undone ? [message] : []));
  const leaving: Leaving | null = asked ? leavingOf([asked], calls, !!run) : null;
  const known = letterState(letter, asked, leaving, !!run);
  const requestId = asked?.requestId;
  // Pressed here and not in the log yet: the letter answers at once.
  const aimed = aim?.letter === letter.id && aim.requestId === requestId ? aim : null;
  const state: LetterState = known === "open" && aimed?.asked === requestId ? "rewriting" : known;
  // Answered from another device or stopped: words for it have nowhere to go.
  const lost = aim?.letter === letter.id && !aim.asked && (known !== "open" || aim.requestId !== requestId);
  useEffect(() => { if (lost) setAim(null); }, [lost, setAim]);
  const open = state === "open" || state === "held" || state === "stopped";
  const { dto, old, failed, again, put } = useLetterRead(letter.id, sessionId, asked, open);
  const invite = isInvite(letter.tool);

  const [busy, setBusy] = useState<"send" | "cancel" | "drop" | "version" | null>(null);
  const [mishap, setMishap] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [listed, setListed] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const versionRef = useRef<HTMLButtonElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  // A word about a press goes with the state it was about.
  useEffect(() => { setMishap(null); }, [requestId, state]);

  const say = ({ date, at }: { date?: string; at?: number }): string => (date ? labels.date(date) : `${labels.date(dayOf(at!, zone))}, ${labels.time(at!)}`);
  const contentOf = (input: JsonObject): OutgoingContent => outgoingContent(letter.tool, input, say, dto!.about && "failed" in dto!.about ? "failed" : dto!.about);
  const content = dto ? contentOf(dto.input) : null;
  const previous = dto ? versionBefore(dto) : null;
  const own = dto?.input.attachments;
  const attached = [...(Array.isArray(own) ? own : own ? [own] : []).map(String).map((path) => ({ name: baseName(path), path })),
    ...(dto?.about && !("failed" in dto.about) ? dto.about.files ?? [] : []).map((name) => ({ name }))];
  const text = content
    ? [...content.facts.filter(({ key }) => key && FIRST.has(key)).map((fact) => `${tr(`standing.hold.fact.${fact.key!}`)}: ${factWords(fact).replaceAll("\n", ", ")}`), nameOf(content), content.text].filter(Boolean).join("\n")
    : [letter.to.join(", "), letter.subject].filter(Boolean).join("\n");
  const about = useMemo(() => ({ ...entry, text }), [entry, text]);
  const { told: tapped, picked, on, open: openAbout } = useEntryPress(about);

  const act = (what: NonNullable<typeof busy>, work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(what);
    setMishap(null);
    return work().then(() => true, (error: unknown) => {
      const code = errorCodeOf(error);
      setMishap(code === "changed" ? tr(invite ? "standing.hold.back.changed.event" : "standing.hold.back.changed.letter")
        : code === "already-released" ? tr("agents.letter.tooLate") : tr("standing.notSent"));
      if (code === "changed") again();
      return false;
    }).finally(async () => {
      // What is shown next is what the log says, not what was hoped.
      if (sessionId) await refreshBackgroundSession(sessionId).catch(() => undefined);
      setBusy(null);
    });
  };

  // Somebody else's, handed on, or not this person's to allow: the product's whole card says why.
  if (open && asked && (asked.sourceSessionId || asked.delegated || !guardedMayAllow(guardrails))) {
    return host && sessionId ? <div className="standing-card"><host.ui.Slot slot="session.permission.requests" context={{ sessionId, requestIds: [asked.requestId] }} /></div> : null;
  }

  const name = (content && nameOf(content)) || letter.subject || tr(invite ? "agents.letter.nameInvite" : "agents.letter.name");
  const toLine = [...letter.to, ...(letter.others ? [tr("agents.letter.othersValue", { count: letter.others })] : [])].join(", ");
  const over = state === "sent" || state === "failed" || state === "dropped" || state === "unknown" || (state === "going" && !content);
  const small = over && !unfolded;
  const ready = open && !!content && !old && !failed && !dto?.truncated;
  const edit = (): void => {
    if (state !== "held") { setAim(null); setEditing(true); return; }
    // It must not leave under the hand that changes it.
    void act("cancel", () => api.holdPermission(sessionId!, requestId!, "cancel")).then((done) => { if (done) setEditing(true); });
  };
  const pick = (index: number): void => {
    setListed(false);
    void act("version", async () => put(await api.editPermissionInput(sessionId!, requestId!, { version: index })));
  };
  const rewrite = (): void => {
    setAim({ letter: letter.id, sessionId: sessionId!, requestId: requestId!, invite });
    compose({ hint: tr("agents.letter.aimHint") });
  };

  const versions = dto?.versions?.length ?? 0;
  const at = dto?.current ?? versions - 1;
  const time = <time dateTime={new Date(entry.at).toISOString()}>{labels.time(entry.at)}</time>;
  const more = (
    <>
      <StandingWhole entry={entry} />
      <StandingIcon icon={MoreIcon} label={tr("standing.aboutMessage")} aria-haspopup="dialog" aria-expanded={!!picked} onClick={(event) => openAbout(event.currentTarget)} />
    </>
  );
  const matterTime = { labels, timeZone: zone, today };
  const words = state === "sent" ? leavingWords({ requestId: letter.request, tool: letter.tool, undo: "none", state: "gone", at: leaving?.at ?? letter.done ?? entry.at }, matterTime, false)
    : state === "failed" ? tr("standing.hold.send.failed")
      : state === "dropped" ? tr("agents.letter.dropped")
        : state === "unknown" ? tr("agents.letter.unknown")
          : state === "going" ? tr("standing.hold.send.going")
            : state === "stopped" ? tr("standing.hold.stopped")
              : state !== "open" || aimed ? null
                : leaving?.back ? leavingWords(leaving, matterTime, false)
                  : unansweredWords(agent, live.waiting.find(({ request }) => request.requestId === requestId)?.request.since ?? entry.at) || null;
  const editable = ready && !!dto?.editable?.length;
  const taking = busy !== null || state === "rewriting";

  const listing = state === "open" && versions > 1 && !aimed;
  let line: ReactNode = null;
  if (state === "held") {
    line = (
      <StandingUnder>
        <Countdown key={asked!.held!.until} until={asked!.held!.until!} />
        {editable && <StandingIcon icon={EditIcon} label={tr("agents.letter.edit")} disabled={taking} onClick={edit} />}
        <StandingIcon icon={CloseIcon} label={tr("agents.letter.hold")} disabled={taking} onClick={() => void act("cancel", () => api.holdPermission(sessionId!, requestId!, "cancel"))} />
      </StandingUnder>
    );
  } else if (state === "stopped") {
    line = <StandingUnder><span>{words}</span><StandingIcon icon={CloseIcon} label={tr("agents.letter.hold")} disabled={taking} onClick={() => void act("cancel", () => api.holdPermission(sessionId!, requestId!, "cancel"))} /></StandingUnder>;
  } else if (state === "rewriting") {
    line = (
      <StandingUnder>
        <span className="standing-busy"><i aria-hidden="true"><b /><b /><b /></i>{tr("agents.letter.rewriting")}</span>
        <StandingIcon icon={StopTaskIcon} label={tr("common.stop")} onClick={() => void stopAgent(agent)} />
      </StandingUnder>
    );
  } else if (words || listing) {
    line = (
      <StandingUnder>
        {words && <span className={listing ? "standing-under-note" : undefined}>{words}</span>}
        {listing && (
          <span className="standing-under-signs">
            <button ref={versionRef} type="button" className="standing-act agent-letter-version" aria-haspopup="dialog" aria-expanded={listed} disabled={!ready || taking} onClick={() => setListed(!listed)}>
              {tr("agents.letter.versionValue", { number: at + 1 })}
            </button>
            {at > 0 && <StandingIcon icon={UndoIcon} label={tr("agents.letter.undo")} disabled={!ready || taking} onClick={() => pick(at - 1)} />}
          </span>
        )}
        {tapped && more}
      </StandingUnder>
    );
  } else if (tapped) line = <StandingUnder><span className="standing-under-signs">{time}{more}</span></StandingUnder>;

  const unsaved = !!requestId && letterDrafts.has(requestId);
  const pencil = editable && state === "open" && (
    <StandingIcon
      icon={EditIcon} className="agent-letter-corner" data-marked={unsaved || undefined}
      label={tr(unsaved ? "agents.letter.editKept" : "agents.letter.edit")} disabled={taking} onClick={edit}
    />
  );
  const editor = editing && dto && (
    <LetterEditor
      dto={dto} zone={zone} invite={invite} projectId={agent.projectId} open={open && !!sessionId} phone={phone}
      save={async (input) => {
        put(await api.editPermissionInput(sessionId!, dto.requestId, { input }));
        await refreshBackgroundSession(sessionId!).catch(() => undefined);
      }}
      onClose={() => setEditing(false)}
    />
  );
  const inPlace = !!editor && !phone;
  const press = (event: { currentTarget: HTMLElement }): void => { hold(event.currentTarget.closest(".standing-turn")!); setUnfolded(!unfolded); };
  return (
    <div className="standing-exchange">
      <article className="standing-turn agent-letter" data-state={state} data-editing={inPlace || undefined} aria-label={`${tr(invite ? "agents.letter.nameInvite" : "agents.letter.name")}: ${name}, ${labels.time(entry.at)}`} aria-busy={state === "loading" || state === "rewriting" || old || undefined}>
        {inPlace ? editor : (
          <>
            <div ref={bubble} className="msg assistant standing-balloon" data-picked={picked} data-aimed={(!!aimed && state === "open") || undefined} {...on}>
              {small ? (
                <SmallLetter icon={<Icon icon={invite ? CalendarIcon : MailIcon} size="sm" />} name={name} to={toLine} {...(content ? { onPress: press } : {})} />
              ) : content ? (
                <>
                  <LetterText
                    content={content} before={previous && state === "open" ? contentOf(previous) : null} files={attached} corner={pencil || undefined}
                    {...(told ? { onFile: (path: string, from: HTMLElement) => page.pressFile({ kind: "file", ref: path, source: "agent" }, told, from) } : {})}
                  />
                  {over && <StandingAct className="standing-long-more" aria-expanded onClick={press}>{tr("standing.showLess")}</StandingAct>}
                </>
              ) : (
                <>
                  {toLine && <p className="agent-letter-fact" dir="auto"><span>{`${tr(invite ? "standing.hold.fact.guests" : "standing.hold.fact.to")}: `}</span>{toLine}</p>}
                  {letter.subject && <p className="agent-letter-name" dir="auto">{letter.subject}</p>}
                  {!failed && feed !== "failed" && <StandingWait lines={3} />}
                </>
              )}
            </div>
            {line ?? <span className="standing-beside">{time}{more}</span>}
          </>
        )}
        <span className="sr-only" role="status">
          {state === "held" ? tr("standing.hold.start", { title: name }) : state === "rewriting" ? tr("agents.letter.rewriting") : over ? words : versions > 1 && ready ? tr("agents.letter.versionValue", { number: at + 1 }) : ""}
        </span>
      </article>
      {!inPlace && editor}
      {open && (failed || dto?.truncated) && (
        <StandingMishap actions={failed ? <StandingAct onClick={again}>{tr("common.retry")}</StandingAct> : undefined}>{tr(failed ? "standing.hold.unread" : "standing.hold.truncated")}</StandingMishap>
      )}
      {mishap && <StandingMishap>{mishap}</StandingMishap>}
      {state === "open" && !aimed && !inPlace && (
        <StandingReplies
          own={false} disabled={taking || (!ready && !failed && !dto?.truncated)}
          answers={[
            ...(failed || dto?.truncated ? [{ id: "open", label: tr("agents.openSession"), main: true }] : [{ id: "send", label: tr("agents.letter.send"), main: main === requestId }]),
            ...(!failed ? [{ id: "change", label: tr("agents.letter.change") }] : []),
            { id: "no", label: tr("agents.letter.no"), skip: true },
          ]}
          onAnswer={({ id }) => {
            if (id === "open") openSession(sessionId!);
            else if (id === "change") rewrite();
            else if (id === "no") void act("drop", () => api.replyPermission(sessionId!, requestId!, "reject"));
            // The very words on the screen, or none.
            else void act("send", () => api.replyPermission(sessionId!, requestId!, "once", undefined, { revision: dto!.revision }));
          }}
        />
      )}
      {listed && dto && open && <Versions dto={dto} invite={invite} anchor={versionRef} onPick={pick} onClose={() => setListed(false)} />}
    </div>
  );
}

/** Once it has gone, or will not go, it is one short message. */
function SmallLetter({ icon, name, to, onPress }: { icon: ReactNode; name: string; to: string; onPress?(event: { currentTarget: HTMLElement }): void }) {
  const said = <>{icon}<span><b dir="auto">{name}</b>{to && <span dir="auto">{to}</span>}</span></>;
  return onPress ? <button type="button" className="agent-letter-small" aria-expanded={false} onClick={onPress}>{said}</button> : <div className="agent-letter-small">{said}</div>;
}
