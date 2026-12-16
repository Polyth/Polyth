// Native-style sharing of the viewer's picture through the Web Share API
// (the system sheet in an installed or mobile shell). Shown only where the
// browser can share a file of this type: a control that cannot work is hidden.

/** Whether `navigator.share` can take an image file of this type here. */
export function canShareImageFile(mime: string, name: string): boolean {
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  if (!nav || typeof nav.share !== "function" || typeof nav.canShare !== "function" || typeof File === "undefined") return false;
  try {
    return nav.canShare({ files: [new File([], name, { type: mime })] });
  } catch {
    return false;
  }
}

/** Fetch the picture with the session's cookie and hand it to the share sheet.
 *  Resolves false when the person dismissed the sheet. */
export async function shareImageFile(url: string, name: string, mime: string): Promise<boolean> {
  const response = await fetch(url, { credentials: "include" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  const file = new File([blob], name, { type: blob.type || mime });
  try {
    await navigator.share({ files: [file] });
    return true;
  } catch (error) {
    if ((error as { name?: string }).name === "AbortError") return false;
    throw error;
  }
}
