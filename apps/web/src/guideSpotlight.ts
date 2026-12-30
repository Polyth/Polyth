// Spotlight guides and "New" marks that packages show over the live shell
// (`host.onboarding.spotlight` / `host.onboarding.badge`). Pure module state:
// GuideSpotlight and GuideBadges render it, tests drive it headlessly. Like
// the interface tour, nothing here enters session history; the package that
// opened a guide keeps its own record of what the person saw.
import type { OnboardingBadge, PackageOnboardingSpotlightStep } from "@polyth/web-sdk";

/** How a guide ended: `done` (the last step's Done) or `skip` (Skip, Esc). */
export type GuideSpotlightEnd = "done" | "skip";

export interface GuideSpotlightState {
  steps: readonly PackageOnboardingSpotlightStep[];
  step: number;
  /** How many places the guide has opened. Opening one closes whatever overlay
   *  is on screen, the guide's own claim included; GuideSpotlight takes the
   *  claim back when this number has moved. */
  opened: number;
  onClose?: (reason: GuideSpotlightEnd, step: number) => void;
}

let spotlight: GuideSpotlightState | null = null;
const spotlightListeners = new Set<() => void>();

function setSpotlight(next: GuideSpotlightState | null): void {
  spotlight = next;
  for (const listener of [...spotlightListeners]) listener();
}

function endSpotlight(reason: GuideSpotlightEnd): void {
  const ended = spotlight;
  if (!ended) return;
  setSpotlight(null);
  try { ended.onClose?.(reason, ended.step); } catch { /* the owner's bookkeeping never keeps a guide open */ }
}

export const getGuideSpotlight = (): GuideSpotlightState | null => spotlight;

export function subscribeGuideSpotlight(listener: () => void): () => void {
  spotlightListeners.add(listener);
  return () => { spotlightListeners.delete(listener); };
}

const MAX_STEPS = 8;

/** Show a step, with the place it is about already open behind it. */
function showStep(next: Omit<GuideSpotlightState, "opened">, opened: number): void {
  const place = next.steps[next.step]?.place;
  // Counted before it opens: what the opening closes must not read as another
  // overlay taking over.
  setSpotlight({ ...next, opened: place && guidePlaces.has(place) ? opened + 1 : opened });
  if (place) openGuidePlace(place);
}

/** Open a guide; false when it has no usable step or one is already open. */
export function openGuideSpotlight(
  steps: readonly PackageOnboardingSpotlightStep[],
  onClose?: (reason: GuideSpotlightEnd, step: number) => void,
): boolean {
  if (spotlight) return false;
  const usable = steps
    .filter((step) => step && typeof step.title === "string" && typeof step.body === "string")
    .slice(0, MAX_STEPS)
    .map((step) => ({ ...step, anchors: Array.isArray(step.anchors) ? step.anchors.filter((a) => typeof a === "string") : [] }));
  if (!usable.length) return false;
  showStep({ steps: usable, step: 0, ...(onClose ? { onClose } : {}) }, 0);
  return true;
}

export function setGuideSpotlightStep(step: number): void {
  if (!spotlight) return;
  const clamped = Math.max(0, Math.min(step, spotlight.steps.length - 1));
  if (clamped !== spotlight.step) showStep({ ...spotlight, step: clamped }, spotlight.opened);
}

export function nextGuideSpotlightStep(): void {
  if (!spotlight) return;
  if (spotlight.step >= spotlight.steps.length - 1) endSpotlight("done");
  else showStep({ ...spotlight, step: spotlight.step + 1 }, spotlight.opened);
}

/** Skip, Esc or another overlay taking over. */
export function closeGuideSpotlight(): void {
  endSpotlight("skip");
}

// ---- places ------------------------------------------------------------------
// A step names the place its control is in (`agents/plan`), and whoever owns
// that place opens it. The step is shown either way: with no control on screen
// its caption stands in the middle.

const PLACE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/;
const guidePlaces = new Map<string, () => boolean>();

/** Register how a place opens; the same id replaces it. */
export function registerGuidePlace(id: string, open: () => boolean): () => void {
  if (!PLACE_ID_RE.test(id)) return () => {};
  guidePlaces.set(id, open);
  return () => { if (guidePlaces.get(id) === open) guidePlaces.delete(id); };
}

function openGuidePlace(id: string): boolean {
  try { return guidePlaces.get(id)?.() ?? false; } catch { return false; }
}

// ---- guide links -------------------------------------------------------------
// A message can carry `[Show me](polyth://guide/<id>)`: the link becomes a
// button that opens the guide a package registered under that id. Ids are the
// package's own (Start uses its news keys, `<packageId>/<itemId>`). An id
// nobody registered (package off, guide retired) renders as plain text.

export const GUIDE_LINK_RE = /^polyth:\/\/guide\/([a-z0-9][a-z0-9._-]{0,63}(?:\/[a-z0-9][a-z0-9._-]{0,63})?)$/;

const guideLinks = new Map<string, () => boolean>();
const guideLinkListeners = new Set<() => void>();
let guideLinkVersion = 0;

function notifyGuideLinks(): void {
  guideLinkVersion += 1;
  for (const listener of [...guideLinkListeners]) listener();
}

export const getGuideLinkVersion = (): number => guideLinkVersion;

export function subscribeGuideLinks(listener: () => void): () => void {
  guideLinkListeners.add(listener);
  return () => { guideLinkListeners.delete(listener); };
}

/** Register what `polyth://guide/<id>` opens; the same id replaces it. */
export function registerGuideLink(id: string, open: () => boolean): () => void {
  if (!GUIDE_LINK_RE.test(`polyth://guide/${id}`)) return () => {};
  guideLinks.set(id, open);
  notifyGuideLinks();
  return () => {
    if (guideLinks.get(id) !== open) return;
    guideLinks.delete(id);
    notifyGuideLinks();
  };
}

export const hasGuideLink = (id: string): boolean => guideLinks.has(id);

/** Open the guide behind a link; false when none is registered or it refused. */
export function openGuideLink(id: string): boolean {
  const open = guideLinks.get(id);
  if (!open) return false;
  try { return open(); } catch { return false; }
}

// ---- "New" marks -------------------------------------------------------------

const badges = new Map<string, OnboardingBadge>();
const badgeListeners = new Set<() => void>();
let badgeList: readonly OnboardingBadge[] = [];

function notifyBadges(): void {
  badgeList = [...badges.values()];
  for (const listener of [...badgeListeners]) listener();
}

export const getGuideBadges = (): readonly OnboardingBadge[] => badgeList;

export function subscribeGuideBadges(listener: () => void): () => void {
  badgeListeners.add(listener);
  return () => { badgeListeners.delete(listener); };
}

/** Pin a mark; the same id replaces it. The returned function removes it
 *  unless a newer mark took the id. */
export function registerGuideBadge(badge: OnboardingBadge): () => void {
  if (!badge.id || !badge.anchors?.length) return () => {};
  badges.set(badge.id, badge);
  notifyBadges();
  return () => {
    if (badges.get(badge.id) !== badge) return;
    badges.delete(badge.id);
    notifyBadges();
  };
}

/** The person met the marked feature: drop the mark, then tell its owner. */
export function seeGuideBadge(id: string): void {
  const badge = badges.get(id);
  if (!badge) return;
  badges.delete(id);
  notifyBadges();
  try { badge.onSeen?.(); } catch { /* the owner's bookkeeping never keeps a mark */ }
}

export function resetGuideForTest(): void {
  spotlight = null;
  badges.clear();
  badgeList = [];
  guideLinks.clear();
  guidePlaces.clear();
}
