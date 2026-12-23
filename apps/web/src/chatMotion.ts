import { TIMELINE_ENTRANCE_ANIMATION_ID, timelineMotionClaims } from "./timelineMotionClaims.ts";
import { playTimelineLift, timelineLiftOwns } from "./timelineLift.ts";
import { takeQueuedPromptLaunch } from "./queueLaunchMotion.ts";
import { timelineVisibleArea } from "./timelineVisibleArea.ts";

const USER_SEND_TTL_MS = 8_000;
const SEND_TRANSITION_TTL_MS = 1_800;
const NAVIGATION_QUIET_MS = 180;
const DESKTOP_DURATION_MS = 300;
const TOUCH_DURATION_MS = 260;
const STATUS_DURATION_MS = 220;
const DESKTOP_DISTANCE_PX = 8;
const TOUCH_DISTANCE_PX = 6;
const EASE_OUT = "cubic-bezier(0, 0, 0.2, 1)";
/** A sent prompt is solid almost at once: a fade stretched across the way
 *  reads as a smear, a solid bubble as one object that moves. */
const SEND_FADE_FROM = 0.72;

const LIVE_ROW_SELECTOR = [
  ".msg.user",
  ".msg.assistant",
  ".activity-group",
  ".execution-row",
  ".reasoning",
  ".task-activity",
  ".github-conflict-card",
  ".rewind-marker",
  ".pkg-harnesses-switch-marker",
].join(",");
const TOP_LEVEL_TIMELINE_ROW_SELECTOR = ".msg, .activity-group, .task-activity, .github-conflict-card, .rewind-marker, .pkg-harnesses-switch-marker";
/** Where a message is written and sent from: the chat's composer, and the lean
 *  one of an embedded conversation (ConversationView.tsx). */
const COMPOSER_SELECTOR = ".composer-chat, .conversation-view-composer";
const SEND_SELECTOR = ".composer-chat button.send, .conversation-view-composer button[type='submit']";

interface SendTransitionSnapshot {
  capturedAt: number;
  /** Top of the composer's text when it was sent. */
  source: number | null;
}

let pendingUserSendUntil = 0;
let pendingSendTransition: SendTransitionSnapshot | null = null;
let quietUntil = 0;
let navigationPending = false;
let lastLocation = typeof location === "undefined" ? "" : location.href;
// Shared with the rewind choreography: an element claimed there is never
// given a second entrance here.
const animated = timelineMotionClaims;

function now(): number {
  return typeof performance === "undefined" ? Date.now() : performance.now();
}

function motionDisabled(): boolean {
  if (typeof document === "undefined") return true;
  if (document.hidden) return true;
  if (document.documentElement.dataset.reduceAnimations === "true") return true;
  if (document.body?.dataset.desktopLowResource === "true") return true;
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function touchProfile(): boolean {
  if (typeof matchMedia !== "function") return false;
  return matchMedia("(pointer: coarse)").matches || matchMedia("(max-width: 620px)").matches;
}

function captureSendTransition(composer: HTMLElement): SendTransitionSnapshot | null {
  if (motionDisabled()) return null;
  const input = composer.querySelector<HTMLElement>("[data-composer-input]")
    ?? composer.querySelector<HTMLElement>(".composer-input, textarea");
  return { capturedAt: now(), source: input?.getBoundingClientRect().top ?? null };
}

function markUserSend(composer: HTMLElement): void {
  pendingUserSendUntil = now() + USER_SEND_TTL_MS;
  pendingSendTransition = captureSendTransition(composer);
  // A deliberate send establishes a live continuation even when the current
  // screen was reached by navigation moments earlier.
  navigationPending = false;
  quietUntil = 0;
}

function consumeUserSend(): boolean {
  if (pendingUserSendUntil <= now()) {
    pendingUserSendUntil = 0;
    pendingSendTransition = null;
    return false;
  }
  pendingUserSendUntil = 0;
  return true;
}

function consumeSendTransition(): SendTransitionSnapshot | null {
  const snapshot = pendingSendTransition;
  pendingSendTransition = null;
  if (!snapshot || now() - snapshot.capturedAt > SEND_TRANSITION_TTL_MS) return null;
  return snapshot;
}

function markNavigation(): void {
  // Creating the first session changes the route as part of the send. Do not
  // treat that as historical navigation or the freshly sent prompt would lose
  // its entrance motion.
  if (pendingUserSendUntil > now()) return;
  pendingSendTransition = null;
  navigationPending = true;
  quietUntil = now() + NAVIGATION_QUIET_MS;
}

function installHistoryWatcher(): void {
  const pushState = history.pushState.bind(history);
  history.pushState = ((...args: Parameters<History["pushState"]>) => {
    const before = location.href;
    pushState(...args);
    if (location.href !== before) markNavigation();
  }) as History["pushState"];

  const replaceState = history.replaceState.bind(history);
  history.replaceState = ((...args: Parameters<History["replaceState"]>) => {
    const before = location.href;
    replaceState(...args);
    if (location.href !== before) markNavigation();
  }) as History["replaceState"];

  addEventListener("popstate", markNavigation, { passive: true });
}

function isTextEntry(target: Element): boolean {
  return target.matches("textarea, input[type='text'], input:not([type]), [contenteditable='true'], [role='textbox']");
}

function installSendWatcher(): void {
  document.addEventListener("pointerdown", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const send = target?.closest<HTMLButtonElement>(SEND_SELECTOR);
    if (send && !send.disabled) markUserSend(send.closest<HTMLElement>(COMPOSER_SELECTOR)!);
  }, true);

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !isTextEntry(target)) return;
    const composer = target.closest<HTMLElement>(COMPOSER_SELECTOR);
    if (composer) markUserSend(composer);
  }, true);
}

function topLevelTimelineRow(element: HTMLElement, timeline: HTMLElement): HTMLElement | null {
  let row: HTMLElement | null = element;
  while (row?.parentElement && row.parentElement !== timeline) row = row.parentElement;
  return row?.parentElement === timeline ? row : null;
}

function nearTimelineTail(element: HTMLElement): boolean {
  const timeline = element.closest<HTMLElement>(".timeline");
  if (!timeline) return false;
  const row = topLevelTimelineRow(element, timeline);
  if (!row) return false;
  let meaningfulFollowers = 0;
  for (let sibling = row.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
    if (!(sibling instanceof HTMLElement)) continue;
    if (sibling.matches(TOP_LEVEL_TIMELINE_ROW_SELECTOR)) meaningfulFollowers += 1;
    if (meaningfulFollowers > 2) return false;
  }
  return true;
}

function inTimelineReadingArea(element: HTMLElement): boolean {
  const timeline = element.closest<HTMLElement>(".timeline");
  if (!timeline) return false;
  const area = timelineVisibleArea(timeline);
  const rect = element.getBoundingClientRect();
  return rect.bottom > area.top && rect.top < area.bottom;
}

/** A sent prompt leaves from the composer. The timeline has already placed it
 *  and is gliding the transcript above it there; the prompt joins that glide
 *  on the same spring, only from further away (timelineLift.ts). */
function playSendTransition(element: HTMLElement, queuedLaunchTop: number | null = null): boolean {
  const snapshot = consumeSendTransition();
  if (!snapshot) return false;
  // A promoted queued prompt leaves from its chip, not from the composer input.
  return playPromptFlight(element, queuedLaunchTop ?? snapshot.source);
}

function playPromptFlight(element: HTMLElement, source: number | null): boolean {
  const timeline = element.closest<HTMLElement>(".timeline");
  if (!timeline || motionDisabled()) return false;
  const seam = timelineVisibleArea(timeline).bottom - Math.min(12, element.offsetHeight);
  const top = source === null ? seam : Math.min(source, seam);
  const flies = playTimelineLift([{ element, top }], undefined, { fadeFrom: SEND_FADE_FROM });
  if (flies) animated.add(element);
  return flies;
}

/** A queued prompt the server dispatched (or a steer without a composer send)
 *  rises from the chip that just folded away — the same flight as a send. */
function playQueuedLaunch(element: HTMLElement, sourceTop: number): boolean {
  return inTimelineReadingArea(element) && playPromptFlight(element, sourceTop);
}

function playEntrance(element: HTMLElement, status = false): void {
  if (animated.has(element) || motionDisabled()) return;
  animated.add(element);
  const touch = touchProfile();
  const duration = status ? STATUS_DURATION_MS : touch ? TOUCH_DURATION_MS : DESKTOP_DURATION_MS;
  const distance = status ? 4 : touch ? TOUCH_DISTANCE_PX : DESKTOP_DISTANCE_PX;

  if (typeof element.animate === "function") {
    // The tail lift of the same commit already carries the row up from where
    // it was inserted; the entrance only fades it in on the way.
    const animation = element.animate(timelineLiftOwns(element) ? [{ opacity: 0 }, { opacity: 1 }] : [
      { opacity: 0, transform: `translate3d(0, ${distance}px, 0)` },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ], {
      duration,
      easing: EASE_OUT,
      fill: "both",
      // A tail lift in the same commit takes over this row's transform.
      id: TIMELINE_ENTRANCE_ANIMATION_ID,
    });
    void animation.finished.catch(() => undefined).finally(() => {
      if (animation.playState === "finished") animation.cancel();
    });
    return;
  }

  // Old embedded WebViews: keep the same motion contract without requiring
  // WAAPI. React may own className, so this is intentionally only a fallback.
  element.classList.add("chat-motion-enter");
  window.setTimeout(() => element.classList.remove("chat-motion-enter"), duration + 40);
}

function candidatesFrom(node: Node): HTMLElement[] {
  if (!(node instanceof Element)) return [];
  const candidates: HTMLElement[] = [];
  if (node.matches(LIVE_ROW_SELECTOR)) candidates.push(node as HTMLElement);
  candidates.push(...node.querySelectorAll<HTMLElement>(LIVE_ROW_SELECTOR));
  return candidates;
}

/** Optimistic prompt echoes carry this marker until their canonical row lands. */
const PENDING_SEND_SELECTOR = "[data-pending-send]";

/** How many elements like this left in one batch of mutations. An echo that
 *  leaves as a canonical prompt enters is a handover, not a new event: the two
 *  rows are the same prompt at the same place, animated once on submit (the
 *  timeline hands its glide over), and an entrance would blink a settled
 *  bubble. A dock replaced by another dock is one status handover too: the
 *  same shell in the same place swaps its text instead of fading a blank in. */
function leaving(records: MutationRecord[], selector: string): number {
  let count = 0;
  for (const record of records) {
    for (const node of record.removedNodes) {
      if (!(node instanceof Element)) continue;
      count += node.matches(selector) ? 1 : node.querySelectorAll(selector).length;
    }
  }
  return count;
}

/** The first send mounts the whole conversation surface. Animate only the
 *  prompt the reader just submitted — with the composer-to-timeline entrance — and
 *  let the surrounding transcript arrive as the surface itself. */
function animateFirstSendPrompt(node: Element): void {
  if (pendingUserSendUntil <= now()) return;
  const prompts = node.matches(".msg.user")
    ? [node as HTMLElement]
    : Array.from(node.querySelectorAll<HTMLElement>(".msg.user"));
  const prompt = prompts.find((element) => !animated.has(element));
  if (!prompt) return;
  const explicitSend = consumeUserSend();
  if (explicitSend && !playSendTransition(prompt)) playEntrance(prompt);
}

function firstSendTimeline(node: Element): Element | null {
  const timeline = node.matches(".timeline") ? node : node.querySelector(".timeline");
  return timeline?.closest("[data-first-send]") ? timeline : null;
}

function animateAddedNode(
  node: Node,
  suppressChat = false,
  handover = { remaining: 0 },
  dockHandover = { remaining: 0 },
): void {
  if (!(node instanceof Element)) return;

  // A newly mounted timeline is hydration/navigation, not a sequence of new
  // chat events — except for the first-send handoff, where the conversation
  // surface mounts with the prompt the reader just submitted.
  if (node.matches(".timeline") || node.querySelector(".timeline")) {
    const timeline = firstSendTimeline(node);
    if (timeline) animateFirstSendPrompt(timeline);
    return;
  }

  const statuses: HTMLElement[] = [];
  if (node.matches(".agent-status-dock")) statuses.push(node as HTMLElement);
  statuses.push(...node.querySelectorAll<HTMLElement>(".agent-status-dock"));
  for (const status of statuses) {
    if (dockHandover.remaining > 0) {
      dockHandover.remaining -= 1;
      animated.add(status);
      continue;
    }
    playEntrance(status, true);
  }

  const all = candidatesFrom(node);
  if (all.length === 0) return;
  const set = new Set(all);

  for (const element of all) {
    if (animated.has(element)) continue;

    // Animate one visual layer per added subtree: a new activity group owns its
    // first frame; rows appended later to that existing group animate alone.
    let parent = element.parentElement;
    let nested = false;
    while (parent) {
      if (set.has(parent)) {
        nested = true;
        break;
      }
      parent = parent.parentElement;
    }
    if (nested) continue;

    if (element.matches(".msg.user")) {
      if (handover.remaining > 0) {
        handover.remaining -= 1;
        animated.add(element);
        continue;
      }
      const explicitSend = consumeUserSend();
      const queuedLaunchTop = takeQueuedPromptLaunch();
      if (explicitSend) {
        if (!playSendTransition(element, queuedLaunchTop)) playEntrance(element);
      } else if (queuedLaunchTop !== null && !suppressChat && playQueuedLaunch(element, queuedLaunchTop)) {
        continue;
      } else if (!suppressChat && now() >= quietUntil && nearTimelineTail(element) && inTimelineReadingArea(element)) {
        playEntrance(element);
      }
      continue;
    }

    if (suppressChat || now() < quietUntil) continue;

    if (!nearTimelineTail(element) || !inTimelineReadingArea(element)) continue;
    playEntrance(element);
  }
}

function nodeHasChatCandidates(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  return node.matches(".timeline") || node.matches(LIVE_ROW_SELECTOR)
    || !!node.querySelector(`.timeline, ${LIVE_ROW_SELECTOR}`);
}

/** The host marks a session surface while it lands (builtinSurfaces): its
 *  history arrives as one revealed surface, never as a row-by-row replay. */
function sessionRevealActive(): boolean {
  return document.documentElement.dataset.sessionReveal === "active";
}

function installMutationWatcher(): void {
  const observer = new MutationObserver((records) => {
    const href = location.href;
    if (href !== lastLocation) {
      lastLocation = href;
      markNavigation();
    }

    // Navigation may load data asynchronously, so a fixed timeout alone is not
    // enough. Suppress the first actual chat insertion batch after navigation,
    // then immediately return to live event motion.
    const navigationBatch = navigationPending
      && records.some((record) => Array.from(record.addedNodes).some(nodeHasChatCandidates));
    if (navigationBatch) navigationPending = false;
    // A session surface that is landing is revealed as one piece by the host,
    // exactly like a navigation batch: its rows get no per-row entrance.
    const suppressNavigationBatch = navigationBatch || sessionRevealActive();

    const handover = { remaining: leaving(records, PENDING_SEND_SELECTOR) };
    const dockHandover = { remaining: leaving(records, ".agent-status-dock") };
    for (const record of records) {
      for (const node of record.addedNodes) animateAddedNode(node, suppressNavigationBatch, handover, dockHandover);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

function start(): void {
  installHistoryWatcher();
  installSendWatcher();
  installMutationWatcher();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
}
