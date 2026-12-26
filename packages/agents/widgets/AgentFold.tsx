// The rows an agent's settings are made of: each says its value while folded
// and opens in place. One is open at a time, and the one that was pressed
// stays under the finger when a taller one above it closes.
import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, Icon, type LucideIcon } from "../../../apps/web/src/components/ui/index.ts";

interface Folds { open: string | null; toggle(id: string, head: HTMLElement): void; show(id: string): void }
const FoldsContext = createContext<Folds | null>(null);

/** What scrolls around `element`. */
export function scrollerOf(element: Element): HTMLElement | null {
  for (let up = element.parentElement; up; up = up.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(up).overflowY)) return up;
  }
  return null;
}

export function useFolds(first: string | null): Folds {
  const [open, setOpen] = useState(first);
  const pressed = useRef<{ head: HTMLElement; top: number } | null>(null);
  useLayoutEffect(() => {
    const was = pressed.current;
    pressed.current = null;
    if (!was) return;
    const moved = was.head.getBoundingClientRect().top - was.top;
    const scroller = moved ? scrollerOf(was.head) : null;
    if (scroller) scroller.scrollTop += moved;
  }, [open]);
  const toggle = useCallback((id: string, head: HTMLElement) => {
    pressed.current = { head, top: head.getBoundingClientRect().top };
    setOpen((now) => (now === id ? null : id));
  }, []);
  return useMemo(() => ({ open, toggle, show: setOpen }), [open, toggle]);
}

export const FoldsProvider = FoldsContext.Provider;

function Panel({ id, labelledBy, disabled, children }: { id: string; labelledBy: string; disabled?: boolean; children: ReactNode }) {
  return (
    <div className="agent-fold-panel" id={id} role="group" aria-labelledby={labelledBy}>
      <fieldset className="agent-fold-body" disabled={disabled}>{children}</fieldset>
    </div>
  );
}

/** One row. `value` is what it is set to; `standard`: as every new agent has it. */
export function AgentFold({ id, icon, label, value, standard, line, disabled, children }: {
  id: string;
  icon: LucideIcon;
  label: string;
  value: ReactNode;
  standard?: boolean;
  /** The label and the value on one line: the finer settings. */
  line?: boolean;
  /** To be read, not changed. */
  disabled?: boolean;
  children: ReactNode;
}) {
  const folds = useContext(FoldsContext)!;
  const open = folds.open === id;
  const panel = useId();
  const head = useId();
  return (
    <section className="agent-fold" data-part={id} data-line={line || undefined}>
      <h3 className="agent-fold-title">
        <button
          type="button" id={head} className="agent-fold-head" aria-expanded={open} aria-controls={open ? panel : undefined}
          onClick={(event) => folds.toggle(id, event.currentTarget)}
        >
          <Icon icon={icon} size="lg" />
          <span className="agent-fold-words">
            <span className="agent-fold-label">{label}</span>
            {value && <span className="agent-fold-value" data-standard={standard || undefined} dir="auto">{value}</span>}
          </span>
          <Icon icon={ChevronDownIcon} size="sm" className="agent-fold-sign" />
        </button>
      </h3>
      {open && <Panel id={panel} labelledBy={head} disabled={disabled}>{children}</Panel>}
    </section>
  );
}

/** Who the agent is, in place of a row: pressed, its name and look open. */
export function AgentFoldHead({ id, mark, name, status, sign, disabled, children }: {
  id: string; mark: ReactNode; name: string; status: string; sign: LucideIcon; disabled?: boolean; children: ReactNode;
}) {
  const folds = useContext(FoldsContext)!;
  const open = folds.open === id;
  const panel = useId();
  const head = useId();
  return (
    <section className="agent-fold agent-control-who" data-part={id}>
      <h2 className="agent-fold-title">
        <button
          type="button" id={head} className="agent-fold-head" aria-expanded={open} aria-controls={open ? panel : undefined}
          onClick={(event) => folds.toggle(id, event.currentTarget)}
        >
          {mark}
          <span className="agent-fold-words">
            <span className="agent-control-name" dir="auto">{name}</span>
            <span className="agent-control-status">{status}</span>
          </span>
          <Icon icon={sign} size="sm" className="agent-fold-sign" />
        </button>
      </h2>
      {open && <Panel id={panel} labelledBy={head} disabled={disabled}>{children}</Panel>}
    </section>
  );
}

/** A row that leads somewhere, or does one thing. */
export function AgentRow({ icon, label, value, leads, danger, onPress }: {
  icon: LucideIcon; label: string; value?: string;
  /** The view it opens, where Back returns to this row. */
  leads?: string;
  danger?: boolean; onPress: () => void;
}) {
  return (
    <button type="button" className="agent-fold-head agent-row" data-danger={danger || undefined} data-leads={leads} onClick={onPress}>
      <Icon icon={icon} size="lg" />
      <span className="agent-fold-words">
        <span className="agent-fold-label">{label}</span>
        {value && <span className="agent-fold-value">{value}</span>}
      </span>
      {leads && <Icon icon={ChevronRightIcon} size="sm" className="agent-fold-sign" />}
    </button>
  );
}

/** One of a few, all in sight. */
export function AgentChoice<Id extends string>({ label, value, options, onlyChosen, onChange }: {
  label: string;
  value: Id;
  options: ReadonlyArray<{ id: Id; label: string; hint?: string; disabled?: boolean }>;
  /** Explain the chosen one only: the words are long. */
  onlyChosen?: boolean;
  onChange: (id: Id) => void;
}) {
  const name = useId();
  return (
    <div className="agent-choice" role="radiogroup" aria-label={label}>
      {options.map((option) => {
        const chosen = option.id === value;
        return (
          <label key={option.id} className="agent-choice-one" data-chosen={chosen || undefined}>
            <input type="radio" name={name} value={option.id} checked={chosen} disabled={option.disabled} onChange={() => onChange(option.id)} />
            <span>
              <span className="agent-choice-label">{option.label}</span>
              {option.hint && (chosen || !onlyChosen) && <span className="agent-field-hint">{option.hint}</span>}
            </span>
            <Icon icon={CheckIcon} size="md" />
          </label>
        );
      })}
    </div>
  );
}

/** A name and its control on one line, what it means under them. */
export function AgentLine({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="agent-line">
      <span className="agent-line-label">{label}</span>
      {children}
      {hint && <span className="agent-field-hint">{hint}</span>}
    </div>
  );
}
