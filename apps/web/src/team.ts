// The people of the open Space as the navigator shows them: who they are,
// the direct chat the reader shares with each, and the people a chat not yet
// started is addressed to. Chats that belong to no project live in the Space's
// people room (`Project.people`); the server creates it with the first one.
// Nothing here says who is online: the only activity shown is a chat the
// reader can already open.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { Project, SessionProjection } from "@polyth/contracts";
import { accountState } from "./accounts.ts";
import { activeBrowserAccountId } from "./accountStorage.ts";
import {
  conversationOperationId,
  conversationPeople,
  createConversation,
  forgetConversationOperation,
  type SpacePersonChoice,
} from "./conversations.ts";
import { ensureSessionsListed, openSession, refreshProjects } from "./init.ts";
import {
  readNavigatorState,
  subscribeNavigatorStateHydrated,
  TEAM_SHOW_DISABLED_KEY,
  writeNavigatorState,
} from "./navigatorState.ts";
import { assignPersonTones, personToneOf } from "./personIdentity.ts";
import { loadCurrentSpaceAccess } from "./spaceAccess.ts";
import { selfInOpenSpace, subscribeSpaces } from "./spaces.ts";
import { getState, onFreshSessionStart, subscribeStore, useStore, workspaceProjectId } from "./store.ts";

export interface TeamPerson extends SpacePersonChoice {
  /** `data-person-tone`, the same wherever the navigator names this person. */
  tone: number;
}

interface TeamState {
  /** Everyone else in the open Space, by name. Empty while alone or unread. */
  people: readonly TeamPerson[];
  /** The reader, as this Space's server names them. */
  selfId: string;
}

const EMPTY: TeamState = { people: [], selfId: "" };
let team: TeamState = EMPTY;
let teamRead: Promise<void> | null = null;
let teamReadAt = 0;
const teamListeners = new Set<() => void>();
/** Members change rarely; a mounted navigator re-reads this often at most. */
const TEAM_FRESH_MS = 60_000;

const samePeople = (a: readonly TeamPerson[], b: readonly TeamPerson[]): boolean =>
  a.length === b.length && a.every((person, index) =>
    person.userId === b[index]!.userId && person.name === b[index]!.name && person.tone === b[index]!.tone
    && person.disabled === b[index]!.disabled);

function publishTeam(next: TeamState): void {
  if (next.selfId === team.selfId && samePeople(next.people, team.people)) return;
  team = next;
  for (const listener of teamListeners) listener();
}

/** Reads the Space's people. A failed read keeps what was known: a section
 *  that blinks out on a dropped request is worse than a minute-old list. */
export function refreshTeam(force = false): Promise<void> {
  if (teamRead) return teamRead;
  if (!force && teamReadAt > 0 && Date.now() - teamReadAt < TEAM_FRESH_MS) return Promise.resolve();
  teamRead = Promise.all([loadCurrentSpaceAccess(), accountState().catch(() => null)])
    .then(([access, accounts]) => {
      teamReadAt = Date.now();
      const local = activeBrowserAccountId() || accounts?.currentAccountId || "";
      const selfId = selfInOpenSpace(local);
      const others = access ? conversationPeople(access.members, accounts?.accounts ?? [], selfId) : [];
      const tones = assignPersonTones([selfId, ...others.map((person) => person.userId)]);
      publishTeam({
        selfId,
        people: others.map((person) => ({ ...person, tone: personToneOf(tones, person.userId) ?? 0 })),
      });
    })
    .catch(() => { /* keep the last known people */ })
    .finally(() => { teamRead = null; });
  return teamRead;
}

let spacesWatched = false;
function watchSpaces(): void {
  if (spacesWatched) return;
  spacesWatched = true;
  // Another Space has other people, and none of this one's.
  subscribeSpaces(() => {
    teamReadAt = 0;
    publishTeam(EMPTY);
    clearNewChatPeople();
    void refreshTeam(true);
  });
}

function subscribeTeam(listener: () => void): () => void {
  teamListeners.add(listener);
  return () => { teamListeners.delete(listener); };
}

/** The other people of the open Space; empty for someone alone in it, which
 *  is also the rule for showing nothing about people at all. People whose
 *  account is disabled are here too (`disabled`), so their old chats keep
 *  their names; surfaces that list or address people filter them. */
export function useTeam(): TeamState {
  const state = useSyncExternalStore(subscribeTeam, () => team, () => EMPTY);
  useEffect(() => {
    watchSpaces();
    void refreshTeam();
  }, []);
  return state;
}

/** The reader's id in the open Space, once the people are read. */
export const teamSelfId = (): string => team.selfId;

export const teamPerson = (userId: string): TeamPerson | undefined =>
  team.people.find((person) => person.userId === userId);

/** A person's first name, for a line that names several people. */
export const firstNameOf = (name: string): string => name.trim().split(/\s+/)[0] || name;

// ---------------------------------------------------------------- people room

export const peopleRoomOf = (projects: readonly Project[]): Project | undefined =>
  projects.find((project) => project.people === true);

export const isPeopleRoom = (project: Pick<Project, "people"> | null | undefined): boolean =>
  project?.people === true;

/** The other person of a direct chat, as `selfId` reads it. */
export function directPartner(
  session: Pick<SessionProjection, "directPeople"> | null | undefined,
  selfId: string,
): string | undefined {
  const pair = session?.directPeople;
  if (!pair || pair.length !== 2 || !selfId) return undefined;
  if (pair[0] === selfId) return pair[1];
  if (pair[1] === selfId) return pair[0];
  return undefined;
}

/** The reader's direct chats by the other person. An archived one still
 *  counts: it is the pair's chat, and writing to them goes there. */
export function directChatsByPerson(
  sessions: readonly SessionProjection[],
  roomId: string | undefined,
  selfId: string,
): Map<string, SessionProjection> {
  const chats = new Map<string, SessionProjection>();
  if (!roomId) return chats;
  for (const session of sessions) {
    if (session.projectId !== roomId) continue;
    const partner = directPartner(session, selfId);
    if (!partner) continue;
    const known = chats.get(partner);
    if (!known || (known.status === "archived" && session.status !== "archived")) chats.set(partner, session);
  }
  return chats;
}

/** What a direct chat is called for its reader: the other person. */
export function directChatTitle(
  session: Pick<SessionProjection, "directPeople" | "title">,
  selfId: string,
  people: readonly TeamPerson[],
): string | undefined {
  const partner = directPartner(session, selfId);
  if (!partner) return undefined;
  return people.find((person) => person.userId === partner)?.name;
}

/** The title a chat is known by wherever it is named: a direct chat is the
 *  other person, whose stored title lists both; any other chat, and a direct
 *  one before the people are read, keeps its stored title. */
export function sessionDisplayTitle(
  session: Pick<SessionProjection, "directPeople" | "title">,
): string {
  return directChatTitle(session, team.selfId, team.people) ?? session.title;
}

/** The one chat of someone else's the reader can open and that is running
 *  now. It says nothing the reader could not already see in the navigator. */
export function workingChatOf(
  sessions: readonly SessionProjection[],
  userId: string,
): SessionProjection | undefined {
  let latest: SessionProjection | undefined;
  for (const session of sessions) {
    if (session.status !== "working" || session.sharing?.owner?.userId !== userId) continue;
    if (!latest || session.updatedAt > latest.updatedAt) latest = session;
  }
  return latest;
}

// ------------------------------------------------------- disabled accounts

/** What Team lists: a row per person, a disabled account only on request;
 *  and the room's chats under them, which are every chat of the room but the
 *  direct chats. A direct chat is its person's row, so a hidden disabled
 *  account takes its chat along; showing disabled accounts (or search)
 *  brings it back. */
export function teamListing(
  people: readonly TeamPerson[],
  sessions: readonly SessionProjection[],
  roomId: string | undefined,
  selfId: string,
  showDisabled: boolean,
): { rows: readonly TeamPerson[]; hasRoomChats: boolean } {
  const rows = showDisabled ? people : people.filter((person) => person.disabled !== true);
  const hasRoomChats = roomId !== undefined && sessions.some((session) =>
    session.projectId === roomId && session.status !== "archived" && directPartner(session, selfId) === undefined);
  return { rows, hasRoomChats };
}

const readShowDisabled = (): boolean => readNavigatorState(TEAM_SHOW_DISABLED_KEY) === "1";
const showDisabledListeners = new Set<() => void>();

function subscribeShowDisabled(listener: () => void): () => void {
  showDisabledListeners.add(listener);
  // The phone app puts its durable copy back after the first read.
  const unhydrated = subscribeNavigatorStateHydrated(listener);
  return () => {
    showDisabledListeners.delete(listener);
    unhydrated();
  };
}

/** Team lists people whose account is disabled, with a tag. Device-local,
 *  like the section's fold; off unless the reader turned it on. */
export const useShowDisabledPeople = (): boolean =>
  useSyncExternalStore(subscribeShowDisabled, readShowDisabled, () => false);

export function setShowDisabledPeople(show: boolean): void {
  if (show === readShowDisabled()) return;
  writeNavigatorState(TEAM_SHOW_DISABLED_KEY, show ? "1" : "");
  for (const listener of [...showDisabledListeners]) listener();
}

/** The navigator's list-options entry for disabled accounts; none while the
 *  Space has no disabled account, so most people never see it. */
export function useShowDisabledPeopleEntry(): { checked: boolean; toggle: () => void } | null {
  const { people } = useTeam();
  const checked = useShowDisabledPeople();
  if (!people.some((person) => person.disabled === true)) return null;
  return { checked, toggle: () => setShowDisabledPeople(!checked) };
}

/** Keeps the people room's chats listed while the navigator shows the team. */
export function usePeopleRoom(): Project | undefined {
  const roomId = useStore((state) => peopleRoomOf(state.projectRegistry.projects)?.id);
  const room = useStore((state) => peopleRoomOf(state.projectRegistry.projects));
  useEffect(() => {
    if (roomId) void ensureSessionsListed(roomId);
  }, [roomId]);
  return room;
}

/** The project the person was last in. A chat in the people room has no
 *  project, so New chat and the project marks keep pointing here. */
let homeProjectId: string | null = null;

function rememberHomeProject(): void {
  const current = getState();
  const id = workspaceProjectId(current);
  if (!id || id === homeProjectId) return;
  const project = current.projectRegistry.projects.find((candidate) => candidate.id === id);
  if (project && !project.people) homeProjectId = id;
}

/** `workspaceId` as the navigator should read it: the people room stands for
 *  the project the person came from, or the first one they have. */
export function homeProjectFor(projects: readonly Project[], workspaceId: string | null): string | null {
  const current = projects.find((project) => project.id === workspaceId);
  if (!current?.people) return workspaceId;
  const home = homeProjectId ? projects.find((project) => project.id === homeProjectId) : undefined;
  if (home) return home.id;
  const roots = projects.filter((project) => !project.people && project.parentProjectId === undefined);
  return (roots.find((project) => !project.personal) ?? roots[0])?.id ?? workspaceId;
}

// ------------------------------------------------- a chat not yet started

const NO_PEOPLE: readonly string[] = [];
let newChatPeople: readonly string[] = NO_PEOPLE;
const newChatListeners = new Set<() => void>();

function publishNewChatPeople(next: readonly string[]): void {
  if (next.length === newChatPeople.length && next.every((id, index) => id === newChatPeople[index])) return;
  newChatPeople = next.length === 0 ? NO_PEOPLE : next;
  for (const listener of newChatListeners) listener();
}

/** The people the unsent chat is addressed to; empty means an ordinary chat. */
export const newChatPeopleNow = (): readonly string[] => newChatPeople;

export function setNewChatPeople(userIds: readonly string[]): void {
  publishNewChatPeople([...new Set(userIds.filter((id) => typeof id === "string" && id !== ""))]);
}

export function toggleNewChatPerson(userId: string): void {
  setNewChatPeople(newChatPeople.includes(userId)
    ? newChatPeople.filter((id) => id !== userId)
    : [...newChatPeople, userId]);
}

export function clearNewChatPeople(): void {
  publishNewChatPeople(NO_PEOPLE);
}

let storeWatched = false;
function watchStore(): void {
  if (storeWatched) return;
  storeWatched = true;
  // Recipients belong to the unsent chat only: opening any chat ends them.
  rememberHomeProject();
  // Any New chat is the ordinary chat with the agent: Team addresses people
  // only after it has shown the unsent chat.
  onFreshSessionStart(clearNewChatPeople);
  subscribeStore(() => {
    rememberHomeProject();
    if (newChatPeople.length > 0 && getState().activeSessionId !== null) clearNewChatPeople();
  });
}

/** Starts watching the store for the team model. Idempotent; the navigator
 *  calls it so the home project is known before a people chat opens. */
export function watchTeam(): void {
  watchStore();
}

export function useNewChatPeople(): readonly string[] {
  useEffect(() => { watchStore(); }, []);
  return useSyncExternalStore(
    (listener) => {
      newChatListeners.add(listener);
      return () => { newChatListeners.delete(listener); };
    },
    () => newChatPeople,
    () => NO_PEOPLE,
  );
}

/** One person of the Space, re-read when the people are. For a row that
 *  names a direct chat after its other person. */
export function useTeamPerson(userId: string | undefined): TeamPerson | undefined {
  const state = useSyncExternalStore(subscribeTeam, () => team, () => EMPTY);
  return userId ? state.people.find((person) => person.userId === userId) : undefined;
}

/** The addressed people with their names, in the order they were picked.
 *  Someone who left the Space, or whose account was disabled, drops out. */
export function useNewChatRecipients(): readonly TeamPerson[] {
  const ids = useNewChatPeople();
  const { people } = useTeam();
  return useMemo(
    () => ids.flatMap((id) => {
      const person = people.find((candidate) => candidate.userId === id);
      return person && person.disabled !== true ? [person] : [];
    }),
    [ids, people],
  );
}

/** Opens a chat in the people room. The room itself may be news to this
 *  client: the first project-less chat of a Space creates it. */
export async function openPeopleChat(sessionId: string): Promise<void> {
  if (!peopleRoomOf(getState().projectRegistry.projects)) await refreshProjects();
  const room = peopleRoomOf(getState().projectRegistry.projects);
  if (room) await ensureSessionsListed(room.id);
  await openSession(sessionId);
}

const peopleChatKey = (people: readonly string[], text: string): string =>
  ["people-chat", [...people].sort().join(","), text].join("\u0000");

/** Sends the first message of a chat with `people` in no project. One person
 *  is the pair's direct chat: if they already have one the words go there. */
export async function sendToPeople(people: readonly string[], text: string): Promise<string> {
  const key = peopleChatKey(people, text);
  const { id } = await createConversation({
    participants: [...people],
    text,
    ...(people.length === 1 ? { direct: true } : {}),
    clientOperationId: conversationOperationId(key),
  });
  forgetConversationOperation(key);
  return id;
}
