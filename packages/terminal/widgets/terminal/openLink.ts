// Opening a URL printed in the terminal outside the app.

const OPENABLE = /^(?:https?|ftp|file|mailto):/i;

/** Whether a terminal URL may be opened (no javascript:, data: and the like). */
export function openableUrl(url: string | undefined): url is string {
  return typeof url === "string" && OPENABLE.test(url);
}

/**
 * Open `url` in a new tab or the system browser. A real anchor click rather
 * than `window.open`: the native phone shell sends anchor clicks to the
 * system browser sheet, while `window.open` from its web view is not routed
 * there; browsers and the desktop shell open a new tab/browser either way.
 * Call it from the user's tap or click so the browser allows the new tab.
 */
export function openTerminalUrl(url: string, doc: Document = document): boolean {
  if (!openableUrl(url) || !doc.body) return false;
  const anchor = doc.createElement("a");
  anchor.href = url;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.hidden = true;
  doc.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
  return true;
}
