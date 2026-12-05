// Spoken notices for one person (`server.voice-notices`): the host keeps the
// clip, files the `reminder` row and alerts that person's devices. The package
// that speaks owns the words, the voice and the timing. Nothing here touches
// session history.
import { NOTIFICATION_SOUND_NAME, type SessionProjection } from "@polyth/contracts";
import type { ServerVoiceNotices } from "@polyth/plugins";
import type { NotificationAccount, RecipientDelivery } from "./notifications.ts";
import type { NotificationSounds } from "./notificationSounds.ts";

export function createVoiceNotices(opts: {
  sounds: Pick<NotificationSounds, "prepareOneShot">;
  /** Tells that person's open apps to read their sounds again (ws.ts). */
  soundsChanged(account: NotificationAccount): void;
  /** The person exists and belongs to the Space. */
  member(account: NotificationAccount): boolean;
  /** Any chat's row by id, unchecked. */
  chat(sessionId: string): Promise<SessionProjection | undefined>;
  /** This person can open that chat. */
  mayRead(account: NotificationAccount, chat: SessionProjection): boolean;
  /** The ids of the Space's projects this person can open. */
  projects(account: NotificationAccount): Promise<ReadonlySet<string>>;
  deliver: RecipientDelivery;
}): ServerVoiceNotices {
  /** The ids a notice may carry: only what this person can open in this Space.
   *  Anything else (another Space's, gone, hidden) leaves the row without it. */
  const origin = async (account: NotificationAccount, from: { sessionId?: string; projectId?: string }) => {
    if (!from.sessionId && !from.projectId) return { sessionId: "", projectId: "" };
    const projects = await opts.projects(account);
    const chat = from.sessionId ? await opts.chat(from.sessionId) : undefined;
    if (chat && chat.spaceId === account.spaceId && projects.has(chat.projectId) && opts.mayRead(account, chat)) {
      return { sessionId: chat.id, projectId: chat.projectId };
    }
    return { sessionId: "", projectId: from.projectId && projects.has(from.projectId) ? from.projectId : "" };
  };

  return {
    prepare(account, clip) {
      const sound = opts.sounds.prepareOneShot(account, clip);
      opts.soundsChanged(account);
      return sound;
    },
    async deliver(account, notice) {
      if (!opts.member(account)) return;
      const recipient = { userId: account.userId, spaceId: account.spaceId };
      const { sessionId, projectId } = await origin(recipient, notice);
      const sound = notice.sound && NOTIFICATION_SOUND_NAME.test(notice.sound) ? notice.sound : undefined;
      // `sent` is left running: this resolves once the row is filed.
      await opts.deliver(recipient, {
        kind: "reminder", sessionId, projectId, key: notice.key,
        title: notice.title, body: notice.body, tag: `polyth-reminder-${notice.key}`,
      }, sound ? { sound } : undefined);
    },
  };
}
