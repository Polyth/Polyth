// `host.conversation.attachFile` and its companions: a package adds files to a
// message draft through the same store the composer's own pills live in, so
// they show in its tray and leave with the person's next Send.
import type { AttachmentRef } from "@polyth/contracts";
import type { ConversationAttachResult, ConversationDraftAttachment, ConversationDraftTarget, Unregister } from "@polyth/web-sdk";
import { attachUpload, detachAttachment, pendingAttachments, subscribePendingAttachments } from "../attachments.ts";

const toDraftAttachment = (ref: AttachmentRef): ConversationDraftAttachment => ({
  id: ref.id,
  name: ref.name,
  mime: ref.mime,
  size: ref.size,
  ...(ref.path ? { path: ref.path } : {}),
  ...(ref.url ? { url: ref.url } : {}),
});

// The store hands out a new array per change, so one view per array is a
// stable useSyncExternalStore snapshot.
const views = new WeakMap<readonly AttachmentRef[], readonly ConversationDraftAttachment[]>();

const validTarget = (target: ConversationDraftTarget | null | undefined): target is ConversationDraftTarget =>
  Boolean(target) && typeof target!.projectId === "string" && target!.projectId !== ""
  && (target!.sessionId === null || (typeof target!.sessionId === "string" && target!.sessionId !== ""));

export async function attachFileToDraft(
  target: ConversationDraftTarget,
  file: File,
  options?: { name?: string },
): Promise<ConversationAttachResult> {
  if (!validTarget(target)) return { ok: false, reason: "No chat to attach to." };
  if (typeof File === "undefined" || !(file instanceof File)) return { ok: false, reason: "Not a file." };
  const name = options?.name?.trim().slice(0, 120);
  const result = await attachUpload(target.projectId, target.sessionId, file, name || undefined);
  return result.ok ? { ok: true, attachment: toDraftAttachment(result.ref) } : { ok: false, reason: result.reason };
}

export function detachDraftAttachment(target: ConversationDraftTarget, id: string): void {
  if (!validTarget(target) || typeof id !== "string" || id === "") return;
  detachAttachment(target.sessionId, id);
}

export function draftAttachments(target: ConversationDraftTarget): readonly ConversationDraftAttachment[] {
  if (!validTarget(target)) return NO_ATTACHMENTS;
  const refs = pendingAttachments(target.sessionId);
  if (refs.length === 0) return NO_ATTACHMENTS;
  let view = views.get(refs);
  if (!view) {
    view = Object.freeze(refs.map(toDraftAttachment));
    views.set(refs, view);
  }
  return view;
}

export function subscribeDraftAttachments(target: ConversationDraftTarget, listener: () => void): Unregister {
  if (!validTarget(target)) return () => {};
  return subscribePendingAttachments(target.sessionId, listener);
}

const NO_ATTACHMENTS: readonly ConversationDraftAttachment[] = Object.freeze([]);
