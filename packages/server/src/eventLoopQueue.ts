/**
 * Long synchronous passes, each in an event-loop turn of its own.
 *
 * Reading every chat of a project is one uninterrupted pass, and several
 * callers often want it at the same moment: a usage report, a checkout status,
 * a cleanup, an agent's tool. Awaiting promises that are already settled never
 * returns to the event loop, so their passes ran back to back as one long
 * stall. A caller awaits its turn before it reads anything: sockets and timers
 * are served between two passes, and each still sees the newest rows.
 */
export function createEventLoopQueue(): () => Promise<void> {
  let last: Promise<void> = Promise.resolve();
  return () => {
    last = last.then(() => new Promise<void>((resolve) => { setImmediate(resolve); }));
    return last;
  };
}
