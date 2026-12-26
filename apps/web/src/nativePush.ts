import type { NotificationRecord } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { activeBrowserAccountId } from "./accountStorage.ts";
import { hydrateClientRecord, writeClientPreference } from "./clientPersistence.ts";
import { focusSession, preloadSessionOpen } from "./init.ts";
import { openNotificationRecord } from "./notificationTarget.ts";
import { liveNoticeTap, performNoticeAction } from "./noticeActions.ts";
import { formatAppUrl } from "./router.ts";
import { getSpacesState, switchSpace } from "./spaces.ts";
import { clientAccountPersistenceScope } from "./reliabilityContext.ts";
import {
  NATIVE_PUSH_OPEN_EVENT,
  NativePushController,
  claimNativePushOpen,
  claimNativePushOpenTarget,
  disableNativePush,
  enableNativePush,
  nativePushAvailable,
  nativePushLocalProjectionEnabled,
  refreshNativePushStatus,
  setNativePushAuthoritativeProjection,
  setNativePushForeground,
  settleNativePushOpen,
  type NativePushStatus,
} from "@polyth/mobile/native";
import {
  NATIVE_PUSH_HEAD_START_MS,
  landedNativePushAction,
  landedNativePushOpen,
  type NativePushTap,
  nativePushTaps,
  offerNativePushBootTarget,
  openNativePushTarget,
  withoutNativePushOpen,
} from "./nativePushOpen.ts";
import { syncNotificationSounds } from "./notificationSoundSync.ts";

const json = (method: string, body?: Record<string, unknown>): RequestInit => ({
  method,
  credentials: "include",
  headers: body ? { "content-type": "application/json" } : undefined,
  ...(body ? { body: JSON.stringify(body) } : {}),
});

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const value = await response.json().catch(() => ({})) as T & { error?: unknown };
  if (!response.ok) throw new Error(typeof value.error === "string" ? value.error : `HTTP ${response.status}`);
  return value;
}

/** `init` naming one Space of this server (`X-Polyth-Space`); without one the
 *  request goes to the Space open on this page. The server checks the
 *  person's membership of the named Space, as for every request. */
const inSpace = (spaceId: string | undefined, init: RequestInit): RequestInit => spaceId
  ? { ...init, headers: { ...(init.headers as Record<string, string> | undefined), "x-polyth-space": spaceId } }
  : init;

/** The person's other Spaces on this server: every one but the open Space.
 *  Spaces joined on other servers are not among them: their notices land in
 *  the person's own inbox here (`joinedSpace`). */
async function otherSpaceIds(): Promise<string[]> {
  const spaces = await api.spaces();
  return (Array.isArray(spaces.spaces) ? spaces.spaces : [])
    .map((space) => space.id)
    .filter((id) => typeof id === "string" && id !== spaces.activeSpaceId);
}

/** Does `send` in each of the person's other Spaces here, every one tried. */
async function inEveryOtherSpace(send: (spaceId: string) => Promise<unknown>): Promise<void> {
  const ids = await otherSpaceIds().catch((): string[] => []);
  await Promise.allSettled(ids.map((id) => send(id)));
}

function controller() {
  return new NativePushController(
    {
      status: refreshNativePushStatus,
      enable: enableNativePush,
      disable: disableNativePush,
      setForeground: setNativePushForeground,
    },
    {
      status: () => request<{ enabled: boolean; subscribed: boolean; subscriptionId?: string }>("/api/native-push", json("GET")),
      // The device's APNs or FCM token, over the Polyth Link connection this
      // page uses; this server sends through Polyth's push service.
      //
      // A registration belongs to one Space, and the server pushes a Space's
      // notices only to devices registered in it. The phone shows one Space at
      // a time but its person belongs to every Space they joined here, so the
      // same registration goes to each of them too: a chat in another Space
      // reaches the phone without that Space ever being opened on it. Each
      // Space checks membership and the device's grant itself. The claim is
      // repeated on every return to the foreground, so a Space joined later
      // is covered from the next one.
      claim: async (claim) => {
        const result = await request<{ subscriptionId: string }>("/api/native-push", json("POST", { ...claim }));
        void inEveryOtherSpace((spaceId) => request("/api/native-push", inSpace(spaceId, json("POST", { ...claim }))));
        return result;
      },
      // Turning push off on this phone silences every Space, not the open one.
      unregister: async () => {
        await request<{ ok: boolean }>("/api/native-push", json("DELETE"));
        await inEveryOtherSpace((spaceId) => request("/api/native-push", inSpace(spaceId, json("DELETE"))));
      },
    },
  );
}

async function authoritativeStatus(read: () => Promise<NativePushStatus> = () => controller().status()): Promise<NativePushStatus> {
  try {
    const status = await read();
    setNativePushAuthoritativeProjection(status.state === "enabled");
    return status;
  } catch (error) {
    setNativePushAuthoritativeProjection(false);
    throw error;
  }
}

export function nativePushSettingsAvailable(): boolean {
  return nativePushAvailable();
}

export async function nativePushSettingsStatus(): Promise<NativePushStatus> {
  return await authoritativeStatus();
}

/** Point-of-use flow: native permission/registration → authenticated server
 * claim. A UI toggle becomes enabled only after both halves succeed. */
export async function enableNativePushForCurrentAccount(): Promise<NativePushStatus> {
  try {
    const result = await controller().enable({ accountId: activeBrowserAccountId() });
    setNativePushAuthoritativeProjection(result.status.state === "enabled");
    void syncNotificationSounds();
    return result.status;
  } catch (error) {
    setNativePushAuthoritativeProjection(false);
    throw error;
  }
}

/** Per connection + account: push was on here once, or the user turned it off
 * in Settings. From then on only Settings changes it. */
const SETTLED_KIND = "native-push-settled";

/** After the app connects to a server, ask the OS once and register, so push
 * needs no visit to Settings. A refused prompt is the OS's to remember: later
 * launches see "denied" and never ask again. */
export async function autoEnableNativePush(): Promise<void> {
  if (!nativePushAvailable()) return;
  const scope = clientAccountPersistenceScope();
  if (await hydrateClientRecord(SETTLED_KIND, scope) !== null) return;
  let status = await authoritativeStatus();
  if (status.state === "disabled") status = await enableNativePushForCurrentAccount();
  if (status.state === "enabled") writeClientPreference(SETTLED_KIND, scope, "on");
}

export async function disableNativePushForCurrentAccount(): Promise<NativePushStatus> {
  writeClientPreference(SETTLED_KIND, clientAccountPersistenceScope(), "off");
  try {
    const status = await controller().disable({ accountId: activeBrowserAccountId() });
    setNativePushAuthoritativeProjection(status.state === "enabled");
    return status;
  } catch (error) {
    setNativePushAuthoritativeProjection(false);
    throw error;
  }
}

/** Called after authenticated account restoration and foreground changes. */
export async function reconcileNativePushForeground(active: boolean): Promise<void> {
  if (!nativePushAvailable()) return;
  const current = activeBrowserAccountId();
  // Leaving the foreground does not end the registration: the server keeps
  // pushing to this phone. The native side answers "disabled" for a page that
  // is not its foreground account, so reading the status here switched the
  // page's own local notifications back on, and a task that ended before iOS
  // suspended the page was announced twice (the push and a local copy).
  if (!active) {
    await controller().setForeground({ accountId: current }, false);
    return;
  }
  // Status must be refreshed after the native foreground mapping is set;
  // after a process restart the initial status is deliberately disabled.
  await authoritativeStatus(() => controller().resumeForeground({ accountId: current }));
  void syncNotificationSounds();
}

// Read while this module loads, before boot restoration rewrites the address
// (see `landedNativePushOpen`).
let landedOpen = typeof location === "undefined" ? undefined : landedNativePushOpen(location.search);
let landedAction = typeof location === "undefined" ? undefined : landedNativePushAction(location.search);

/** The native app's pending tap for this page. An app build without the
 *  target-returning claim hands out the id alone: no button, a plain open. */
async function claimTap(): Promise<NativePushTap | undefined> {
  const input = { accountId: activeBrowserAccountId() };
  if (typeof claimNativePushOpenTarget !== "function") {
    const notificationId = await claimNativePushOpen({ accountId: activeBrowserAccountId() }).catch(() => undefined);
    return notificationId ? { notificationId } : undefined;
  }
  return await claimNativePushOpenTarget(input).catch(() => undefined);
}

function clearNativePushOpen(): void {
  const clean = withoutNativePushOpen(location.href);
  if (clean !== undefined) history.replaceState(history.state, "", clean);
}

type InboxRow = Pick<NotificationRecord, "sessionId" | "projectId" | "joinedSpace" | "settings" | "origin" | "noticeTap" | "actionsExpireAt" | "acted"> & {
  /** The Space of this server whose inbox holds the row, when it is not the
   *  Space open on this page. */
  spaceId?: string;
};
type InboxRecord = InboxRow | "gone" | "unreachable";

/** The row's chat opens in the Space on screen, without a switch. */
const opensHere = (row: InboxRecord): row is InboxRow =>
  typeof row === "object" && !row.spaceId && !row.joinedSpace && !row.settings;

/** The signed-in account's own inbox row in one Space (the open one without
 *  `spaceId`). */
async function inboxRecordIn(id: string, spaceId?: string): Promise<InboxRecord> {
  let response: Response;
  try {
    response = await fetch(`/api/notifications/${encodeURIComponent(id)}`, inSpace(spaceId, json("GET")));
  } catch {
    return "unreachable"; // transient connectivity: create no trust
  }
  if (!response.ok) return response.status >= 400 && response.status < 500 ? "gone" : "unreachable";
  const record = await response.json().catch(() => undefined) as Partial<NotificationRecord> | undefined;
  if (!record || typeof record.id !== "string" || record.id.toLowerCase() !== id
    || typeof record.sessionId !== "string" || typeof record.projectId !== "string") return "gone";
  return {
    sessionId: record.sessionId,
    projectId: record.projectId,
    ...(record.joinedSpace ? { joinedSpace: record.joinedSpace } : {}),
    ...(record.settings ? { settings: record.settings } : {}),
    ...(record.origin ? { origin: record.origin } : {}),
    ...(typeof record.noticeTap === "string" ? { noticeTap: record.noticeTap } : {}),
    ...(typeof record.actionsExpireAt === "number" ? { actionsExpireAt: record.actionsExpireAt } : {}),
    ...(record.acted ? { acted: record.acted } : {}),
    ...(spaceId ? { spaceId } : {}),
  };
}

/** The signed-in account's own inbox row for a tapped notification.
 *
 *  A notice is kept in the inbox of the Space its chat belongs to, and the
 *  phone may show another of the person's Spaces when it is tapped. A row the
 *  open Space does not have is looked for in the person's other Spaces here;
 *  the tap then moves the phone into the Space that has it. */
async function inboxRecord(id: string): Promise<InboxRecord> {
  const here = await inboxRecordIn(id);
  if (here !== "gone") return here;
  let others: string[];
  try {
    others = await otherSpaceIds();
  } catch {
    return "unreachable";
  }
  const found = await Promise.all(others.map((spaceId) => inboxRecordIn(id, spaceId)));
  return found.find((row) => typeof row === "object") ?? (found.includes("unreachable") ? "unreachable" : "gone");
}

async function registrationConfirmed(): Promise<boolean> {
  // Confirmed earlier in this page's life (at boot, or on the last return to
  // the foreground): a tap for the page on screen needs no second round trip.
  if (nativePushLocalProjectionEnabled()) return true;
  let state = (await authoritativeStatus()).state;
  // The native side answers "disabled" until this page is its foreground
  // account; boot sets that, and a failure there would drop the tap.
  if (state === "disabled") {
    await reconcileNativePushForeground(true).catch(() => undefined);
    state = (await authoritativeStatus()).state;
  }
  return state === "enabled" && nativePushLocalProjectionEnabled();
}

/** The first inbox read of a tap, started before boot restoration so the
 *  launch lands on the tapped chat (`startNativePushOpen`). */
let earlyRecord: { id: string; record: Promise<InboxRecord> } | undefined;

const taps = nativePushTaps({
  claim: async () => nativePushAvailable() ? await claimTap() : undefined,
  // The provider UUID selects only an account-scoped canonical record, never a session directly.
  open: async (notificationId, actionId) => {
    // A pressed button acts on the notice itself (it opens what the outcome
    // names), so the plain open and its inbox read are not made as well.
    if (actionId) {
      earlyRecord = undefined;
      await performNoticeAction(notificationId, actionId);
      return "opened";
    }
    let early = earlyRecord?.id === notificationId ? earlyRecord.record : undefined;
    earlyRecord = undefined;
    return await openNativePushTarget(notificationId, {
      registered: registrationConfirmed,
      record: (id) => {
        const read = early ?? inboxRecord(id);
        early = undefined;
        return read;
      },
      // A row of another Space of this server moves the phone into that Space
      // and onto the chat; a notice from a Space joined on another server or
      // about this server goes where the inbox would take it. The chat
      // already on screen is not opened a second time.
      open: async (row) => {
        const tap = liveNoticeTap(row);
        // First into its own Space: another one does not know this notice.
        const elsewhere = row.spaceId && row.spaceId !== getSpacesState().activeSpaceId ? row.spaceId : undefined;
        if (elsewhere) await switchSpace(elsewhere, formatAppUrl(row.projectId, row.sessionId));
        if (tap && (!elsewhere || getSpacesState().activeSpaceId === elsewhere)) await performNoticeAction(notificationId, tap);
        else if (!elsewhere) await openNotificationRecord(row, (sessionId) => focusSession(sessionId));
      },
      markRead: async (id, row) => { await request("/api/notifications/read", inSpace(row.spaceId, json("POST", { ids: [id] }))); },
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  },
  settle: (notificationId) => settleNativePushOpen(notificationId),
});

/** Called once the account is known, before the launch restores anything.
 *
 *  A page that is loaded again while a tap for it is pending (its process was
 *  ended in the background, or the connection was rebuilt) finds that tap
 *  here. It is claimed before the other launch reads: the native side waits
 *  only a few seconds for a claim before it sends the tap through the hub. */
export async function claimNativePushOpenAtBoot(): Promise<void> {
  if (landedOpen || !nativePushAvailable()) return;
  const tap = await claimTap();
  landedOpen = tap?.notificationId;
  landedAction = tap?.actionId;
}

/** This launch landed with a tapped notification (in its address, or claimed
 *  at boot): its first screen is that notice's chat, which only a confirmed
 *  registration may look up. A launch without one has nothing to wait for. */
export function nativePushOpenLanded(): boolean {
  return landedOpen !== undefined;
}

/** The inbox row of the tap this launch landed with, read once. Only with this
 *  device's registration already confirmed: the inbox is never read on the
 *  word of a landing address alone. The launch lands on the row's chat
 *  instead of the remembered one, and that chat's own reads start the moment
 *  the row names it, not when boot restoration gets to it. */
function tappedRecord(): Promise<InboxRecord> | undefined {
  const id = landedOpen;
  if (!id || !nativePushAvailable() || !nativePushLocalProjectionEnabled()) return undefined;
  if (earlyRecord?.id === id) return earlyRecord.record;
  const record = inboxRecord(id);
  earlyRecord = { id, record };
  // Boot restoration lands only on a chat of the Space it restores; a row of
  // another Space is opened after hydration, with the switch.
  offerNativePushBootTarget(record.then((row) => opensHere(row) ? row.sessionId : undefined));
  void record.then((row) => { if (opensHere(row)) preloadSessionOpen(row.sessionId); });
  return record;
}

/** Called right before boot restoration: a tap claimed for a page that was
 *  loaded again has its inbox row read while the launch loads. */
export function startNativePushOpen(): void {
  tappedRecord();
}

/** Called with the registration confirmed, before the launch starts its own
 *  reads. The phone's page has six connections to its server and the launch
 *  fills them several times over; asked for behind those reads, the tapped
 *  chat waited three or four round trips for a connection. So the launch
 *  gives the inbox row a short head start, and the chat's record and newest
 *  window are in line ahead of everything else. A row slower than the head
 *  start changes nothing: the launch goes on and the chat follows it. */
export async function headStartNativePushOpen(
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  const record = tappedRecord();
  if (record) await Promise.race([record.catch(() => undefined), wait(NATIVE_PUSH_HEAD_START_MS)]);
}

let listening = false;

/** Run after authenticated project/session restoration. From here on a tap
 *  for this page's own server reaches it where it is: the native app raises
 *  `NATIVE_PUSH_OPEN_EVENT` instead of replacing the page with the hub. */
export async function openPendingNativePushAfterHydration(): Promise<void> {
  const notificationId = landedOpen;
  const actionId = landedAction;
  landedOpen = undefined;
  landedAction = undefined;
  if (typeof location !== "undefined") clearNativePushOpen();
  if (!nativePushAvailable()) return;
  if (!listening) {
    listening = true;
    window.addEventListener(NATIVE_PUSH_OPEN_EVENT, () => { void taps.take(); });
  }
  if (notificationId) await taps.open(notificationId, actionId);
  // A tap that arrived while this page was loading raised its event before
  // anything listened.
  await taps.take();
}
