// What a big work cost, who spent how much of it, and the one limit for all.
import { useId, useState } from "react";
import { TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { displaySessionTitle } from "../../../apps/web/src/format.ts";
import { formatNumber, tr } from "../../../apps/web/src/i18n/index.ts";
import { friendlyError } from "../../../apps/web/src/settings.ts";
import { setUiError } from "../../../apps/web/src/store.ts";
import { WORK_LIMIT_MAX, type WorkDto } from "../src/work.ts";
import { goOnWords } from "./LimitQuestion.tsx";
import { setWorkLimit } from "./workStore.ts";
import { dollarLeads, gaugeParts, money, tokenWords } from "./workWords.ts";

function LimitField({ work }: { work: WorkDto }) {
  const field = useId();
  const note = useId();
  const saved = work.limit?.cost ?? null;
  // What is typed until it is saved; otherwise what the work has.
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const next = typed === null ? saved : typed === "" ? null : Number(typed);
  const wrong = next !== null && !(next >= 1 && next <= WORK_LIMIT_MAX);

  const save = async (): Promise<void> => {
    if (typed === null || wrong || busy) return;
    if (next === saved) { setTyped(null); return; }
    setBusy(true);
    try {
      await setWorkLimit(work.sessionId, next, goOnWords(next, work.cost));
      setTyped(null);
    } catch (error) {
      setUiError(friendlyError(tr("common.error"), error));
    } finally {
      setBusy(false);
    }
  };

  const dollar = <span aria-hidden="true">$</span>;
  return (
    <div className="work-limit">
      <label htmlFor={field}>{tr("workprogress.limit")}</label>
      {work.editable ? (
        <span className="work-field ui-field-well" data-wrong={wrong || undefined} data-empty={!(typed ?? saved) || undefined}>
          {dollarLeads() && dollar}
          <TextInput
            id={field} inputMode="numeric" autoComplete="off" maxLength={String(WORK_LIMIT_MAX).length}
            value={typed ?? saved ?? ""} placeholder={tr("workprogress.limitNone")} readOnly={busy}
            invalid={wrong} aria-describedby={note}
            onFocus={(event) => event.currentTarget.select()}
            onChange={(event) => setTyped(event.currentTarget.value.replace(/\D/g, ""))}
            onBlur={() => void save()}
            onKeyDown={(event) => {
              if (event.key === "Enter") void save();
              else if (event.key === "Escape" && typed !== null) { event.stopPropagation(); setTyped(null); }
            }}
          />
          {!dollarLeads() && dollar}
        </span>
      ) : <output id={field}>{saved === null ? tr("workprogress.limitNone") : money(saved)}</output>}
      <small id={note} role={wrong ? "alert" : undefined} data-wrong={wrong || undefined}>
        {wrong ? tr("workprogress.limitInvalid", { max: formatNumber(WORK_LIMIT_MAX) }) : tr("workprogress.limitNote")}
      </small>
    </div>
  );
}

export default function WorkSpend({ work, onChat, onHelper }: { work: WorkDto; onChat: () => void; onHelper: (id: string) => void }) {
  const list = useId();
  const { cost, tokens, limit, shares, unpriced } = work;
  const all = Math.max(cost, limit?.cost ?? 0);
  return <>
    <div className="work-total">
      <h1 tabIndex={-1}>{tr("workprogress.spendTitle")}</h1>
      <p>
        <span><b>{money(cost)}</b> {tokens > 0 && tokenWords(tokens)}</span>
        {limit && <span>{tr("workprogress.of", { limit: money(limit.cost) })}</span>}
      </p>
      {all > 0 && (
        <span className="work-gauge" data-parts="" data-spent={(limit && cost >= limit.cost) || undefined} aria-hidden="true">
          {gaugeParts(shares.map((share) => share.cost ?? 0), all).map((part, index) => <i key={index} style={{ inlineSize: `${part}%` }} />)}
        </span>
      )}
    </div>
    <LimitField work={work} />
    {shares.length > 0 && (
      <section className="work-shares" aria-labelledby={list}>
        <h2 id={list}>{tr("workprogress.whoSpent")}</h2>
        <ol>
          {shares.map(({ id, title, cost: own, tokens: used }) => (
            <li key={id}>
              <button type="button" onClick={() => (id === work.sessionId ? onChat() : onHelper(id))}>
                <span dir="auto">{id === work.sessionId ? tr("workprogress.mainChat") : displaySessionTitle(title, id)}</span>
                <span>{own ? money(own) : tokenWords(used)}</span>
              </button>
            </li>
          ))}
        </ol>
        {unpriced > 0 && <p>{tr("workprogress.unpriced", { count: formatNumber(unpriced) })}</p>}
      </section>
    )}
  </>;
}
