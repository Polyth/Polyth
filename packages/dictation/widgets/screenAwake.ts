// Keeps the screen on while the person dictates. A phone that dims and locks
// mid-sentence hides the page, and a hidden page pauses its microphone, so
// the words after that point were never heard. The browser drops the lock
// whenever the page is hidden (another app, a rotation on some WebKit
// builds), so it is asked for again each time the page is visible.

interface ScreenWakeSentinel {
  readonly released: boolean;
  release(): Promise<void>;
}

interface ScreenWakeLock {
  request(type: "screen"): Promise<ScreenWakeSentinel>;
}

/** Hold the screen awake until the returned function is called. Where the
 *  platform has no Screen Wake Lock, or refuses it (a low battery, a frame
 *  without permission), nothing happens and dictation runs as before. */
export function keepScreenAwake(
  nav: { wakeLock?: ScreenWakeLock } | undefined = typeof navigator === "undefined" ? undefined : navigator as { wakeLock?: ScreenWakeLock },
  doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | undefined = typeof document === "undefined" ? undefined : document,
): () => void {
  const lock = nav?.wakeLock;
  if (!lock || typeof lock.request !== "function" || !doc) return () => {};
  let active = true;
  let requesting = false;
  let sentinel: ScreenWakeSentinel | null = null;

  const acquire = () => {
    if (!active || requesting || doc.visibilityState !== "visible") return;
    if (sentinel && !sentinel.released) return;
    requesting = true;
    let request: Promise<ScreenWakeSentinel>;
    try {
      request = lock.request("screen");
    } catch {
      requesting = false;
      return;
    }
    request.then((next) => {
      requesting = false;
      if (active) sentinel = next;
      else void next.release().catch(() => {});
    }, () => {
      requesting = false;
    });
  };

  doc.addEventListener("visibilitychange", acquire);
  acquire();
  return () => {
    if (!active) return;
    active = false;
    doc.removeEventListener("visibilitychange", acquire);
    const held = sentinel;
    sentinel = null;
    if (held && !held.released) void held.release().catch(() => {});
  };
}
