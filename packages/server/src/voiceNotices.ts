// Spoken notices for one person (`server.voice-notices`): the host keeps the
// clip, files the `reminder` row and alerts that person's devices. The package
// that speaks owns the words, the voice and the timing. Nothing here touches
// session history.
import { NOTIFICATION_SOUND_NAME, type NotificationActionOutcome, type NotificationRecord, type SessionProjection } from "@polyth/contracts";
import type { ServerVoiceNotices } from "@polyth/plugins";
import { validNoticeActions, type NotificationAccount, type NotificationStore, type RecipientDelivery } from "./notifications.ts";
import type { NotificationSounds } from "./notificationSounds.ts";

const NAMESPACE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ACTION_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HOUR = 3_600_000;
const EXPIRY_DEFAULT = 24 * HOUR;
const EXPIRY_MIN = 60_000;
const EXPIRY_MAX = 7 * 24 * HOUR;
const HANDLER_TIMEOUT_MS = 10_000;
const INTENT_MAX = 200;
const MESSAGE_MAX = 120;

export type NoticeActionHandler = Parameters<NonNullable<ServerVoiceNotices["onAction"]>>[1];
export type NoticeActionResult = { status: "done" | "answered" | "stale"; /** For `answered`: the action that decided it earlier. */ actionId?: string; message?: string; open?: NotificationActionOutcome["open"] };

/** A key's namespace: its prefix before the first `:`. */
const namespaceOf = (key: string): string => key.split(":", 1)[0] ?? "";

/** The package button handlers, one per namespace. The host never names a
 *  package: a notice's key prefix routes its presses. */
export function createNoticeActionHandlers(opts: {
  chat(sessionId: string): Promise<SessionProjection | undefined>;
  mayRead(account: NotificationAccount, chat: SessionProjection): boolean;
  projects(account: NotificationAccount): Promise<ReadonlySet<string>>;
}) {
  const handlers = new Map<string, NoticeActionHandler>();
  return {
    has: (key: string): boolean => handlers.has(namespaceOf(key)),
    register(namespace: string, handler: NoticeActionHandler): () => void {
      if (typeof namespace !== "string" || !NAMESPACE.test(namespace) || typeof handler !== "function") {
        throw Object.assign(new Error("invalid notice action namespace"), { code: "invalid-input" });
      }
      if (handlers.has(namespace)) throw Object.assign(new Error("notice actions already handled for this namespace"), { code: "invalid-input" });
      handlers.set(namespace, handler);
      return () => { if (handlers.get(namespace) === handler) handlers.delete(namespace); };
    },
    /** Runs the handler for the key's namespace; undefined when there is none.
     *  Throws on a handler error or after 10 s. */
    async run(account: NotificationAccount, notification: { id: string; key: string; projectId: string; sessionId: string }, actionId: string): Promise<NoticeActionResult | undefined> {
      const namespace = namespaceOf(notification.key);
      const handler = handlers.get(namespace);
      if (!handler) return undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        handler({
          account: { userId: account.userId, spaceId: account.spaceId },
          notification: {
            id: notification.id, key: notification.key,
            ...(notification.projectId ? { projectId: notification.projectId } : {}),
            ...(notification.sessionId ? { sessionId: notification.sessionId } : {}),
          },
          actionId,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("notice action timed out"), { code: "timeout" })), HANDLER_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      if (!result || (result.status !== "done" && result.status !== "answered" && result.status !== "stale")) {
        throw Object.assign(new Error("notice action returned an unknown status"), { code: "invalid-result" });
      }
      const message = typeof result.message === "string" && result.message ? result.message.slice(0, MESSAGE_MAX) : undefined;
      let open: NotificationActionOutcome["open"];
      const wanted = result.open;
      if (wanted && typeof wanted.projectId === "string" && (await opts.projects(account)).has(wanted.projectId)) {
        const chat = typeof wanted.sessionId === "string" && wanted.sessionId ? await opts.chat(wanted.sessionId) : undefined;
        const sessionId = chat && chat.spaceId === account.spaceId && chat.projectId === wanted.projectId && opts.mayRead(account, chat) ? chat.id : undefined;
        const intent = typeof wanted.intent === "string" && wanted.intent.length <= INTENT_MAX ? wanted.intent : undefined;
        open = {
          projectId: wanted.projectId,
          ...(sessionId ? { sessionId } : {}),
          packageId: namespace,
          ...(intent ? { intent } : {}),
        };
      }
      const decided = result.status === "answered" && typeof result.actionId === "string" && ACTION_ID.test(result.actionId) ? result.actionId : undefined;
      return { status: result.status, ...(decided ? { actionId: decided } : {}), ...(message ? { message } : {}), ...(open ? { open } : {}) };
    },
  };
}
export type NoticeActionHandlers = ReturnType<typeof createNoticeActionHandlers>;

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
  /** Button handlers; without it notices carry no buttons. */
  actions?: NoticeActionHandlers;
  /** The inbox and the live broadcast `resolve` stamps and tells through. */
  inbox?: Pick<NotificationStore, "list" | "act">;
  broadcast?(record: NotificationRecord, recipient: NotificationAccount): void;
  now?: () => number;
}): ServerVoiceNotices {
  const now = opts.now ?? Date.now;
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
      // Buttons and the body tap only when valid and something will answer them; never an error.
      const handled = opts.actions?.has(notice.key);
      const actions = handled ? validNoticeActions(notice.actions) : undefined;
      const noticeTap = handled && typeof notice.tap === "string" && ACTION_ID.test(notice.tap) ? notice.tap : undefined;
      const at = now();
      const wanted = Number.isFinite(notice.expiresAt) ? notice.expiresAt! : at + EXPIRY_DEFAULT;
      const actionsExpireAt = Math.floor(Math.min(at + EXPIRY_MAX, Math.max(at + EXPIRY_MIN, wanted)));
      // `sent` is left running: this resolves once the row is filed.
      await opts.deliver(recipient, {
        kind: "reminder", sessionId, projectId, key: notice.key,
        title: notice.title, body: notice.body, tag: `polyth-reminder-${notice.key}`,
      }, {
        ...(sound ? { sound } : {}),
        ...(actions ? { actions } : {}),
        ...(noticeTap ? { noticeTap } : {}),
        ...(actions || noticeTap ? { actionsExpireAt } : {}),
      });
    },
    async resolve(account, key, acted) {
      if (!opts.inbox || !opts.member(account) || typeof key !== "string" || !key) return;
      const recipient = { userId: account.userId, spaceId: account.spaceId };
      const message = typeof acted.message === "string" && acted.message ? acted.message.slice(0, MESSAGE_MAX) : undefined;
      // Only this recipient's own rows are listed, and `act` checks it again.
      for (const row of (await opts.inbox.list(recipient)).items) {
        if (row.key !== key || row.acted) continue;
        const stamped = await opts.inbox.act(recipient, row.id, { actionId: acted.actionId, at: now(), ...(message ? { message } : {}) });
        if (stamped) opts.broadcast?.(stamped, recipient);
      }
    },
    onAction(namespace: string, handler: NoticeActionHandler) {
      if (!opts.actions) throw Object.assign(new Error("notice actions are not available"), { code: "invalid-input" });
      return opts.actions.register(namespace, handler);
    },
  };
}
