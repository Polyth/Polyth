export const WATCH_PACKAGE_ID = "watch";
export const WATCH_PATH = "/api/watch";
/** Every answer stays under this many bytes of JSON. */
export const ANSWER_MAX_BYTES = 48 * 1024;
export const JSON_BODY_MAX = 16 * 1024;
export const AUDIO_BODY_MAX = 2 * 1024 * 1024;
/** The route rule's ceiling (2.1 MiB); the handler itself refuses over 2 MiB. */
export const AUDIO_RULE_MAX = Math.floor(2.1 * 1024 * 1024);

export interface WatchChatRow {
  id: string;
  title: string;
  projectName?: string;
  state: "attention" | "working" | "error" | "idle";
  updatedAt: number;
  preview?: string;
}

export interface WatchMessage { seq: number; role: "user" | "assistant"; text: string; truncated?: true }
export interface WatchRequest { id: string; title: string; detail?: string; answerable: boolean }

/** A plain failure with the code the route maps to a status. */
export const watchError = (code: "not-found" | "invalid" | "conflict" | "unavailable", message: string = code): Error =>
  Object.assign(new Error(message), { code });
