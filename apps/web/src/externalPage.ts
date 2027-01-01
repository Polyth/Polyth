// Opening a page outside Polyth whose address is known only after the click:
// a service's sign-in page the server prepares first.
import { inPhoneApp } from "./swipeHost.ts";

interface ExternalPage {
  go(url: string): void;
  /** Nothing to show after all. */
  close(): void;
}

/**
 * Call inside the click. A phone browser opens a tab only during the click
 * itself, so it gets an empty one that is sent to the address later; the phone
 * and desktop apps hand a clicked link to the system browser at any time.
 */
export function openExternalPageLater(): ExternalPage {
  const tab = inPhoneApp() ? null : window.open("about:blank", "_blank");
  return {
    go(url) {
      if (tab && !tab.closed) {
        // The page must not reach back into Polyth.
        tab.opener = null;
        tab.location.href = url;
        return;
      }
      const link = document.createElement("a");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      document.body.append(link);
      link.click();
      link.remove();
    },
    close() { tab?.close(); },
  };
}
