/** The host's local client diagnostics ring. Always on and cheap: a bounded
 *  in-memory array, no serialisation, nothing sent anywhere. Readers (web
 *  packages through `host.diagnostics`) get events already redacted. */
import type { ClientDiagnosticEvent, ClientDiagnosticKind, Unregister } from "@polyth/web-sdk";
import { redactData } from "./redact.ts";

const RING_SIZE = 500;

type Listener = (event: ClientDiagnosticEvent) => void;

const ring: ClientDiagnosticEvent[] = [];
const listeners = new Set<Listener>();
let seq = 0;
// A listener or a console wrapper that records while an event is being
// recorded would recurse (console.error -> record -> listener -> ...).
let recording = false;

export function recordClientDiagnostic(
  kind: ClientDiagnosticKind,
  name: string,
  data?: Readonly<Record<string, unknown>>,
): void {
  if (recording) return;
  recording = true;
  try {
    seq += 1;
    const clean = data ? redactData(data) : undefined;
    const event: ClientDiagnosticEvent = Object.freeze({
      seq,
      at: Date.now(),
      kind,
      name,
      ...(clean && Object.keys(clean).length > 0 ? { data: Object.freeze(clean) } : {}),
    });
    ring.push(event);
    if (ring.length > RING_SIZE) ring.shift();
    for (const listener of listeners) {
      try { listener(event); } catch { /* a reader's failure is its own */ }
    }
  } finally {
    recording = false;
  }
}

/** Delivers the current ring (oldest first), then every new event. */
export function subscribeClientDiagnostics(listener: Listener): Unregister {
  const backlog = ring.slice();
  recording = true;
  try {
    for (const event of backlog) {
      try { listener(event); } catch { /* see above */ }
    }
  } finally {
    recording = false;
  }
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function clientDiagnosticEvents(): readonly ClientDiagnosticEvent[] {
  return ring.slice();
}

export function resetClientDiagnosticsForTest(): void {
  ring.length = 0;
  listeners.clear();
  seq = 0;
  recording = false;
}
