/**
 * Elements whose motion is already owned: a row chatMotion animated, or one a
 * rewind choreography (rewindMotion.ts) is moving. The arrival observer never
 * layers a second entrance over a claimed element.
 *
 * Deliberately side-effect free, unlike chatMotion.ts (which installs global
 * watchers on import), so the Timeline can claim rows without pulling those
 * watchers into its own import graph.
 */
export const timelineMotionClaims = new WeakSet<HTMLElement>();

export function claimTimelineMotion(element: HTMLElement): void {
  timelineMotionClaims.add(element);
}

/** WAAPI id of chatMotion's row entrance. A glide that moves the same row
 *  takes over its transform and leaves the entrance an opacity-only fade. */
export const TIMELINE_ENTRANCE_ANIMATION_ID = "chat-entrance";
