import type { ClientDiagnosticKind } from "@polyth/web-sdk";

/** Frames between a device and the hub. Everything a device sends is
 *  untrusted: each frame is validated strictly and unknown fields dropped. */

export type DiagnosticValue = string | number | boolean | null;

/** Structural copy of the web-sdk `ClientDiagnosticEvent` (type-only import
 *  of the kind keeps the list below in step with the SDK at compile time). */
export interface DiagnosticEvent {
  seq: number;
  at: number;
  kind: ClientDiagnosticKind;
  name: string;
  data?: Record<string, DiagnosticValue>;
}

export interface StoredEvent extends DiagnosticEvent {
  /** Server-assigned, monotonic per stream. */
  serverSeq: number;
  priorPage?: true;
}

export type ClientFrame =
  | { type: "hello"; platform: string; build: string; label?: string }
  | { type: "events"; events: DiagnosticEvent[]; priorPage: boolean }
  | { type: "snapshot"; snapshot: Record<string, unknown> }
  | { type: "stop" };

export type ServerFrame =
  | { type: "welcome"; expiresAt: number }
  | { type: "snapshot/request" }
  | { type: "read" }
  | { type: "expired" }
  | { type: "stopped" };

const KIND_MAP: Record<ClientDiagnosticKind, true> = {
  sync: true, route: true, send: true, lifecycle: true, viewport: true, console: true, error: true, http: true,
};
export const DIAGNOSTIC_KINDS: readonly string[] = Object.keys(KIND_MAP);

export const MAX_EVENTS_PER_FRAME = 200;
export const MAX_SNAPSHOT_BYTES = 64 * 1024;
export const MAX_FRAME_BYTES = 128 * 1024;
const MAX_NAME = 64;
const MAX_VALUE = 1024;
const MAX_DATA_KEYS = 32;
const MAX_PLATFORM = 64;
const MAX_BUILD = 64;
const MAX_LABEL = 128;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function cleanEvent(value: unknown): DiagnosticEvent | null {
  if (!isRecord(value)) return null;
  const { seq, at, kind, name, data } = value;
  if (typeof seq !== "number" || !Number.isFinite(seq)) return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  if (typeof kind !== "string" || !DIAGNOSTIC_KINDS.includes(kind)) return null;
  if (typeof name !== "string") return null;
  const event: DiagnosticEvent = { seq, at, kind: kind as ClientDiagnosticKind, name: name.slice(0, MAX_NAME) };
  if (isRecord(data)) {
    const clean: Record<string, DiagnosticValue> = {};
    let count = 0;
    for (const [key, item] of Object.entries(data)) {
      if (count >= MAX_DATA_KEYS) break;
      if (typeof item === "string") clean[key.slice(0, MAX_NAME)] = item.slice(0, MAX_VALUE);
      else if (typeof item === "number" && Number.isFinite(item)) clean[key.slice(0, MAX_NAME)] = item;
      else if (typeof item === "boolean" || item === null) clean[key.slice(0, MAX_NAME)] = item;
      else continue; // objects, arrays, undefined, NaN: dropped
      count += 1;
    }
    if (count > 0) event.data = clean;
  }
  return event;
}

/** Parse one raw client frame; `null` means non-conforming (close 1003). */
export function parseClientFrame(raw: string): ClientFrame | null {
  if (raw.length > MAX_FRAME_BYTES) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!isRecord(value)) return null;
  switch (value.type) {
    case "hello": {
      if (typeof value.platform !== "string" || typeof value.build !== "string") return null;
      if (value.label !== undefined && typeof value.label !== "string") return null;
      return {
        type: "hello",
        platform: value.platform.slice(0, MAX_PLATFORM),
        build: value.build.slice(0, MAX_BUILD),
        ...(value.label !== undefined ? { label: value.label.slice(0, MAX_LABEL) } : {}),
      };
    }
    case "events": {
      if (!Array.isArray(value.events) || value.events.length > MAX_EVENTS_PER_FRAME) return null;
      if (value.priorPage !== undefined && typeof value.priorPage !== "boolean") return null;
      const events: DiagnosticEvent[] = [];
      for (const item of value.events) {
        const event = cleanEvent(item);
        if (!event) return null;
        events.push(event);
      }
      return { type: "events", events, priorPage: value.priorPage === true };
    }
    case "snapshot": {
      if (!isRecord(value.snapshot)) return null;
      if (JSON.stringify(value.snapshot).length > MAX_SNAPSHOT_BYTES) return null;
      return { type: "snapshot", snapshot: value.snapshot };
    }
    case "stop":
      return { type: "stop" };
    default:
      return null;
  }
}
