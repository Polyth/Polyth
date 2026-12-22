// The parts entries are made of. A variant composes these instead of drawing
// its own records, offers and folds, so all of them read as one hand.
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { ChevronDownIcon, ChevronRightIcon, Icon, type LucideIcon } from "../../../apps/web/src/components/ui/index.ts";
import { useStandingOptional } from "./context.ts";

/** A quiet action in words; its target grows on touch without moving the line. */
export function StandingAct({ icon, children, className, ...rest }: ComponentProps<"button"> & { icon?: LucideIcon }) {
  return (
    <button type="button" className={`standing-act${className ? ` ${className}` : ""}`} {...rest}>
      {icon && <Icon icon={icon} size="sm" />}
      {children != null && <span>{children}</span>}
    </button>
  );
}

/** Words that lead somewhere: to the day a fact was said, to a whole report. */
export function StandingLink({ className, ...rest }: ComponentProps<typeof StandingAct>) {
  return <StandingAct className={`standing-link${className ? ` ${className}` : ""}`} {...rest} />;
}

/** Something that was set down: a reminder, a fact, a result. Once the talk has
 *  gone on only the words stay, and a tap on them brings the actions back. */
export function StandingRecord({ icon, children, actions, past = false, settled = past, row = false }: {
  icon: LucideIcon;
  children: ReactNode;
  actions?: ReactNode;
  past?: boolean;
  /** The person has spoken since. */
  settled?: boolean;
  /** A line of a list: the action stands at its end. */
  row?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const context = useStandingOptional();
  const folded = settled && !!actions;
  return (
    <div className="standing-record" data-past={past || undefined} data-row-line={row || undefined}>
      <Icon icon={icon} size="sm" />
      <div>
        {folded ? (
          <button
            type="button" className="standing-record-words" aria-expanded={open}
            onClick={(event) => { context?.hold(event.currentTarget); setOpen(!open); }}
          >{children}</button>
        ) : <p>{children}</p>}
        {actions && (!folded || open) && <div className="standing-acts">{actions}</div>}
      </div>
    </div>
  );
}

/** One thing to decide or to start. Answered, it keeps its words and place and
 *  its buttons give way to what came of it. */
export function StandingOffer({ label, kicker, title, icon, note, children, actions, outcome, className }: {
  /** For a screen reader: "Практика: Сходинки й баланс". */
  label: string;
  kicker?: ReactNode;
  title: ReactNode;
  icon?: LucideIcon;
  note?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  /** What was decided; present once it is. */
  outcome?: ReactNode;
  className?: string;
}) {
  return (
    <article className={`standing-offer${className ? ` ${className}` : ""}`} data-state={outcome !== undefined ? "answered" : undefined} aria-label={label}>
      {kicker && <p className="standing-kicker">{kicker}</p>}
      <h3 className="standing-title">{icon && <Icon icon={icon} size="sm" />}{title}</h3>
      {(outcome ?? note) && <p className="standing-note">{outcome ?? note}</p>}
      {children}
      {actions && <div className="standing-offer-actions">{actions}</div>}
    </article>
  );
}

export interface StandingAnswer {
  id: string;
  label: string;
  /** The way past the question: the quiet last one. */
  skip?: boolean;
}

/** The person's unsaid words, on their side, where the answer will stand. */
export function StandingReplies({ answers, onAnswer, disabled }: {
  answers: readonly StandingAnswer[];
  onAnswer(answer: StandingAnswer): void;
  disabled?: boolean;
}) {
  const asking = useStandingOptional()?.asking;
  const open = answers.length > 0;
  useEffect(() => (open ? asking?.() : undefined), [asking, open]);
  if (!open) return null;
  // A word or two each: they share a line.
  const short = answers.every(({ label }) => label.length <= 14);
  return (
    <div className="standing-replies" data-short={short || undefined} role="group" aria-label={tr("standing.answers")}>
      {answers.map((answer) => (
        <button key={answer.id} type="button" className="standing-reply" data-skip={answer.skip || undefined} disabled={disabled} onClick={() => onAnswer(answer)}>
          {answer.label}
        </button>
      ))}
    </div>
  );
}

/** What went wrong, said where it did. */
export function StandingMishap({ icon, side, children, actions }: { icon?: LucideIcon; side?: "you"; children: ReactNode; actions?: ReactNode }) {
  return (
    <p className="standing-mishap" role="status" data-side={side}>
      {icon && <Icon icon={icon} size="sm" />}
      <span>{children}</span>
      {actions}
    </p>
  );
}

/** Lines the length and height of the words they stand for. */
export const StandingWait = ({ lines = 3 }: { lines?: number }) => (
  <div className="standing-wait" aria-hidden="true">{Array.from({ length: lines }, (_, index) => <i key={index} />)}</div>
);

/** One line that opens in place: a stretch of time, a set of checks, the rest
 *  of the day. The line under the finger stays under it. */
export function StandingFold({ title, gist, children, defaultOpen = false, open: controlled, onToggle, busy, quiet, ...line }: {
  title: ReactNode;
  /** What made it different; gone while it is open, for its content says it. */
  gist?: ReactNode;
  children?: ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onToggle?(): void;
  /** What it holds is on its way. */
  busy?: boolean;
  /** Told quieter than the lines around it: a stretch of silence. */
  quiet?: boolean;
  "data-row"?: string;
}) {
  const [own, setOwn] = useState(defaultOpen);
  const context = useStandingOptional();
  const region = useId();
  const open = controlled ?? own;
  return (
    <>
      <button
        type="button" className="standing-fold" aria-expanded={open} aria-controls={open ? region : undefined} aria-busy={busy || undefined}
        data-quiet={quiet || undefined} {...line}
        onClick={(event) => {
          context?.hold(event.currentTarget);
          if (onToggle) onToggle(); else setOwn(!own);
        }}
      >
        <span><b>{title}</b>{gist && !open && <span>{gist}</span>}</span>
        <Icon icon={open ? ChevronDownIcon : ChevronRightIcon} size="sm" />
      </button>
      {(open || busy) && <div className="standing-open" id={region}>{busy && !open ? <StandingWait /> : children}</div>}
    </>
  );
}

/** Folds under one another, parted by hairlines. */
export const StandingFolds = ({ children, label }: { children: ReactNode; label?: string }) => (
  <ul className="standing-folds" aria-label={label}>{children}</ul>
);

/** A part of a page of lines: its name, a hairline, what it holds. */
export function StandingTopic({ title, children, className }: { title: ReactNode; children: ReactNode; className?: string }) {
  const name = useId();
  return (
    <section className={`standing-topic${className ? ` ${className}` : ""}`} aria-labelledby={name}>
      <h2 className="standing-topic-name"><span id={name}>{title}</span></h2>
      {children}
    </section>
  );
}

/** Lines under one another: what or when, and what about it. */
export const StandingLines = ({ children, label }: { children: ReactNode; label?: string }) => (
  <ul className="standing-lines" aria-label={label}>{children}</ul>
);

export const StandingLine = ({ name, children, action }: { name: ReactNode; children?: ReactNode; action?: ReactNode }) => (
  <li className="standing-line">
    <div><b>{name}</b>{children && <span>{children}</span>}</div>
    {action}
  </li>
);

/** Words changed where they stand. Enter saves, Escape leaves them as they were. */
export function StandingEdit({ label, value, onSave, onCancel, maxLength, placeholder, actions }: {
  label: string;
  value: string;
  /** What it returns is waited for; when that fails the words stay in the field. */
  onSave(text: string): unknown;
  onCancel(): void;
  maxLength?: number;
  placeholder?: string;
  /** Beside save and cancel: "Forget". */
  actions?: ReactNode;
}) {
  const [text, setText] = useState(value);
  const [state, setState] = useState<"open" | "saving" | "failed">("open");
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    field.current?.focus();
    field.current?.setSelectionRange(value.length, value.length);
  }, []);
  const save = async (): Promise<void> => {
    if (!text.trim() || state === "saving") return;
    if (text.trim() === value.trim()) { onCancel(); return; }
    setState("saving");
    try { await onSave(text.trim()); } catch { setState("failed"); }
  };
  return (
    <div className="standing-edit">
      <textarea
        ref={field} rows={1} value={text} aria-label={label} placeholder={placeholder} maxLength={maxLength} readOnly={state === "saving"}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void save(); }
          if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCancel(); }
        }}
      />
      {state === "failed" && <StandingMishap>{tr("standing.notSaved")}</StandingMishap>}
      <div className="standing-acts">
        <StandingAct disabled={!text.trim() || state === "saving"} onClick={() => void save()}>{tr("common.save")}</StandingAct>
        <StandingAct disabled={state === "saving"} onClick={onCancel}>{tr("common.cancel")}</StandingAct>
        {actions}
      </div>
    </div>
  );
}
