// The comment of one mark: a field beside the mark, not a form. Enter keeps
// it, Shift+Enter makes a new line, Escape drops a mark that was only just
// made and left empty.
import { useEffect, useRef, type CSSProperties } from "react";
import { Button, DeleteIcon, IconButton, Textarea } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { markNumber, removeMark, setComment } from "../src/shared.ts";
import { updateDraft, type ReviewTarget } from "./draftStore.ts";
import { getMode, isCoarsePointer, setMode, useReview } from "./modeState.ts";

export interface CommentPopoverProps {
  target: ReviewTarget;
  markId: string;
  /** What the mark is, in a few words: a shape, or a page element. Plain text. */
  detail: string;
  className?: string;
  style?: CSSProperties;
  /** The comment was kept or the mark removed. */
  onSettled?(): void;
  /** Called with the surface once it is on screen, for placement. */
  onMeasure?(element: HTMLDivElement): void;
}

export function CommentPopover({ target, markId, detail, className, style, onSettled, onMeasure }: CommentPopoverProps) {
  const review = useReview(target);
  const mark = review.draft.marks.find((candidate) => candidate.id === markId);
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;

  const keep = () => {
    setMode({ selected: null, fresh: null });
    settledRef.current?.();
  };
  const remove = () => {
    setMode({ selected: null, fresh: null });
    updateDraft(target, (draft) => removeMark(draft, markId));
    settledRef.current?.();
  };
  const keepRef = useRef(keep);
  keepRef.current = keep;
  const removeRef = useRef(remove);
  removeRef.current = remove;

  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
    // Native, on the field itself: the host viewer and its dialog listen for
    // Escape above this element, and a React handler would run after them.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        keepRef.current();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (getMode().fresh === markId && field.value.trim() === "") removeRef.current();
        else keepRef.current();
      }
    };
    field.addEventListener("keydown", onKeyDown);
    return () => field.removeEventListener("keydown", onKeyDown);
  }, [markId]);

  useEffect(() => {
    if (rootRef.current) onMeasure?.(rootRef.current);
  });

  if (!mark) return null;
  const number = markNumber(review.draft, markId);
  // Pointer and click events stop here: through the portal they would reach
  // the marking surface and start a new mark under the popover.
  const stop = (event: { stopPropagation(): void }) => event.stopPropagation();
  return (
    <div
      ref={rootRef}
      // A field frame: the surface is the field, so platform styles and Looks
      // leave the text area inside it bare (docs/dev/styles.md, "Field wells").
      className={`vr-pop ui-field-frame${className ? ` ${className}` : ""}`}
      style={style}
      role="group"
      aria-label={tr("visualreview.comment.label", { number })}
      onPointerDown={stop}
      onPointerUp={stop}
      onClick={stop}
      onDoubleClick={stop}
    >
      <Textarea
        ref={fieldRef}
        className="vr-pop-field"
        autoGrow
        minRows={2}
        maxRows={6}
        spellCheck={false}
        value={mark.comment}
        placeholder={tr("visualreview.comment.placeholder")}
        aria-label={tr("visualreview.comment.label", { number })}
        onChange={(event) => updateDraft(target, (draft) => setComment(draft, markId, event.currentTarget.value))}
      />
      <div className="vr-pop-row">
        <span className="vr-pop-meta"><i className="vr-num" aria-hidden="true">{number}</i><span>{detail}</span></span>
        <IconButton icon={DeleteIcon} label={tr("visualreview.comment.delete")} size={isCoarsePointer() ? "md" : "sm"} onClick={remove} />
        <Button size="sm" variant="ghost" onClick={keep}>{tr("visualreview.comment.done")}</Button>
      </div>
    </div>
  );
}
