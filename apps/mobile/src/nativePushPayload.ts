/** DOM-free validation for the only native-push routing data that reaches JS. */
export interface NativePushOpen {
  connectionId: string;
  accountId: string;
  notificationId: string;
  /** The notification button that was pressed, when one opened Polyth. */
  actionId?: string;
}

/** The notification action ids the host issues (packages/contracts NotificationAction.id). */
export const NATIVE_PUSH_ACTION_ID = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const parseActionId = (value: unknown): string | undefined =>
  typeof value === "string" && NATIVE_PUSH_ACTION_ID.test(value) ? value : undefined;

export const OPAQUE_NATIVE_PUSH_ID = /^[A-Za-z0-9._:-]{1,160}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/** The id a workspace page claims in place: nothing but the canonical UUID. */
export function parseNativePushOpenId(value: { notificationId?: unknown } | null | undefined): string | undefined {
  const id = value?.notificationId;
  return typeof id === "string" && UUID.test(id) ? id.toLowerCase() : undefined;
}

/** The claimed id together with the pressed button, if any (an invalid action id is dropped, not the open). */
export function parseNativePushOpenClaim(value: { notificationId?: unknown; actionId?: unknown } | null | undefined): { notificationId: string; actionId?: string } | undefined {
  const notificationId = parseNativePushOpenId(value);
  if (!notificationId) return undefined;
  const actionId = parseActionId(value?.actionId);
  return { notificationId, ...(actionId ? { actionId } : {}) };
}

export function parseNativePushOpen(value: Partial<NativePushOpen>): NativePushOpen | undefined {
  if (!value || !OPAQUE_NATIVE_PUSH_ID.test(value.connectionId ?? "") || !OPAQUE_NATIVE_PUSH_ID.test(value.accountId ?? "")
    || !UUID.test(value.notificationId ?? "")) return undefined;
  return {
    connectionId: value.connectionId!,
    accountId: value.accountId!,
    notificationId: value.notificationId!.toLowerCase(),
    ...(parseActionId(value.actionId) ? { actionId: value.actionId } : {}),
  };
}
