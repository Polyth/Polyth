// Driver seam: the session manager drives a page through this contract.
// chromium.ts implements it with playwright-core; fake.ts implements it
// in-memory for tests and for demo mode without a real engine.
import type { BrowserColorScheme, BrowserTarget, JsonObject } from "@polyth/contracts";

export interface DriverPageEvent {
  kind: "console" | "navigation" | "download-blocked" | "popup-blocked" | "crash" | "network";
  message?: string;
  url?: string;
  level?: string;
}

export interface DriverObservation {
  url: string;
  title: string;
  /** Visible text; password input values must never be included. */
  text: string;
  /** Roles, names, states and structure; never a field's value, and no text
   *  that only repeats `text`. */
  accessibilityDigest: string;
}

export interface DriverNav {
  url: string;
  title: string;
}

export interface DriverPage {
  goto(url: string): Promise<DriverNav>;
  back(): Promise<DriverNav>;
  forward(): Promise<DriverNav>;
  reload(): Promise<DriverNav>;
  stop(): Promise<void>;
  /** Activate the target and return focused/hit-test metadata when available. */
  click(target: BrowserTarget): Promise<JsonObject | void>;
  /** Describe the element at viewport coordinates without mutating the page. */
  point(point: { x: number; y: number }): Promise<JsonObject>;
  type(target: BrowserTarget, text: string, submit?: boolean): Promise<void>;
  /** Insert text at the focused element's caret without clearing its value. */
  insertText(text: string): Promise<void>;
  press(key: string): Promise<JsonObject | void>;
  /** Quote and bounds for the DOM range between two viewport points. */
  textRange?(start: { x: number; y: number }, end: { x: number; y: number }): Promise<{
    quote: string;
    rect?: { x: number; y: number; width: number; height: number };
  }>;
  scroll(x: number, y: number, target?: BrowserTarget): Promise<void>;
  select(target: BrowserTarget, value: string): Promise<void>;
  wait(condition: "network-idle" | "selector", value?: string, timeoutMs?: number): Promise<void>;
  resize(viewport: { width: number; height: number }): Promise<void>;
  emulateColorScheme(colorScheme: BrowserColorScheme): Promise<void>;
  inspect(selector: string): Promise<JsonObject>;
  /** Return viewport bounds for a semantic target without mutating the page. */
  targetRect?(target: BrowserTarget): Promise<{ x: number; y: number; width: number; height: number } | null>;
  /** The viewport as an image. `quality` (JPEG, 1-100) is a wish a driver may
   *  ignore; the default suits pictures a model reads. `selector` takes one
   *  element instead, `fullPage` the page from top to bottom; `note` says what
   *  the picture leaves out of what was asked. */
  screenshot(options?: { quality?: number; fullPage?: boolean; selector?: string }): Promise<{ data: Uint8Array; mime: string; note?: string }>;
  /** Run an agent's script in the page and return its answer as JSON text
   *  (`pageScript.ts`). The service decides which pages it may run on. */
  evaluate?(script: string, options: { origin: string; timeoutMs: number }): Promise<string | undefined>;
  /** Start/stop a live CDP screencast. Frames are acknowledged by the driver
   *  and delivered through this callback; the service applies its own pacing
   *  and newest-only retention. */
  startScreencast?(opts: { quality: number; maxWidth: number; maxHeight: number }): Promise<void>;
  stopScreencast?(): Promise<void>;
  onFrame?(cb: (frame: DriverFrame) => void): () => void;
  /** Optional clipped screenshot for area context crops. */
  screenshotClip?(clip: { x: number; y: number; width: number; height: number }): Promise<{ data: Uint8Array; mime: string }>;
  /** Elements and visible text intersecting a viewport pixel rectangle. */
  queryRegion?(region: { x: number; y: number; width: number; height: number }): Promise<{
    elements: Array<{
      selector?: string;
      tag?: string;
      role?: string;
      name?: string;
      text?: string;
      attributes?: Record<string, string>;
      bounds?: { x: number; y: number; width: number; height: number };
    }>;
    text: string;
  }>;
  /** Scroll offset and visible elements of the top document, for page
   *  snapshots. At most `max` elements; `0` reads the scroll offset alone. */
  elements?(max: number): Promise<{ scroll: { x: number; y: number }; elements: JsonObject[] }>;
  /** The size the page is laid out at now (CSS px): a shown Desktop page has
   *  its window's size, not the one asked for. `shown` is true only there. */
  layoutViewport?(): Promise<{ width: number; height: number; shown?: boolean }>;
  /** `maxAccessibilityChars` is a wish; an engine may return more. */
  observe(selector?: string, options?: { maxAccessibilityChars?: number }): Promise<DriverObservation>;
  current(): DriverNav;
  onEvent(cb: (ev: DriverPageEvent) => void): () => void;
  close(): Promise<void>;
  /** Native Desktop pages only: the view id the local window places live. */
  readonly nativeViewId?: string;
  /** Native Desktop pages only: a window started or stopped showing the live
   * page, and the page's size after that (CSS px), when known. */
  onNativeShown?(cb: (state: { shown: boolean; width?: number; height?: number }) => void): () => void;
}

export interface DriverFrame {
  data: Uint8Array;
  mime: string;
  width?: number;
  height?: number;
}

export interface DriverOpenOptions {
  width: number;
  height: number;
  deviceScaleFactor: number;
  colorScheme: BrowserColorScheme;
  /** Called for every navigation hop (incl. redirects); throw to block. */
  guardNavigation: (url: string) => Promise<void>;
  /** Called for every HTTP(S) subresource and WebSocket egress. */
  guardNetworkEgress?: (url: string) => Promise<void>;
  /** Persistent storage for drivers that keep sign-ins (the native Desktop
   * driver). Engines without persistence ignore it. */
  profileDir?: string;
}

export interface BrowserDriver {
  engine: "chromium" | "fake";
  /** True for the native Desktop driver: pages are real views of this app. */
  readonly native?: boolean;
  open(opts: DriverOpenOptions): Promise<DriverPage>;
  /** Release the shared browser process after all page contexts are closed. */
  close(): Promise<void>;
}
