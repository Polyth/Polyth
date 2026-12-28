// Files on a message, for a composer that keeps its own draft: picked, pasted
// or dropped, sized when they are pictures, stored in the project's inbox and
// shown as the chat's own row. The owner holds the list; this holds the way in.
import { memo, useCallback, useEffect, useRef, useState, type ClipboardEvent, type Dispatch, type ReactNode, type Ref, type RefObject, type SetStateAction } from "react";
import type { AttachmentRef } from "@polyth/contracts";
import { tr } from "../../i18n/index.ts";
import { setUiError } from "../../store.ts";
import { getUiSettings } from "../../uiPrefs.ts";
import { isLargeTextPaste, MAX_PENDING_ATTACHMENTS, PASTED_TEXT_NAME, uploadInboxFile } from "../../attachments.ts";
import { useAttachmentTray } from "../../composer/attachmentTray.ts";
import ImageSizePrompt, { useImageSizeChoice } from "../ImageSizePrompt.tsx";
import AttachmentTray from "./AttachmentTray.tsx";

export interface ComposerFilesOptions {
  projectId: string;
  value: AttachmentRef[];
  onChange: Dispatch<SetStateAction<AttachmentRef[]>>;
  /** Why these words take none now; shown where they are picked. */
  off?: string;
  /** Files may also be dropped anywhere on this; it says so in `data-drop` meanwhile. */
  dropOn?: RefObject<HTMLElement | null>;
}

/** A hidden file picker behind Add. Memoized: React re-applies an input's
 *  `type` and `name` attributes whenever it renders, and the composer renders
 *  on every keystroke; each such write restyled `:has()` subjects shell-wide.
 *  `capture` opens the camera directly in mobile browsers and the native shell. */
export const ComposerFileInput = memo(function ComposerFileInput({ inputRef, onFiles, accept, capture }: {
  inputRef: Ref<HTMLInputElement>;
  onFiles: (files: File[]) => void;
  accept?: string;
  capture?: "environment";
}) {
  return (
    <input
      ref={inputRef}
      type="file"
      multiple={!capture}
      {...(accept ? { accept } : {})}
      {...(capture ? { capture } : {})}
      hidden
      onChange={(e) => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = "";
        onFiles(files);
      }}
    />
  );
});

const NONE: AttachmentRef[] = [];

/** Where the files come from: the picker, the photos or the camera itself. */
export type ComposerFileSource = "files" | "photos" | "camera";

/** `card`: the row of files opens and closes in place. Off while the composer
 *  rests as one line: the first file then opens the whole card. */
export function useComposerFiles(files: ComposerFilesOptions | undefined, card = true): {
  /** A file is still on its way: sending waits. */
  busy: boolean;
  /** The message holds as many as it may. */
  full: boolean;
  /** Why it takes none now, that included; in the reader's words. */
  off: string | undefined;
  /** The row of files is open: they stand in it, or one just taken off can come back. */
  open: boolean;
  onPaste(event: ClipboardEvent): void;
  /** Let the person choose some; `inputs` have to stand in the composer. */
  pick(source: ComposerFileSource): void;
  inputs: ReactNode;
  /** The question about a picture's size, and the row of files. */
  question: ReactNode;
  tray: ReactNode;
} {
  const value = files?.value ?? NONE;
  const scope = files?.projectId ?? "";
  const [uploading, setUploading] = useState(0);
  const inputs = { files: useRef<HTMLInputElement>(null), photos: useRef<HTMLInputElement>(null), camera: useRef<HTMLInputElement>(null) };
  const here = useRef(scope);
  here.current = scope;
  useEffect(() => () => { here.current = ""; }, []);
  const choice = useImageSizeChoice({ scopeKey: scope, onScopeChanged: () => setUiError(tr("composer.attachmentContextChanged")) });
  const tray = useAttachmentTray(value, scope, card);
  const full = value.length + uploading >= MAX_PENDING_ATTACHMENTS;

  const attach = (picked: readonly File[]): void => {
    if (!files) return;
    if (files.off) { setUiError(files.off, null, undefined, "info"); return; }
    const { projectId, onChange } = files;
    choice.offer(picked.slice(0, Math.max(0, MAX_PENDING_ATTACHMENTS - value.length - uploading)).map((file) => ({
      file,
      commit: async (chosen) => {
        setUploading((count) => count + 1);
        const result = await uploadInboxFile(projectId, null, chosen).finally(() => setUploading((count) => Math.max(0, count - 1)));
        if (!result.ok) setUiError(tr("composer.couldNotAttachValue", { name: file.name || PASTED_TEXT_NAME, reason: result.reason }));
        // One that arrives after the reader left for another project is dropped.
        else if (here.current === projectId) onChange((now) => [...now, result.ref].slice(0, MAX_PENDING_ATTACHMENTS));
      },
    })));
  };
  const latest = useRef(attach);
  latest.current = attach;
  const take = useCallback((picked: readonly File[]) => { if (picked.length) latest.current(picked); }, []);

  const dropOn = files?.dropOn;
  useEffect(() => {
    const place = dropOn?.current;
    if (!place) return;
    // Moving over a child leaves its parent: only the balance tells when they are gone.
    let depth = 0;
    const show = (on: boolean): void => { if (on) place.dataset.drop = tr("composer.dropToAttach"); else { depth = 0; delete place.dataset.drop; } };
    const over = (event: DragEvent): void => {
      if (![...(event.dataTransfer?.types ?? [])].includes("Files")) return;
      event.preventDefault();
      if (event.type === "dragenter") { depth += 1; show(true); }
      if (event.type === "dragleave") { depth -= 1; if (depth <= 0) show(false); }
      if (event.type !== "drop") return;
      show(false);
      const dropped = [...(event.dataTransfer?.files ?? [])];
      take(dropped);
    };
    const kinds = ["dragenter", "dragover", "dragleave", "drop"] as const;
    for (const kind of kinds) place.addEventListener(kind, over);
    return () => { show(false); for (const kind of kinds) place.removeEventListener(kind, over); };
  }, [dropOn, take]);

  const removed = new Map(tray.slots.flatMap((slot) => (slot.removed ? [[slot.attachment.id, slot.removed] as const] : [])));
  return {
    busy: uploading > 0,
    full,
    off: files?.off ?? (full ? tr("attachments.atMostValueAttachmentsPerMessage", { count: MAX_PENDING_ATTACHMENTS }) : undefined),
    open: tray.slots.length > 0,
    onPaste(event) {
      if (!files) return;
      const pasted = [...(event.clipboardData?.files ?? [])];
      const words = pasted.length ? "" : event.clipboardData?.getData("text/plain") ?? "";
      if (words && isLargeTextPaste(words) && getUiSettings().largeTextPasteBehavior !== "inline") {
        pasted.push(new File([words], PASTED_TEXT_NAME, { type: "text/plain" }));
      }
      if (!pasted.length) return;
      event.preventDefault();
      attach(pasted);
    },
    pick: (source) => inputs[source].current?.click(),
    inputs: files && (
      <>
        <ComposerFileInput inputRef={inputs.files} onFiles={take} />
        <ComposerFileInput inputRef={inputs.photos} onFiles={take} accept="image/*" />
        <ComposerFileInput inputRef={inputs.camera} onFiles={take} accept="image/*" capture="environment" />
      </>
    ),
    question: files && <ImageSizePrompt choice={choice} />,
    tray: files && tray.slots.length > 0 && (
      <AttachmentTray
        tray={tray}
        attachments={tray.slots.map((slot) => slot.attachment)}
        removed={removed}
        onRemove={(id, width) => {
          const attachment = value.find((candidate) => candidate.id === id);
          if (!attachment) return;
          tray.remove(attachment, width);
          files.onChange((now) => now.filter((item) => item.id !== id));
        }}
        onRestore={(id) => {
          tray.restore(id, (attachment, index) => {
            if (full) return false;
            files.onChange((now) => [...now.slice(0, index), attachment, ...now.slice(index)]);
            return true;
          });
        }}
      />
    ),
  };
}
