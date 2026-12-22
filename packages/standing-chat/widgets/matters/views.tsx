// What a matter brought, each kind drawn as what it is. A view gets data and
// draws it as data: no markup, no script, links only to the web. It never
// sends anything: `edit` writes under the person's pen, `choose` answers.
import { useId, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import type { JsonObject } from "@polyth/contracts";
import { getLocale, tr } from "../../../../apps/web/src/i18n/index.ts";
import { MarkdownDoc } from "../../../../apps/web/src/markdown.tsx";
import ImageLightbox from "../../../../apps/web/src/markdown/ImageLightbox.tsx";
import { sanitizeImageSrc } from "../../../../apps/web/src/markdown/sanitize.ts";
import { CheckIcon, CloseIcon, EditIcon, Icon, IconButton, MinusIcon, PlusIcon, TextInput } from "../../../../apps/web/src/components/ui/index.ts";
import { isMail, picturePath, tableCell, tableTotal, webLink, type TableColumn, type TableRow, type TableValue } from "../../src/resultKinds.ts";
import { together } from "../../src/together.ts";
import type { MatterState } from "../../src/turn.ts";
import { StandingAct } from "../pieces.tsx";
import { useStandingOptional } from "../context.ts";
import { PressButton } from "./press.tsx";
import { trTo } from "./say.ts";
import { useMattersOptional } from "./state.ts";
import { VisitView, visitWords } from "./VisitView.tsx";

export interface ResultViewProps {
  /** For the ids of its presses. */
  matter: string;
  value: JsonObject;
  state: MatterState;
  /** Change these fields under the person's pen; an empty change only begins. Absent where it cannot be changed. */
  edit?: ((patch: JsonObject) => void) | undefined;
  /** It is under the person's pen now. */
  editing: boolean;
  /** What does not let it be kept yet, once they tried. */
  problem?: string | null;
  choose?: ((id: string) => void) | undefined;
  /** Whose files a picture of the project is among. */
  chat?: { projectId: string; sessionId: string } | undefined;
  /** An act that leaves the house: the host's, with its ten seconds. Absent until it has them. */
  run?: ((action: string, part?: string) => void) | undefined;
  /** It is still being made: a newer value may come any moment. */
  partial: boolean;
}

export interface ResultView {
  kind: string;
  View: ComponentType<ResultViewProps>;
  /** The first of it in a few words, for a line; also what is copied when `copy` is absent. */
  peek(value: JsonObject): string;
  copy?(value: JsonObject): string;
  /** Why it cannot be kept as it is, for the person. */
  problem?(value: JsonObject): string | null;
}

const isObject = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
export const objects = (value: unknown): JsonObject[] => (Array.isArray(value) ? value.filter(isObject) : []);

/** Words one may touch and mend. They look the same under the pen. */
function MatterText({ value, label, edit, className }: { value: string; label: string; edit?: ((text: string) => void) | undefined; className?: string }) {
  if (!edit) return <div className={`matter-text${className ? ` ${className}` : ""}`} dir="auto">{value}</div>;
  return (
    <div className={`matter-text matter-grow${className ? ` ${className}` : ""}`} data-text={`${value} `}>
      <textarea rows={1} dir="auto" value={value} aria-label={label} onFocus={() => edit(value)} onChange={(event) => edit(event.target.value)} />
    </div>
  );
}

const Hint = () => <p className="matter-hint"><Icon icon={EditIcon} size="sm" />{trTo(!!useMattersOptional()?.informal, "standing.result.touch")}</p>;

function DocumentView({ value, edit, editing, partial }: ResultViewProps) {
  const project = useStandingOptional()?.projectId;
  const box = useRef<HTMLDivElement>(null);
  const was = useRef(editing);
  useLayoutEffect(() => {
    if (editing && !was.current) box.current?.querySelector("textarea")?.focus({ preventScroll: true });
    was.current = editing;
  }, [editing]);
  return (
    <div ref={box} className="matter-card">
      {str(value.title) && <h3 className="matter-card-title" dir="auto">{str(value.title)}</h3>}
      {editing && edit
        ? <MatterText value={str(value.text)} label={tr("standing.result.text")} edit={(text) => edit({ text })} />
        : <div className="matter-doc" dir="auto"><MarkdownDoc text={str(value.text)} streaming={partial} {...(project ? { resourceContext: { projectId: project, sessionId: null } } : {})} /></div>}
      {edit && !editing && <StandingAct className="matter-fix" icon={EditIcon} onClick={() => edit({})}>{tr("standing.result.fix")}</StandingAct>}
    </div>
  );
}

function LetterView({ value, edit, editing, problem }: ResultViewProps) {
  const to = isObject(value.to) ? value.to : {};
  const address = str(to.address);
  const [changing, setChanging] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const open = !!edit && (changing || !address || !!problem);
  useLayoutEffect(() => { if (changing || problem) field.current?.focus({ preventScroll: true }); }, [changing, problem]);
  useLayoutEffect(() => { if (!editing) setChanging(false); }, [editing]);
  const note = useId();
  return (
    <div className="matter-card">
      <dl className="matter-facts">
        <dt>{tr("standing.result.to")}</dt>
        <dd>
          {str(to.name) && <b dir="auto">{str(to.name)}</b>}
          {open ? (
            <TextInput
              ref={field} type="email" inputMode="email" autoComplete="off" dir="ltr" value={address} aria-label={tr("standing.result.address")} placeholder={tr("standing.result.address")}
              aria-invalid={!!problem || undefined} aria-describedby={problem ? note : undefined} onChange={(event) => edit!({ to: { ...to, address: event.target.value } })}
            />
          ) : address ? <bdi className="matter-address">{address.slice(0, address.indexOf("@"))}<wbr />{address.slice(address.indexOf("@"))}</bdi> : <span>{tr("standing.result.noAddress")}</span>}
          {problem && <span id={note} role="alert" className="matter-problem">{problem}</span>}
          {edit && !open && <StandingAct onClick={() => { setChanging(true); edit({}); }}>{tr("standing.result.changeAddress")}</StandingAct>}
        </dd>
        {str(value.subject) && <><dt>{tr("standing.result.subject")}</dt><dd dir="auto">{str(value.subject)}</dd></>}
      </dl>
      <MatterText value={str(value.text)} label={tr("standing.result.text")} edit={edit && ((text) => edit({ text }))} className="matter-body" />
      {edit && !editing && <Hint />}
    </div>
  );
}

function OptionsView({ matter, value, choose }: ResultViewProps) {
  const items = objects(value.items);
  const chosen = str(value.chosen);
  return (
    <ul className="matter-options" data-chosen={chosen ? "" : undefined}>
      {items.map((item) => {
        const id = str(item.id);
        const url = webLink(item.url);
        return (
          <li key={id} data-chosen={id === chosen || undefined}>
            <div>
              <h3 dir="auto">{url ? <a href={url} target="_blank" rel="noopener noreferrer">{str(item.title)}</a> : str(item.title)}</h3>
              {str(item.note) && <p dir="auto">{str(item.note)}</p>}
              {Array.isArray(item.facts) && <p className="matter-option-facts">{item.facts.map((fact, index) => <bdi key={index}>{together(str(fact))}</bdi>)}</p>}
              {str(item.condition) && <p className="matter-condition" dir="auto">{str(item.condition)}</p>}
            </div>
            {id === chosen
              ? <span className="matter-chosen" tabIndex={-1}><Icon icon={CheckIcon} size="sm" />{tr("standing.result.chosen")}</span>
              : !chosen && choose && <PressButton press={`${matter}:choose:${id}`} aria-label={tr("standing.result.chooseOne", { name: str(item.title) })} onPress={() => choose(id)}>{tr("standing.result.choose")}</PressButton>}
          </li>
        );
      })}
    </ul>
  );
}

const amount = (value: string | number, column: Pick<TableColumn, "unit"> | undefined): string => (typeof value === "number"
  ? `${new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 2 }).format(value)}${column?.unit ? `\u00a0${column.unit}` : ""}` : value);
const MOST = 1_000_000;
/** What was typed, as a number one can count with: "12,5", "-5" and nothing at all too. */
const typed = (text: string, step: number): number => {
  const number = Math.min(MOST, Math.max(0, Number.parseFloat(text.replace(/\s/g, "").replace(",", ".")) || 0));
  return Number.isInteger(step) ? Math.round(number) : Math.round(number * 100) / 100;
};

function Stepper({ name, value, column, onChange }: { name: string; value: number; column: TableColumn; onChange(value: number): void }) {
  const step = column.step ?? 1;
  const [text, setText] = useState<string | null>(null);
  const by = (to: number): void => { setText(null); onChange(typed(String(value + to), step)); };
  return (
    <span className="matter-stepper">
      <IconButton size="lg" icon={MinusIcon} label={tr("standing.result.less", { name })} disabled={value <= 0} onClick={() => by(-step)} />
      <input
        inputMode="decimal" dir="ltr" aria-label={`${name}: ${column.label}`} value={text ?? String(value)}
        onFocus={(event) => event.currentTarget.select()} onBlur={() => setText(null)}
        onChange={(event) => { setText(event.target.value); onChange(typed(event.target.value, step)); }}
        onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }}
      />
      <IconButton size="lg" icon={PlusIcon} label={tr("standing.result.more", { name })} onClick={() => by(step)} />
    </span>
  );
}

/** Rows fold to one line when there are more of them than a phone shows open. */
const OPEN_ROWS = 2;

function TableView({ value, edit }: ResultViewProps) {
  const project = value as unknown as TableValue;
  const { columns, rows, total, note, title } = project;
  const [opened, setOpened] = useState<string | null>(null);
  const informal = !!useMattersOptional()?.informal;
  const box = useRef<HTMLUListElement>(null);
  const pen = columns.find((column) => column.edit);
  const names = columns.find((column) => column.type === "text") ?? columns[0]!;
  // What the total is made of stands at the end of each row.
  const sum = columns.find(({ id }) => id === total?.column) ?? columns.findLast((column) => column.type === "number" && column !== pen);
  const sumLine = total && (
    <p className="matter-total"><span>{total.label}</span><output aria-live="polite"><bdi>{amount(tableTotal(project), sum)}</bdi></output></p>
  );
  if (!pen) {
    return (
      <div className="matter-card">
        {title && <h3 className="matter-card-title">{title}</h3>}
        <div className="matter-table" role="group" aria-label={title ?? tr("standing.result.table")} tabIndex={0}>
          <table>
            <thead><tr>{columns.map(({ id, label, type }) => <th key={id} scope="col" data-type={type}>{label}</th>)}</tr></thead>
            <tbody>{rows.filter(({ off }) => !off).map((row) => (
              <tr key={row.id}>{columns.map((column, index) => (
                <td key={column.id} data-type={column.type}><bdi>{amount(tableCell(row, column, columns), column)}</bdi>{index === 0 && row.note && <small>{row.note}</small>}</td>
              ))}</tr>
            ))}</tbody>
          </table>
        </div>
        {sumLine}{note && <p className="matter-hint">{note}</p>}
      </div>
    );
  }
  const change = (id: string, next: Partial<TableRow>): void => edit?.({ rows: rows.map((row) => (row.id === id ? { ...row, ...next } : row)) as unknown as JsonObject[] });
  const folds = rows.length > OPEN_ROWS;
  const others = columns.filter((column) => column !== pen && column !== names && column !== sum);
  return (
    <div className="matter-card">
      {title && <h3 className="matter-card-title">{title}</h3>}
      <ul ref={box} className="matter-rows">
        {rows.map((row) => {
          const name = String(tableCell(row, names, columns));
          const count = Number(tableCell(row, pen, columns));
          const open = !!edit && !row.off && (!folds || opened === row.id);
          const about = [...others.map((column) => (row.cells[column.id] === undefined && !column.of ? "" : column.type === "number" ? `${column.label} ${amount(tableCell(row, column, columns), column)}` : String(tableCell(row, column, columns)))), row.note ?? ""].filter(Boolean);
          const head = (
            <>
              <span className="matter-row-name"><b dir="auto">{name}</b>{!open && !row.off && <bdi className="matter-row-count">{amount(count, pen)}</bdi>}</span>
              <bdi className="matter-row-sum">{row.off ? tr("standing.result.without") : sum && amount(tableCell(row, sum, columns), sum)}</bdi>
            </>
          );
          return (
            <li key={row.id} data-row={row.id} data-off={row.off || undefined} data-open={open || undefined}>
              {edit && folds && !row.off
                ? <button type="button" className="matter-row" aria-expanded={open} onClick={() => setOpened(open ? null : row.id)}>{head}</button>
                : <div className="matter-row">{head}</div>}
              {open && about.length > 0 && <p className="matter-row-about">{about.map((one, index) => <bdi key={index}>{one}</bdi>)}</p>}
              {open && (
                <div className="matter-row-acts">
                  <Stepper name={name} value={count} column={pen} onChange={(next) => change(row.id, { cells: { ...row.cells, [pen.id]: next } })} />
                  <IconButton size="lg" icon={CloseIcon} label={tr("standing.result.leaveOut", { name })} onClick={() => {
                    change(row.id, { off: true });
                    requestAnimationFrame(() => [...box.current?.children ?? []].find((one) => (one as HTMLElement).dataset.row === row.id)?.querySelector("button")?.focus({ preventScroll: true }));
                  }} />
                </div>
              )}
              {row.off && edit && <StandingAct aria-label={tr("standing.result.putBack", { name })} onClick={() => {
                const { off: _, ...back } = row;
                edit({ rows: rows.map((one) => (one.id === row.id ? back : one)) as unknown as JsonObject[] });
                setOpened(row.id);
              }}>{tr("standing.matter.back")}</StandingAct>}
            </li>
          );
        })}
      </ul>
      {sumLine}
      {note && <p className="matter-hint">{note}</p>}
      {edit && folds && opened === null && <p className="matter-hint"><Icon icon={EditIcon} size="sm" />{trTo(informal, "standing.result.touchRow")}</p>}
    </div>
  );
}

function PictureView({ value, chat }: ResultViewProps) {
  const [broken, setBroken] = useState<ReadonlySet<number>>(new Set());
  const [opened, setOpened] = useState<number | null>(null);
  // A file goes through the same route and the same check as the pictures of the chat.
  const files = objects(value.images).flatMap((image, index) => {
    const path = picturePath(image.path);
    const src = path && chat ? sanitizeImageSrc(path, chat) : null;
    return src ? [{ index, src, alt: str(image.alt), caption: str(image.caption) }] : [];
  });
  return (
    <div className="matter-pictures">
      {objects(value.images).map((image, index) => {
        const url = webLink(image.url);
        const file = files.find((one) => one.index === index);
        return (
          <figure key={index}>
            {file && !broken.has(index)
              ? <button type="button" onClick={() => setOpened(files.indexOf(file))}><img src={file.src} alt={file.alt} loading="lazy" decoding="async" onError={() => setBroken((all) => new Set([...all, index]))} /></button>
              : url && !broken.has(index)
              ? <a href={url} target="_blank" rel="noopener noreferrer"><img src={url} alt={str(image.alt)} referrerPolicy="no-referrer" loading="lazy" decoding="async" onError={() => setBroken((all) => new Set([...all, index]))} /></a>
              : <p className="matter-hint">{tr("standing.result.noPicture")}<bdi>{str(image.alt)}</bdi></p>}
            {str(image.caption) && <figcaption dir="auto">{str(image.caption)}</figcaption>}
          </figure>
        );
      })}
      {opened !== null && files[opened] && <ImageLightbox images={files} start={opened} onClose={() => setOpened(null)} />}
    </div>
  );
}

function NothingView({ value }: ResultViewProps) {
  return (
    <div className="matter-card">
      <h3 className="matter-card-title">{tr("standing.result.looked")}</h3>
      <ul className="matter-looked">
        {objects(value.looked).map((place, index) => {
          const url = webLink(place.url);
          return (
            <li key={index}>
              <b dir="auto">{url ? <a href={url} target="_blank" rel="noopener noreferrer">{str(place.name)}</a> : str(place.name)}</b>
              {str(place.note) && <span dir="auto">{str(place.note)}</span>}
            </li>
          );
        })}
      </ul>
      {str(value.widen) && <p className="matter-widen" dir="auto">{str(value.widen)}</p>}
    </div>
  );
}

const plain = (text: string): string => text.replace(/^#+\s+/gm, "").replace(/[*_`>]+/g, "").replace(/\s+/g, " ").trim().slice(0, 280);
const tableWords = (value: JsonObject): string => {
  const { columns, rows, total } = value as unknown as TableValue;
  return [
    columns.map(({ label }) => label).join("\t"),
    ...rows.filter(({ off }) => !off).map((row) => columns.map((column) => amount(tableCell(row, column, columns), column)).join("\t")),
    ...(total ? [`${total.label}\t${amount(tableTotal(value as unknown as TableValue), columns.find(({ id }) => id === total.column))}`] : []),
  ].join("\n");
};

export const RESULT_VIEWS: readonly ResultView[] = [
  { kind: "document", View: DocumentView, peek: ({ text }) => plain(str(text)), copy: ({ text }) => str(text), problem: ({ text }) => (str(text).trim() ? null : tr("standing.result.empty")) },
  {
    kind: "letter", View: LetterView, peek: ({ text }) => plain(str(text)), copy: ({ text }) => str(text),
    problem: ({ to, text }) => {
      const address = isObject(to) ? str(to.address).trim() : "";
      return address && !isMail(address) ? tr("standing.result.notMail") : str(text).trim() ? null : tr("standing.result.empty");
    },
  },
  { kind: "options", View: OptionsView, peek: ({ items }) => objects(items).map(({ title }) => str(title)).join(", ") },
  {
    kind: "table", View: TableView, copy: (value) => tableWords(value).replace(/[\u00a0\u202f]/g, " "),
    peek: (value) => {
      const { rows, columns, total } = value as unknown as TableValue;
      const names = columns.find(({ type }) => type === "text") ?? columns[0]!;
      const sum = total ? `${total.label}: ${amount(tableTotal(value as unknown as TableValue), columns.find(({ id }) => id === total.column))}` : "";
      return [rows.filter(({ off }) => !off).map((row) => String(tableCell(row, names, columns))).join(", "), sum].filter(Boolean).join(". ").slice(0, 280);
    },
  },
  { kind: "picture", View: PictureView, peek: ({ images }) => objects(images).map((image) => str(image.caption) || str(image.alt)).join(", ") },
  { kind: "visit", View: VisitView, peek: (value) => visitWords(value), copy: (value) => visitWords(value, true) },
  { kind: "nothing", View: NothingView, peek: ({ looked }) => objects(looked).map(({ name }) => str(name)).join(", ") },
];

export const viewOf = (kind: string, own: readonly ResultView[] = []): ResultView | undefined => [...own, ...RESULT_VIEWS].find((view) => view.kind === kind);
