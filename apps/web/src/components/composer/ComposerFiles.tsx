// Files on a message, for a composer that keeps its own draft: picked, pasted
// or dropped, sized when they are pictures, stored in the project's inbox and
// shown as the chat's own row. The owner holds the list; this holds the way in.
import { useEffect, useRef, useState, type ClipboardEvent, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from "react";
import type { AttachmentRef } from "@polyth/contracts";
import { tr } from "../../i18n/index.ts";
import { setUiError } from "../../store.ts";
import { getUiSettings } from "../../uiPrefs.ts";
import { isLargeTextPaste, MAX_PENDING_ATTACHMENTS, PASTED_TEXT_NAME, uploadInboxFile } from "../../attachments.ts";
import { useAttachmentTray } from "../../composer/attachmentTray.ts";
import ImageSizePrompt, { useImageSizeChoice } from "../ImageSizePrompt.tsx";
import { AttachmentIcon, IconButton, PlusIcon, Spinner, type MenuAction } from "../ui/index.ts";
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

const NONE: AttachmentRef[] = [];

export function useComposerFiles(files: ComposerFilesOptions | undefined): {
  /** A file is still on its way: sending waits. */
  busy: boolean;
  attach(picked: readonly File[]): void;
  onPaste(event: ClipboardEvent): void;
  /** Above the field: the question about a picture's size, the files. */
  row: ReactNode;
  /** The button that picks them; `input` has to stand beside it. */
  add: ReactNode;
  input: ReactNode;
  /** The same as a line of a menu. */
  entry: MenuAction;
} {
  const value = files?.value ?? NONE;
  const scope = files?.projectId ?? "";
  const [uploading, setUploading] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const here = useRef(scope);
  here.current = scope;
  useEffect(() => () => { here.current = ""; }, []);
  const choice = useImageSizeChoice({ scopeKey: scope, onScopeChanged: () => setUiError(tr("composer.attachmentContextChanged")) });
  const tray = useAttachmentTray(value, scope, true);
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

  const drop = useRef(attach);
  drop.current = attach;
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
      if (dropped.length) drop.current(dropped);
    };
    const kinds = ["dragenter", "dragover", "dragleave", "drop"] as const;
    for (const kind of kinds) place.addEventListener(kind, over);
    return () => { show(false); for (const kind of kinds) place.removeEventListener(kind, over); };
  }, [dropOn]);

  const removed = new Map(tray.slots.flatMap((slot) => (slot.removed ? [[slot.attachment.id, slot.removed] as const] : [])));
  return {
    busy: uploading > 0,
    attach,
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
    row: files && (
      <>
        <ImageSizePrompt choice={choice} />
        {tray.slots.length > 0 && (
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
        )}
      </>
    ),
    input: files && (
      <input
        ref={input} type="file" multiple hidden
        onChange={(event) => {
          const picked = [...(event.currentTarget.files ?? [])];
          event.currentTarget.value = "";
          if (picked.length) attach(picked);
        }}
      />
    ),
    add: files && (uploading > 0
      ? <span className="lean-composer-busy" role="status"><Spinner size="sm" label={tr("composer.addFiles")} /></span>
      : <IconButton className="lean-composer-add" size="lg" icon={PlusIcon} label={tr("composer.addFiles")} disabled={full} onClick={() => input.current?.click()} />),
    entry: { id: "files", label: tr("composer.addFiles"), icon: AttachmentIcon, disabled: full || !!files?.off, onSelect: () => input.current?.click(), ...(files?.off ? { detail: files.off } : {}) },
  };
}
