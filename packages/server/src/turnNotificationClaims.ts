// Packages that tell of their own sessions in place of the host
// (`SESSION_ATTENTION_SERVICE.claimTurnNotifications`). What a package said it
// will tell later is held here until it has: if the package goes away first,
// the host tells it after all.
import type { ServerSessionAttention } from "@polyth/plugins";

type Claim = NonNullable<ServerSessionAttention["claimTurnNotifications"]>;
export type AttentionRequest = Parameters<NonNullable<NonNullable<Parameters<Claim>[1]>["attention"]>>[0];

export function createTurnNotificationClaims<Request extends AttentionRequest>(deps: {
  /** Such a request of the session still waits for an answer. */
  open(request: Request): Promise<boolean>;
  /** The host's own notice, past every claim. */
  announce(request: Request): void;
  /** The server stops: its packages come back with it and go on by themselves. */
  stopping(): boolean;
}) {
  interface Entry { owns: Parameters<Claim>[0]; attention?: (request: AttentionRequest) => "held" | "done" | false; held: Map<string, Request> }
  const claims = new Set<Entry>();
  const failed = (error: unknown): false => { console.error("[polyth] turn notification claim failed", error); return false; };
  const release = async (request: Request): Promise<void> => {
    // Unknown counts as open: one too many rather than one lost.
    if (await deps.open(request).catch(() => true)) deps.announce(request);
  };
  return {
    claim: ((owns, options) => {
      const entry: Entry = { owns, ...(options?.attention ? { attention: options.attention } : {}), held: new Map() };
      claims.add(entry);
      return {
        told(sessionId) {
          for (const [key, request] of entry.held) if (request.sessionId === sessionId) entry.held.delete(key);
        },
        dispose() {
          if (!claims.delete(entry) || deps.stopping()) return;
          const left = [...entry.held.values()];
          entry.held.clear();
          for (const request of left) void release(request);
        },
      };
    }) satisfies Claim as Claim,
    turn(sessionId: string): boolean {
      for (const { owns } of claims) try { if (owns(sessionId)) return true; } catch (error) { failed(error); }
      return false;
    },
    /** A package tells of this request; the host stays silent. */
    attention(request: Request): boolean {
      for (const { attention, held } of claims) {
        if (!attention) continue;
        const key = `${request.sessionId}:${request.kind}`;
        // Before the call: a package may tell of it at once.
        const before = held.get(key);
        held.set(key, request);
        let answer: "held" | "done" | false;
        try { answer = attention({ sessionId: request.sessionId, kind: request.kind, ...(request.requestId ? { requestId: request.requestId } : {}) }); } catch (error) { answer = failed(error); }
        if (answer === "held") return true;
        if (answer === "done" || !before) held.delete(key); else held.set(key, before);
        if (answer === "done") return true;
      }
      return false;
    },
  };
}
