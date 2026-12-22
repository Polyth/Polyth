// Whether this device is without a network now. What is sent meanwhile waits
// for it instead of failing.
import { useSyncExternalStore } from "react";
import { getSyncStatus, subscribeSyncStatus } from "../../../apps/web/src/init.ts";

const isOffline = (): boolean => getSyncStatus() === "offline" || (typeof navigator !== "undefined" && navigator.onLine === false);

function subscribe(listener: () => void): () => void {
  const stop = subscribeSyncStatus(listener);
  // The device knows it before the connection does.
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => { stop(); window.removeEventListener("online", listener); window.removeEventListener("offline", listener); };
}

export const useOffline = (): boolean => useSyncExternalStore(subscribe, isOffline, () => false);

/** Settles once there is a network; at once when there is one. */
export function whenOnline(): Promise<void> {
  if (!isOffline()) return Promise.resolve();
  return new Promise((done) => {
    const stop = subscribe(() => {
      if (isOffline()) return;
      stop();
      done();
    });
  });
}
