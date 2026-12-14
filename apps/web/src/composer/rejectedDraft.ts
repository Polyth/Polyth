// The whole draft a send carried, so a rejected send can give back more than
// the sentence: the `@Title` chips (as refs) and the files already uploaded
// (as refs; they are never uploaded again).
import type { AttachmentRef } from "@polyth/contracts";
import { collapseChatMentions, liveChatMentions, mergeChatMentions, sameChatMentionRef, type ChatMentionRef } from "./chatMentionDraft.ts";

export type SentDraft = {
  /** What the input showed: `@Title` for a chat mention, not its link token. */
  text: string;
  mentions: ChatMentionRef[];
  attachments: AttachmentRef[];
};

/** `shown` is the input's own text; without it (a recalled or overriding
 *  prompt) the expanded `sent` text is collapsed back to chips. */
export function captureSentDraft(input: {
  sent: string;
  shown?: string;
  mentions: readonly ChatMentionRef[];
  attachments: readonly AttachmentRef[];
}): SentDraft {
  const attachments = [...input.attachments];
  if (input.shown !== undefined) {
    return { text: input.shown, mentions: liveChatMentions(input.shown, input.mentions), attachments };
  }
  const collapsed = collapseChatMentions(input.sent);
  const known = [...collapsed.refs, ...input.mentions];
  return { text: collapsed.text, mentions: liveChatMentions(collapsed.text, known), attachments };
}

/** What to put back, or null when the input is no longer empty. Refs the
 *  draft already holds are not added twice. */
export function planDraftRestore(
  sent: SentDraft,
  current: { inputText: string; mentions: readonly ChatMentionRef[] },
): { text: string; mentions: ChatMentionRef[]; attachments: AttachmentRef[] } | null {
  if (current.inputText !== "") return null;
  const missing = sent.mentions.filter((ref) => !current.mentions.some((held) => sameChatMentionRef(held, ref)));
  return { text: sent.text, mentions: mergeChatMentions(current.mentions, missing), attachments: sent.attachments };
}
