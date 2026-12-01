// The page this surface shows, as `browser.page.actions` contributions see it.
import type { BrowserPageSnapshot } from "@polyth/contracts";
import type { WebPageHandle, WebPageSnapshot } from "@polyth/web-sdk";

export function snapshotFromDto(dto: BrowserPageSnapshot, artifactUrl: (artifactId: string) => string): WebPageSnapshot {
  return {
    id: dto.id,
    image: dto.screenshot
      ? { url: artifactUrl(dto.screenshot.id), width: dto.viewport.width, height: dto.viewport.height }
      : null,
    title: dto.title,
    url: dto.url,
    viewport: { ...dto.viewport },
    scroll: { ...dto.scroll },
    capturedAt: dto.capturedAt,
    elements: dto.elements.map(({ bounds, ...element }) => ({ ...element, rect: { ...bounds } })),
    tabId: dto.browserSessionId,
  };
}

export function createPageHandle(deps: {
  browserSessionId: string;
  request: <T>(path: string, init?: RequestInit) => Promise<T>;
  artifactUrl: (artifactId: string) => string;
  newId: () => string;
  /** A short message for the person. */
  errorText: (cause: unknown) => string;
}): WebPageHandle {
  return {
    id: deps.browserSessionId,
    async snapshot() {
      try {
        const { snapshot } = await deps.request<{ snapshot: BrowserPageSnapshot }>(
          `/api/browser/sessions/${encodeURIComponent(deps.browserSessionId)}/snapshot`,
          { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: deps.newId() }) },
        );
        return snapshotFromDto(snapshot, deps.artifactUrl);
      } catch (cause) {
        throw new Error(deps.errorText(cause), { cause });
      }
    },
  };
}
