import type { ReactNode } from "react";
import type { ContextPicture as Picture, ContextRowId } from "../contextCard.ts";
import { fmtTokens } from "../format.ts";
import { tr, type TranslationKey } from "../i18n/index.ts";
import Skeleton from "./ui/Skeleton.tsx";
import "./ContextPicture.css";

const ROW_KEYS: Record<ContextRowId, TranslationKey> = {
  files: "chatmemory.groupFiles",
  conversation: "chatmemory.groupConversation",
  tools: "chatmemory.groupTools",
  instructions: "chatmemory.groupInstructions",
  memory: "chatmemory.groupMemory",
  other: "chatmemory.groupOther",
  free: "chatmemory.groupFree",
};
const ROW_COUNT = Object.keys(ROW_KEYS).length;

/** How full the chat's memory is and what fills it: one bar, and under it the
 *  same parts by name and size. The colours only tie the two together. The rows
 *  keep their place while they are counted, so nothing moves when they arrive. */
export default function ContextPicture({ picture, waiting, tone, percentLabel, usage, marks, markText, children }: {
  picture: Picture;
  waiting: boolean;
  tone: "green" | "yellow" | "red" | "unknown";
  percentLabel: string | null;
  usage: string;
  /** Where on the bar something happens, in percent. */
  marks: ReadonlyArray<{ at: number; reminder?: boolean }>;
  markText?: string | undefined;
  /** What the person should know before the rows. */
  children?: ReactNode;
}) {
  const fill = picture.percent === null ? 0 : Math.min(100, Math.max(0, picture.percent));
  const filled = picture.rows?.filter((row) => row.id !== "free" && row.tokens > 0) ?? null;
  return (
    <div className="context-picture" data-tone={tone}>
      <div className="context-picture-head">
        <h3>{tr("chatmemory.title")}</h3>
        {percentLabel && <span className="context-picture-percent">{percentLabel}</span>}
      </div>
      <div className="context-picture-track">
        <div
          className="context-picture-bar"
          role="progressbar"
          aria-label={tr("chatmemory.title")}
          aria-valuemin={0}
          aria-valuemax={100}
          {...(percentLabel ? { "aria-valuenow": fill } : {})}
          aria-valuetext={[percentLabel, usage].filter(Boolean).join(" · ")}
        >
          <span className="context-picture-fill" style={{ inlineSize: `${fill}%` }}>
            {filled?.map((row) => <i key={row.id} data-group={row.id} style={{ flexGrow: row.tokens }} />)}
          </span>
        </div>
        {marks.map((mark) => (
          <i key={mark.at} className="context-picture-mark" data-reminder={mark.reminder ? "true" : undefined} style={{ insetInlineStart: `${Math.min(100, mark.at)}%` }} aria-hidden="true" />
        ))}
      </div>
      <div className="context-picture-scale ui-meta">
        <span>{usage}</span>
        {markText && <span>{markText}</span>}
      </div>
      {children}
      {(picture.rows || waiting) && (
        <ul className="context-picture-rows" {...(waiting ? { "aria-busy": true, "aria-label": tr("chatmemory.counting") } : {})}>
          {picture.rows
            ? picture.rows.map((row) => (
              <li key={row.id} data-group={row.id}>
                <i aria-hidden="true" />
                <span>{tr(ROW_KEYS[row.id])}</span>
                <b>{fmtTokens(row.tokens)}</b>
              </li>
            ))
            : Array.from({ length: ROW_COUNT }, (_, index) => <li key={index}><Skeleton /></li>)}
        </ul>
      )}
    </div>
  );
}
