// Start's web entry. The compass launcher opens a conversation with the
// person's Start agent (created on first visit); What's new is an
// announcement window of package news with pictures and "Show me"
// spotlights; a single update with a guide opens that guide by itself, and
// `[Show me](polyth://guide/<news key>)` in Start's messages opens it too.
// Unseen news also gets "New" marks where it lives. All of it is drawn by the
// shell's onboarding primitives and costs no model tokens.
import { createApiTransport, defineWebPackage, type Unregister, type WebPackageHost } from "@polyth/web-sdk";
import { compassOnRail, type StartEnsureResponse, type StartNewsItemDto, type StartNewsResponse } from "../src/index.ts";
import { startText } from "./startI18n.ts";

const NEWS_TOUR_ID = "start.news";
const AGENTS_PAGE_ID = "agents";
/** Wait after load before announcing, and how long to keep trying while
 *  another window (the interface tour, a dialog) is open. */
const AUTO_SHOW_DELAY_MS = 2_500;
const AUTO_SHOW_RETRY_MS = 5_000;
const AUTO_SHOW_TRIES = 24;
/** The window waits this long for its drawings: right after a launch they queue
 *  behind everything else the app fetches. */
const DRAWINGS_WAIT_MS = 20_000;
const MAX_TOUR_ITEMS = 8;
/** Last answer about the compass on this device, so a returning person does
 *  not see it flash on the rail before the news answer arrives. A hint only:
 *  the server's answer decides. */
const COMPASS_HINT_KEY = "polyth.start.compass";

const readCompassHint = (): boolean => {
  try { return globalThis.localStorage?.getItem(COMPASS_HINT_KEY) !== "off"; } catch { return true; }
};
const writeCompassHint = (onRail: boolean) => {
  try { globalThis.localStorage?.setItem(COMPASS_HINT_KEY, onRail ? "on" : "off"); } catch { /* a hint only */ }
};

export function installStart(host: WebPackageHost): Unregister {
  const transport = createApiTransport();
  const locale = () => host.ui.locale.get();
  const t = (key: Parameters<typeof startText>[1]) => startText(locale(), key);
  let disposed = false;
  let agent: { id: string; projectId: string } | null = null;
  let ensuring: Promise<StartEnsureResponse | null> | null = null;
  let items: StartNewsItemDto[] = [];
  let tourOff: Unregister | null = null;
  const badgeOffs = new Map<string, Unregister>();
  const linkOffs = new Map<string, Unregister>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const timer = setTimeout(() => { timers.delete(timer); if (!disposed) fn(); }, ms);
    timers.add(timer);
  };

  const ensure = (recreate = false): Promise<StartEnsureResponse | null> => {
    if (ensuring && !recreate) return ensuring;
    const attempt = (async () => {
      const projectId = host.store.getSnapshot().activeProjectId;
      let timeZone = "UTC";
      try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { /* UTC */ }
      const result = await transport.post<StartEnsureResponse>("/api/start/ensure", {
        ...(projectId ? { projectId } : {}), locale: locale(), timeZone, ...(recreate ? { recreate: true } : {}),
      });
      agent = result.agentId && result.projectId ? { id: result.agentId, projectId: result.projectId } : null;
      return result;
    })().catch(() => {
      // No local project yet, Agents off…: try again on the next occasion.
      ensuring = null;
      return null;
    });
    ensuring = attempt;
    return attempt;
  };

  const markSeen = (keys: readonly string[]) => {
    if (!keys.length) return;
    const set = new Set(keys);
    items = items.map((item) => set.has(item.key) ? { ...item, seen: true } : item);
    syncBadges();
    void transport.post("/api/start/news/seen", { keys: [...set] }).catch(() => {});
  };

  const syncBadges = () => {
    const wanted = new Map(items.filter((item) => !item.seen && item.badge?.length).map((item) => [item.key, item]));
    for (const [key, off] of badgeOffs) if (!wanted.has(key)) { off(); badgeOffs.delete(key); }
    if (!host.onboarding?.badge) return;
    for (const [key, item] of wanted) {
      if (badgeOffs.has(key)) continue;
      badgeOffs.set(key, host.onboarding.badge({
        id: `start.news.${key}`,
        anchors: item.badge!,
        title: item.title,
        onSeen: () => { badgeOffs.delete(key); markSeen([key]); },
      }));
    }
  };

  /** One item's guide: arrows and captions over the real controls. An update
   *  that opens its guide by itself starts with a centred card saying what
   *  arrived (like the interface tour's first card); from a chat link the
   *  agent has said it already, so the arrows start at once. */
  const openGuide = (item: StartNewsItemDto, opener: boolean): boolean => {
    const spotlight = host.onboarding?.spotlight;
    if (!spotlight || !item.spotlight?.length) return false;
    const steps = opener ? [{ anchors: [], title: item.title, body: item.body }, ...item.spotlight] : item.spotlight;
    return spotlight(steps, { onClose: () => { if (!item.seen) markSeen([item.key]); } });
  };

  /** `[Show me](polyth://guide/<news key>)` in a message (Start's reports)
   *  opens that item's guide. */
  const syncLinks = () => {
    const wanted = new Set(items.filter((item) => item.spotlight?.length).map((item) => item.key));
    for (const [key, off] of linkOffs) if (!wanted.has(key)) { off(); linkOffs.delete(key); }
    if (!host.onboarding?.guideLink) return;
    for (const key of wanted) {
      if (linkOffs.has(key)) continue;
      linkOffs.set(key, host.onboarding.guideLink(key, () => {
        const item = items.find((entry) => entry.key === key);
        return item ? openGuide(item, false) : false;
      }));
    }
  };

  /** Open What's new: unseen items, or the latest ones when asked by hand. */
  const openNews = (all: boolean): boolean => {
    const onboarding = host.onboarding;
    if (!onboarding?.openTour) return false;
    const unseen = items.filter((item) => !item.seen);
    const list = (all && !unseen.length ? items : unseen).slice(0, MAX_TOUR_ITEMS);
    if (!list.length) return false;
    tourOff?.();
    tourOff = onboarding.registerTour({
      packageId: NEWS_TOUR_ID,
      title: t("start.newsTitle"),
      steps: list.map((item) => ({
        id: item.key,
        title: item.title,
        body: item.body,
        media: item.media ?? { kind: "pattern", pattern: "rays" },
        ...(item.icon ? { icon: item.icon } : {}),
        ...(item.where ? { where: item.where } : {}),
        ...(item.spotlight?.length ? { spotlight: item.spotlight } : {}),
      })),
    });
    return onboarding.openTour(NEWS_TOUR_ID, {
      onClose: (reason, step) => {
        // Esc or a click outside: it comes back next time.
        if (reason === "dismiss") return;
        const read = reason === "show" ? list.slice(0, step + 1) : list;
        markSeen(read.filter((item) => !item.seen).map((item) => item.key));
      },
    });
  };

  /** A single update with a guide opens the guide itself; several open What's
   *  new, where each one has its "Show me". */
  const autoShow = (tries: number) => {
    const unseen = items.filter((item) => !item.seen);
    if (!unseen.length || tries <= 0) return;
    const only = unseen.length === 1 ? unseen[0]! : null;
    const shown = only?.spotlight?.length ? openGuide(only, true) : openNews(false);
    if (!shown) later(() => autoShow(tries - 1), AUTO_SHOW_RETRY_MS);
  };

  /** Announce once the drawings are here, or without them after a while. */
  const announce = () => {
    if (!items.some((item) => !item.seen)) return;
    let started = false;
    const go = () => {
      if (started || disposed) return;
      started = true;
      autoShow(AUTO_SHOW_TRIES);
    };
    const drawings = host.onboarding?.loadDrawings?.();
    if (!drawings) { go(); return; }
    later(go, DRAWINGS_WAIT_MS);
    void drawings.then(go, go);
  };

  let newsLoaded = false;
  const loadNews = async () => {
    if (newsLoaded) return;
    newsLoaded = true;
    try {
      const response = await transport.get<StartNewsResponse>(`/api/start/news?locale=${encodeURIComponent(locale())}`);
      if (disposed) return;
      // News about one kind of device waits for it, unseen.
      const device = host.onboarding?.device?.() ?? "desktop";
      items = response.items.filter((item) => !item.device || item.device === device);
      if (response.agentId && !agent) void ensure();
      // Decided once per load: the compass must not vanish under the pointer
      // when its own "New" mark is read; it leaves on the next visit.
      const onRail = compassOnRail({ metAt: response.metAt, unseen: items.filter((item) => !item.seen).length, now: Date.now() });
      writeCompassHint(onRail);
      if (onRail !== compassShown) registerCompass(onRail);
      syncBadges();
      syncLinks();
      later(announce, AUTO_SHOW_DELAY_MS);
    } catch {
      // Start off or offline: no announcements this time.
      newsLoaded = false;
    }
  };

  const openStart = async () => {
    const result = await ensure(!agent);
    if (!agent || !result) return;
    host.navigation.openPage?.(AGENTS_PAGE_ID, agent.id, { projectId: agent.projectId });
  };

  // Start itself lives on the Agents page; the compass on the rail is a
  // temporary way in (`compassOnRail`). Off the rail it stays in search and
  // the palette. Registering the same id again replaces it in place.
  let compassShown = readCompassHint();
  let compassOff: Unregister | null = null;
  function registerCompass(onRail: boolean) {
    compassShown = onRail;
    const previous = compassOff;
    compassOff = host.capabilities.register({
      id: "start",
      label: t("start.title"),
      plainDescription: t("start.description"),
      keywords: ["start", "help", "guide", "handbook", "how", "старт", "допомога", "довідка", "як"],
      standardTier: "primary",
      standardRank: 0,
      rail: onRail,
      open: () => { void openStart(); },
      available: () => typeof host.navigation.openPage === "function",
      unavailableReason: () => typeof host.navigation.openPage === "function" ? null : t("start.unavailable"),
    });
    previous?.();
  }
  registerCompass(compassShown);

  const offs: Unregister[] = [
    () => { compassOff?.(); compassOff = null; },
    host.capabilities.register({
      id: "start-news",
      kind: "command",
      label: t("start.news"),
      plainDescription: t("start.newsDescription"),
      keywords: ["what's new", "news", "changelog", "release", "що нового", "новини", "оновлення"],
      standardTier: "more",
      standardRank: 1,
      // A command in search and the palette: a second compass on the rail
      // next to Start would read as a duplicate.
      rail: false,
      open: () => { openNews(true); },
      available: () => items.length > 0 && typeof host.onboarding?.openTour === "function",
    }),
  ];

  // Meet Start once a project is open (its folder may be a private room of
  // it), then fetch the news so the server knows they were offered.
  const start = () => { void ensure().then(() => loadNews()); };
  if (host.store.getSnapshot().activeProjectId) start();
  else {
    let waiting: Unregister | null = host.store.subscribe(() => {
      if (!host.store.getSnapshot().activeProjectId || !waiting) return;
      waiting();
      waiting = null;
      start();
    });
    offs.push(() => { waiting?.(); waiting = null; });
    // A Personal project needs no open project: try once anyway.
    start();
  }

  return () => {
    disposed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const off of badgeOffs.values()) off();
    badgeOffs.clear();
    for (const off of linkOffs.values()) off();
    linkOffs.clear();
    tourOff?.();
    for (const off of offs.toReversed()) off();
  };
}

export default defineWebPackage((host) => () => installStart(host));
