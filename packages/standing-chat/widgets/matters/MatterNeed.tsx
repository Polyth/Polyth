// What the person can do about a matter, in the stream, in the list and on its
// page alike. A question with a few short answers is those answers: a press is
// one. A permission says what will happen in plain words. Whatever asks more
// is the product's own card. A chat is fed only while its need is on screen.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { withoutSessionLinks, type JsonObject, type QuestionItem } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { answerLaterKey, isDeferred, openAnswerLater, useAnswerLaterVersion } from "@polyth/web-sdk/answer-later";
import { useBackgroundSessionFeed } from "../../../../apps/web/src/backgroundSessionFeed.ts";
import { normalizeQuestions } from "../../../../apps/web/src/questionSerializers.ts";
import type { PendingPermission } from "../../../../apps/web/src/reduce.ts";
import { useSessionModel } from "../../../../apps/web/src/store.ts";
import { tr } from "../../../../apps/web/src/i18n/index.ts";
import { TextWithChats } from "../../../../apps/web/src/markdown.tsx";
import QuestionPrompt from "../../../../apps/web/src/components/QuestionCards.tsx";
import SlotHost from "../../../../apps/web/src/components/slots/SlotHost.ts";
import { Button } from "../../../../apps/web/src/components/ui/index.ts";
import { useStanding } from "../context.ts";
import { useVisible } from "../Stream.tsx";
import { StandingWait } from "../pieces.tsx";
import type { StandingQuestion } from "../talk.ts";
import { together } from "../../src/together.ts";
import { midSentence, permissionWords, quickQuestion } from "./ask.ts";
import type { MatterItem } from "./groups.ts";
import { PressAct, PressButton } from "./press.tsx";
import { trTo } from "./say.ts";
import type { MatterAct, Matters } from "./state.ts";
import { viewOf } from "./views.tsx";

/** Whether what it asks is on the page: then its line does not say it as well. */
export type MatterAsking = "no" | "asks" | "answered";
export type OnAsking = (asking: MatterAsking, answer?: string) => void;

/** Whether any of it is in view; so where that cannot be told. */
function useInView(element: RefObject<HTMLElement | null>): boolean {
  const [inView, setInView] = useState(typeof IntersectionObserver !== "function");
  useEffect(() => {
    if (typeof IntersectionObserver !== "function") return;
    const watch = new IntersectionObserver((changes) => setInView(changes.at(-1)!.isIntersecting));
    watch.observe(element.current!);
    return () => watch.disconnect();
  }, [element]);
  return inView;
}

interface AskProps { item: MatterItem; matters: Matters; fed: boolean; onAsking: OnAsking; onRefused(refused: boolean): void }

function useAsking(asking: MatterAsking, answer: string | undefined, onAsking: OnAsking): void {
  useLayoutEffect(() => { onAsking(asking, answer); }, [asking, answer, onAsking]);
  useLayoutEffect(() => () => onAsking("no"), [onAsking]);
}

const Unread = ({ onOpen }: { onOpen(): void }) => (
  <><p className="matter-note">{tr("standing.matter.unread")}</p><div className="matter-acts"><Button onClick={onOpen}>{tr("standing.page.chat")}</Button></div></>
);

/** A few short answers, a press each; own words are as good. */
function QuickAnswers({ item, matters, question, asks, onSent }: { item: MatterItem; matters: Matters; question: StandingQuestion; asks: QuestionItem; onSent(answer: string, sent: Promise<unknown>): void }) {
  const { id, sessionId } = item.matter;
  const options = asks.options!;
  return (
    <>
      <p className="matter-ask" dir="auto"><TextWithChats text={asks.prompt} /></p>
      <div className="matter-answers" role="group" aria-label={tr("standing.answers")} data-rows={options.some(({ description }) => description) || undefined}>
        {options.map(({ value, label, description }) => (
          <PressButton
            key={value} press={`${id}:${question.requestId}:${value}`}
            onPress={() => onSent(label, api.answerQuestion(sessionId, question.requestId, { [asks.id]: value } as JsonObject))}
          ><span dir="auto">{withoutSessionLinks(label)}</span>{description && <small dir="auto">{withoutSessionLinks(description)}</small>}</PressButton>
        ))}
      </div>
      <PressAct className="matter-own" press={`${id}:words`} onPress={() => matters.speak(item)}>{tr("standing.matter.ownWords")}</PressAct>
    </>
  );
}

/** The questions of its chat. Out of view the last ones stay as they were. */
function Questions({ item, matters, fed, onAsking, onRefused }: AskProps) {
  const { sessionId } = item.matter;
  const feed = useBackgroundSessionFeed(fed ? sessionId : null, item.session);
  const model = useSessionModel(fed ? sessionId : null);
  const kept = useRef<readonly StandingQuestion[]>([]);
  if (fed && feed === "ready") {
    kept.current = model.messages.filter((message): message is StandingQuestion => message.kind === "question" && message.status === "pending");
  }
  const [sent, setSent] = useState<{ request: string; answer: string } | null>(null);
  const questions = kept.current.filter(({ requestId }) => requestId !== sent?.request);
  // The chat counts a form for a key among its questions: the form is the vault's own.
  const keptForm = useRef(false);
  if (fed && feed === "ready") keptForm.current = model.secrets.some(({ status }) => status === "pending");
  const form = !questions.length && keptForm.current;
  const asked = useRef(false);
  if (questions.length || form) asked.current = true;
  useAnswerLaterVersion();
  const later = questions.map(({ requestId }) => answerLaterKey("question", sessionId, requestId)).filter(isDeferred);
  useAsking(form || questions.length > later.length ? "asks" : asked.current && !questions.length ? "answered" : "no", questions.length ? undefined : sent?.answer, onAsking);
  if (later.length && later.length === questions.length) {
    return <div className="matter-acts"><Button variant="primary" onClick={() => openAnswerLater(later)}>{tr("standing.matter.answer")}</Button></div>;
  }
  if (questions.length) {
    const [first] = questions;
    const quick = questions.length === 1 ? quickQuestion(normalizeQuestions(first!.questions)) : null;
    if (quick) {
      return (
        <QuickAnswers item={item} matters={matters} question={first!} asks={quick} onSent={(answer, sending) => {
          setSent({ request: first!.requestId, answer });
          onRefused(false);
          sending.catch(() => { setSent(null); onRefused(true); });
        }} />
      );
    }
    return questions.map((question) => <QuestionPrompt key={question.id} m={question} sessionId={sessionId} />);
  }
  if (form) return <SlotHost slot="session.secret.requests" context={{ sessionId }} />;
  // Answered here: the line changes with the next word from its chat.
  if (asked.current) return null;
  if (feed === "failed") return <Unread onOpen={() => matters.chat(item)} />;
  return <div className="standing-later" role="status" aria-label={tr("standing.matter.question")}><StandingWait /></div>;
}

/** What it wants to do, to whom and for how much. A yes is for this one time. */
function Permission({ item, matters, fed, onAsking, onRefused }: AskProps) {
  const { id, sessionId } = item.matter;
  const feed = useBackgroundSessionFeed(fed ? sessionId : null, item.session);
  const model = useSessionModel(fed ? sessionId : null);
  const kept = useRef<readonly PendingPermission[]>([]);
  if (fed && feed === "ready") kept.current = model.permissions.filter(({ status }) => status === "pending");
  const [sent, setSent] = useState<ReadonlySet<string>>(new Set());
  const [request, ...others] = kept.current.filter(({ requestId }) => !sent.has(requestId));
  const answered = sent.size > 0 && !request;
  // What reaches somebody is seen whole and let out on its page only.
  const leaves = !!request?.outgoing || !!matters.holds.of(id);
  const words = request && permissionWords(request);
  useAsking(request && !leaves ? "asks" : answered ? "answered" : "no", undefined, onAsking);
  if (leaves) return <>{fed && <Peek item={item} matters={matters} />}<div className="matter-acts"><PressButton variant="primary" press={`${id}:open`} onPress={() => matters.open(item)}>{tr("standing.matter.open")}</PressButton></div></>;
  if (!request || !words) {
    if (answered) return null;
    // It was asked longer ago than what is at hand here: the product's card looks further back.
    if (fed && feed === "ready") return <SlotHost slot="session.permission.requests" context={{ sessionId }} />;
    if (feed === "failed") return <Unread onOpen={() => matters.chat(item)} />;
    return <div className="standing-later" role="status" aria-label={tr("standing.matter.permission")}><StandingWait /></div>;
  }
  const answer = (reply: "once" | "reject"): void => {
    setSent((all) => new Set([...all, request.requestId]));
    onRefused(false);
    api.replyPermission(request.sessionId, request.requestId, reply).catch(() => {
      setSent((all) => new Set([...all].filter((one) => one !== request.requestId)));
      onRefused(true);
    });
  };
  return (
    <>
      <p className="matter-ask" dir="auto">{words.title ? tr("standing.matter.mayI", { what: words.title }) : tr("standing.matter.mayIDo")}</p>
      {words.facts.length > 0 && (
        <dl className="matter-facts">
          {words.facts.map(({ name, value }, index) => (name
            ? <div key={index}><dt dir="auto">{name}</dt><dd dir="auto">{value}</dd></div>
            : <div key={index} data-whole><dd dir="auto">{value}</dd></div>))}
        </dl>
      )}
      {words.risky && <p className="matter-note">{trTo(matters.informal, "standing.matter.risky")}</p>}
      {others.length > 0 && <p className="matter-note">{tr("standing.matter.moreAsked", { count: others.length })}</p>}
      <div className="matter-acts">
        <PressButton variant="primary" press={`${id}:${request.requestId}:yes`} onPress={() => answer("once")}>{yesTo(words.title)}</PressButton>
        <PressAct press={`${id}:${request.requestId}:no`} onPress={() => answer("reject")}>{tr("standing.matter.noNeed")}</PressAct>
      </div>
    </>
  );
}
/** The words of its button, wherever they are told. */
export const yesTo = (title: string | null): string => (title ? tr("standing.matter.yes", { what: midSentence(title) }) : tr("standing.matter.allow"));

/** The first lines of what is ready, before it is opened. */
function Peek({ item, matters, onRead }: { item: MatterItem; matters: Matters; onRead?: (newest: { kind: string; value: JsonObject } | null) => void }) {
  const { stream } = useStanding();
  const { id, spokeAt } = item.matter;
  const [words, setWords] = useState("");
  useEffect(() => {
    let gone = false;
    stream.matterPage(id).then(({ results }) => {
      const newest = results.at(-1);
      if (gone) return;
      onRead?.(newest ?? null);
      if (newest) setWords(together(viewOf(newest.kind, matters.views)?.peek(newest.value) ?? ""));
    }).catch(() => { if (!gone) onRead?.(null); });
    return () => { gone = true; };
  }, [stream, id, spokeAt, matters.views, onRead]);
  return words ? <p className="matter-peek" dir="auto">{words}</p> : null;
}

const AFTER = ["standing.after.good", "standing.after.more", "standing.after.not"] as const;

export function MatterNeed({ item, matters, seen, onAct, onAsking, onRefused, onPage = false, onSay, onHeard }: {
  item: MatterItem;
  matters: Matters;
  /** Nothing lies over it. */
  seen: boolean;
  /** Settles with whether it was kept; the line says when it was not. */
  onAct(what: MatterAct): Promise<boolean>;
  onAsking: OnAsking;
  onRefused(refused: boolean): void;
  /** On its own page, where what is ready stands above and is decided on below. */
  onPage?: boolean;
  /** Their answer to "how did it go", as words of theirs. */
  onSay?: ((words: string) => void) | undefined;
  /** An answer has come from outside: they tell it in the field. */
  onHeard?: (() => void) | undefined;
}) {
  const { move: { state }, matter: { id } } = item;
  const box = useRef<HTMLDivElement>(null);
  const inView = useInView(box);
  const visible = useVisible();
  const fed = visible && seen && (inView || onPage);
  const [busy, setBusy] = useState<MatterAct | null>(null);
  useEffect(() => { setBusy(null); }, [state, item.session?.status]);
  // A visit nobody has booked is not taken by an "accept" that books nothing.
  const [free, setFree] = useState<boolean | null>(null);
  const onRead = useCallback((newest: { kind: string; value: JsonObject } | null) => setFree(newest?.kind === "visit" && !newest.value.booked), []);
  const act = (what: MatterAct): void => {
    setBusy(what);
    void onAct(what).then((kept) => { if (!kept) setBusy(null); });
  };
  const accept = (words: string) => <PressAct press={`${id}:accept`} disabled={busy !== null} onPress={() => act("accept")}>{words}</PressAct>;
  const main = (words: string, what: MatterAct) => <PressButton variant="primary" press={`${id}:${what}`} busy={busy === what} disabled={busy !== null} onPress={() => act(what)}>{words}</PressButton>;
  const open = !onPage && <PressButton variant="primary" press={`${id}:open`} onPress={() => matters.open(item)}>{tr("standing.matter.open")}</PressButton>;
  const asks: AskProps = { item, matters, fed, onAsking, onRefused };
  return (
    <div
      ref={box} className="matter-need-in"
      onKeyDownCapture={(event) => {
        // Escape belongs to the page here: a question does not fold into a chat that is not open.
        if (event.key !== "Escape" || event.nativeEvent.isComposing || state !== "question") return;
        event.stopPropagation();
        event.preventDefault();
        event.currentTarget.dispatchEvent(new CustomEvent("matter-escape", { bubbles: true }));
      }}
    >
      {state === "question" && <Questions {...asks} />}
      {state === "permission" && <Permission {...asks} />}
      {state === "result" && !onPage && <>{fed && <Peek item={item} matters={matters} onRead={onRead} />}<div className="matter-acts">{open}{free === false && accept(tr("standing.matter.accept"))}</div></>}
      {state === "failed" && <div className="matter-acts">{main(tr("standing.matter.again"), "again")}{accept(tr("standing.matter.leave"))}</div>}
      {state === "paused" && <div className="matter-acts">{main(tr("common.continue"), "goOn")}{accept(tr("standing.matter.leave"))}</div>}
      {state === "after" && <div className="matter-acts">{open}{onSay && AFTER.map((key) => <PressButton key={key} press={`${id}:${key}`} onPress={() => onSay(tr(key))}>{tr(key)}</PressButton>)}</div>}
      {state === "late" && <div className="matter-acts">{open}{onHeard && <PressButton variant="primary" press={`${id}:heard`} onPress={onHeard}>{tr("standing.page.heard")}</PressButton>}{accept(tr("standing.matter.enough"))}</div>}
    </div>
  );
}
