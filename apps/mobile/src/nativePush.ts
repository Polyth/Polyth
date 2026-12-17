import { Capacitor, registerPlugin } from "@capacitor/core";
import { OPAQUE_NATIVE_PUSH_ID, parseNativePushOpenClaim, parseNativePushOpen, type NativePushOpen } from "./nativePushPayload.ts";

/** Values which may cross the WebView bridge. The page carries the device's
 * APNs or FCM token to its own server over Polyth Link; that server sends
 * through Polyth's push service. The private content key stays native. The
 * account id is a binding input from the currently authenticated connection;
 * native obtains Link identities and the server independently verifies it. */
type NativePushState = "unavailable" | "disabled" | "enabling" | "enabled" | "denied" | "failed";

export interface NativePushStatus {
  state: NativePushState;
  reason?: "firebase-not-configured" | "permission-denied" | "relay-not-configured" | "registration-failed";
  subscriptionId?: string;
  /** The current registration, re-sent on foreground so a rotated APNs/FCM
   *  token reaches the server. */
  registration?: NativePushClaim;
}

export interface NativePushEnableInput {
  /** Obtained from the currently authenticated connection; server re-derives authority. */
  accountId: string;
}

/** The device's APNs token (with its environment) or FCM token, filed under a device-made id. */
export interface NativePushClaim {
  subscriptionId: string;
  providerToken: string;
  /** Absent means iOS. */
  platform?: "android";
  environment?: "sandbox" | "production";
  /** Public half of the sealed-content key (docs/mobile/native-push-content.md).
   * The private half stays in native secure storage and never reaches JS. */
  contentKey?: NativePushContentKey;
}

export interface NativePushContentKey {
  p256dh: string;
  auth: string;
}

export { parseNativePushOpenClaim, parseNativePushOpen, parseNativePushOpenId, type NativePushOpen } from "./nativePushPayload.ts";

/** Raised on `window` by the native app when a tapped notification belongs to
 * the server whose page is on screen (iOS `offerToLivePage`, Android
 * `offerPendingOpenToLivePage`). It carries nothing: the page claims the id. */
export const NATIVE_PUSH_OPEN_EVENT = "polythNativePushOpen";

/** One voice cue to keep on the phone. `name` is a `NOTIFICATION_SOUND_NAME`
 * (contracts); native validates it again before touching a file. */
export interface NativeNotificationSound {
  name: string;
  /** Android: the cue's channel interrupts, like the attention channel. */
  attention: boolean;
  /** Android: the cue's channel name, as system settings shows it. */
  label: string;
  /** Base64 WAV, only for a name the phone does not have yet. */
  data?: string;
  /** A one-off clip (a spoken reminder). Android keeps the file without a
   *  channel of its own and plays it itself; iOS treats it like any clip. */
  oneShot?: boolean;
}

export interface NativeNotificationSounds {
  /** False outside the native app and in an app build without voice cues. */
  supported: boolean;
  /** Installed cue names. */
  sounds: string[];
}

interface NativePushPlugin {
  getStatus(): Promise<NativePushStatus>;
  enable(options: NativePushEnableInput): Promise<NativePushClaim>;
  disable(options: Pick<NativePushEnableInput, "accountId">): Promise<{ ok: boolean }>;
  consumePendingOpen(): Promise<Partial<NativePushOpen>>;
  claimPendingOpen(options: Pick<NativePushEnableInput, "accountId">): Promise<{ notificationId?: unknown; actionId?: unknown }>;
  settlePendingOpen(options: { notificationId: string }): Promise<void>;
  setForeground(options: Pick<NativePushEnableInput, "accountId"> & { active: boolean }): Promise<void>;
  getSounds(): Promise<NativeNotificationSounds>;
  setSounds(options: { sounds: NativeNotificationSound[] }): Promise<{ sounds: string[] }>;
}

const NativePush = registerPlugin<NativePushPlugin>("PolythPush");
const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9_-]{22}$/u;
const P256DH = /^[A-Za-z0-9_-]{87}$/u;
const AUTH_SECRET = /^[A-Za-z0-9_-]{22}$/u;
const PROVIDER_TOKEN = /^[0-9a-f]{64,512}$/u;
const FCM_TOKEN = /^[!-~]{10,4096}$/u;

function decodeBase64Url(value: string): Uint8Array | undefined {
  try {
    const raw = atob(value.replace(/-/gu, "+").replace(/_/gu, "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
    return Uint8Array.from(raw, (char) => char.charCodeAt(0));
  } catch { return undefined; }
}

function validContentKey(value: unknown): value is NativePushContentKey {
  if (!value || typeof value !== "object") return false;
  const { p256dh, auth } = value as Record<string, unknown>;
  if (typeof p256dh !== "string" || typeof auth !== "string" || !P256DH.test(p256dh) || !AUTH_SECRET.test(auth)) return false;
  const point = decodeBase64Url(p256dh);
  return point?.length === 65 && point[0] === 0x04 && decodeBase64Url(auth)?.length === 16;
}

function assertOpaque(value: string, name: string): void {
  if (!OPAQUE_NATIVE_PUSH_ID.test(value)) throw new Error(`Invalid native push ${name}.`);
}

/** The registration in `value`, or undefined. An invalid content key is
 *  dropped, not fatal: push still works and shows the generic text. */
export function parseNativePushClaim(value: unknown): NativePushClaim | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { subscriptionId, providerToken, platform, environment, contentKey } = value as Record<string, unknown>;
  if (typeof subscriptionId !== "string" || !SUBSCRIPTION_ID.test(subscriptionId) || typeof providerToken !== "string") return undefined;
  const key = validContentKey(contentKey) ? { contentKey: { p256dh: contentKey.p256dh, auth: contentKey.auth } } : {};
  if (platform === "android") return FCM_TOKEN.test(providerToken) ? { subscriptionId, providerToken, platform, ...key } : undefined;
  if (platform !== undefined || !PROVIDER_TOKEN.test(providerToken) || (environment !== "sandbox" && environment !== "production")) return undefined;
  return { subscriptionId, providerToken, environment, ...key };
}

function assertClaim(value: unknown): NativePushClaim {
  const claim = parseNativePushClaim(value);
  if (!claim) throw new Error("Native push registration returned an invalid token.");
  return claim;
}

/** Native push only replaces the local projection when the native controller
 * says this exact active trusted connection/account has a claimed mapping. */
let nativeProjectionEnabled = false;

export function nativePushLocalProjectionEnabled(): boolean {
  return nativeProjectionEnabled;
}

/** Only authenticated web orchestration may confirm that native and server
 * subscription IDs match. A native mapping by itself never suppresses the
 * local fallback notification path. */
export function setNativePushAuthoritativeProjection(enabled: boolean): void {
  nativeProjectionEnabled = enabled;
}

export function nativePushAvailable(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("PolythPush");
}

export async function refreshNativePushStatus(): Promise<NativePushStatus> {
  if (!nativePushAvailable()) {
    nativeProjectionEnabled = false;
    return { state: "unavailable" };
  }
  const raw = await NativePush.getStatus();
  // Native state is only half of the authorization decision. Clear any prior
  // projection until the authenticated server confirms the same subscription.
  nativeProjectionEnabled = false;
  const registration = parseNativePushClaim(raw);
  // The registration (token, environment, content key) travels only inside
  // `registration`, which the foreground re-send hands to the server whole.
  const { providerToken: _token, environment: _environment, platform: _platform, contentKey: _contentKey, ...status } = raw as NativePushStatus & { providerToken?: unknown; environment?: unknown; platform?: unknown; contentKey?: unknown };
  return registration && status.state === "enabled" ? { ...status, registration } : status;
}

export async function enableNativePush(input: NativePushEnableInput): Promise<NativePushClaim> {
  assertOpaque(input.accountId, "account id");
  const claim = assertClaim(await NativePush.enable(input));
  nativeProjectionEnabled = false; // only a successful server claim enables projection.
  return claim;
}

export async function disableNativePush(input: Pick<NativePushEnableInput, "accountId">): Promise<void> {
  assertOpaque(input.accountId, "account id");
  await NativePush.disable(input);
  nativeProjectionEnabled = false;
}

export async function consumeNativePushOpen(): Promise<NativePushOpen | undefined> {
  if (!nativePushAvailable()) return undefined;
  return parseNativePushOpen(await NativePush.consumePendingOpen());
}

/** A workspace page takes the tap meant for its own server and account
 * without leaving for the hub. Native hands out only the notification id, and
 * only to the exact active proxy of the tap's connection; anything else gets
 * `undefined` and the tap stays for the hub. The tap stays stored until
 * `settleNativePushOpen`, so a page loaded again in between can claim it once more. */
export async function claimNativePushOpen(input: Pick<NativePushEnableInput, "accountId">): Promise<string | undefined> {
  return (await claimNativePushOpenTarget(input))?.notificationId;
}

/** Like `claimNativePushOpen`, with the notification button that was pressed (`actionId`), if one was. */
export async function claimNativePushOpenTarget(input: Pick<NativePushEnableInput, "accountId">): Promise<{ notificationId: string; actionId?: string } | undefined> {
  if (!nativePushAvailable()) return undefined;
  assertOpaque(input.accountId, "account id");
  return parseNativePushOpenClaim(await NativePush.claimPendingOpen(input));
}

/** The page is done with the tap it claimed: its chat is open, or the tap was given up. */
export async function settleNativePushOpen(notificationId: string): Promise<void> {
  if (!nativePushAvailable()) return;
  await NativePush.settlePendingOpen({ notificationId });
}

export async function setNativePushForeground(
  input: Pick<NativePushEnableInput, "accountId"> & { active: boolean },
): Promise<void> {
  if (!nativePushAvailable()) return;
  assertOpaque(input.accountId, "account id");
  await NativePush.setForeground(input);
}

function soundNames(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((name): name is string => typeof name === "string") : [];
}

export async function getNativeNotificationSounds(): Promise<NativeNotificationSounds> {
  if (!nativePushAvailable()) return { supported: false, sounds: [] };
  try {
    const result = await NativePush.getSounds();
    return { supported: result.supported === true, sounds: soundNames(result.sounds) };
  } catch (error) {
    // An installed app older than the page has no such method.
    if ((error as { code?: unknown } | null)?.code === "UNIMPLEMENTED") return { supported: false, sounds: [] };
    throw error;
  }
}

/** Replaces the phone's cues with exactly `sounds`; returns the installed names. */
export async function setNativeNotificationSounds(sounds: NativeNotificationSound[]): Promise<string[]> {
  if (!nativePushAvailable()) return [];
  return soundNames((await NativePush.setSounds({ sounds })).sounds);
}
