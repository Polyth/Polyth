// How the person can do what an agent asked of them, right where it asks: the
// web page it is done on, what packages can do with the work of the chat it is
// about (integrate an isolated chat), or the way to that chat. "Done" only says
// that it is done, so it leads only when nothing of this is left to do.
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { SESSION_MENTION_SCHEME } from "@polyth/contracts";
import type { SessionWorkAction, SessionWorkActionsSlotMeta, WebPackageHost } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { ChatIcon, ExternalLinkIcon, type LucideIcon } from "../../../apps/web/src/components/ui/index.ts";
import type { OpenNeed } from "../src/agentReport.ts";
import { useAgentPage } from "./agentPage.tsx";

export const webLink = (url: string | undefined): string | undefined => (url && /^https?:\/\/[^\s]+$/i.test(url) ? url : undefined);
export const chatLink = (url: string | undefined): string | undefined => (url?.startsWith(SESSION_MENTION_SCHEME) ? url.slice(SESSION_MENTION_SCHEME.length) : undefined);

export const isPullRequest = (link: string): boolean => /\/pull\/\d+/.test(link);
/** "developer.apple.com" */
export const siteOf = (link: string): string => link.replace(/^https?:\/\/(?:www\.)?([^/?#]+).*$/i, "$1");

export interface NeedWay {
  id: string;
  label: string;
  icon?: LucideIcon;
  /** The one that finishes it. */
  main?: boolean;
  /** A page of the web. */
  href?: string;
  /** It opens another place of the app. */
  leads?: boolean;
  run?(): void | Promise<void>;
}

export interface NeedWays {
  ways: readonly NeedWay[];
  /** What can be done with the chat's work is still being read. */
  reading: boolean;
  /** The branch the chat's work has reached since it was asked: nothing is left to do with it. */
  landed: string | undefined;
}

const SLOT = "session.work.actions";
const NEVER = (): (() => void) => () => {};
const NOTHING: readonly SessionWorkAction[] = [];

const readersOf = (host: WebPackageHost): SessionWorkActionsSlotMeta[] =>
  host.slots.list(SLOT).flatMap(({ meta }) => (meta?.workActions ? [meta.workActions as SessionWorkActionsSlotMeta] : []));

/** What packages can do with this chat's work now; undefined until the first
 *  answer. `stamp` changes with the chat. */
function useWorkActions(host: WebPackageHost | undefined, sessionId: string | undefined, stamp: string): [readonly SessionWorkAction[] | undefined, () => void] {
  const [found, setFound] = useState<readonly SessionWorkAction[] | undefined>(sessionId && host?.slots ? undefined : NOTHING);
  // Only the newest reading counts; 0 once nobody is there to hear it.
  const turn = useRef(0);
  const read = useCallback(() => {
    if (!sessionId || !host?.slots) { setFound(NOTHING); return; }
    const mine = ++turn.current;
    const answers = readersOf(host).map((contribution) => {
      try { return contribution.read(sessionId); } catch { return NOTHING; }
    });
    // Known at once, it is there with the first paint.
    if (answers.every((answer) => Array.isArray(answer))) { setFound(answers.flat()); return; }
    void Promise.all(answers.map((answer) => Promise.resolve(answer).catch(() => NOTHING)))
      .then((lists) => { if (turn.current === mine) setFound(lists.flat()); });
  }, [host, sessionId]);
  useLayoutEffect(() => {
    read();
    // A package may come or go while the page is open.
    let known = host?.slots && sessionId ? readersOf(host).length : 0;
    const stop = sessionId ? host?.slots?.subscribe?.(() => {
      const count = readersOf(host).length;
      if (count === known) return;
      known = count;
      read();
    }) : undefined;
    return () => { turn.current += 1; stop?.(); };
  }, [host, read, sessionId, stamp]);
  return [found, read];
}

export function useNeedWays({ url, since }: Pick<OpenNeed, "url" | "since">): NeedWays {
  const { host, openSession } = useAgentPage();
  const link = webLink(url);
  const sessionId = chatLink(url);
  const chat = useSyncExternalStore(host?.sessions.subscribe ?? NEVER, () => (sessionId ? host?.sessions.get(sessionId) : undefined));
  const isolated = chat?.isolation?.state ?? chat?.isolationSummary;
  const merge = isolated ? undefined : chat?.isolationMerge;
  const [work, readAgain] = useWorkActions(host, sessionId, [chat?.status, isolated, merge?.at, chat?.lastTurnAt].join());
  const landed = merge && merge.at >= since ? merge.targetBranch : undefined;
  if (link) {
    const label = isPullRequest(link) ? tr("agents.openPr") : tr("agents.openValue", { name: siteOf(link) });
    return { ways: [{ id: "link", label, icon: ExternalLinkIcon, href: link, main: true }], reading: false, landed: undefined };
  }
  if (!sessionId || landed) return { ways: [], reading: false, landed };
  if (!work) return { ways: [], reading: true, landed };
  if (!work.length) return { ways: [{ id: "chat", label: tr("notify.openChat"), icon: ChatIcon, main: true, leads: true, run: () => openSession(sessionId) }], reading: false, landed };
  return {
    ways: work.map(({ icon, run, ...action }) => ({
      ...action, ...(icon ? { icon: icon as LucideIcon } : {}),
      // Refused, it may stand differently from what was read before.
      run: async () => { try { await run(); } finally { readAgain(); } },
    })),
    reading: false, landed,
  };
}

/** The way being gone, and how to go one: nothing else is pressed meanwhile. */
export function useGoing(): [string | null, (way: NeedWay) => void] {
  const [going, setGoing] = useState<string | null>(null);
  const go = (way: NeedWay): void => {
    setGoing(way.id);
    void (async () => way.run?.())().catch(() => undefined).finally(() => setGoing(null));
  };
  return [going, go];
}
