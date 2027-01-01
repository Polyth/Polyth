import type { SettingsChangeCard } from "@polyth/contracts";
import type { PendingPermission } from "../../../apps/web/src/reduce.ts";

interface PermissionGroup {
  key: string;
  requests: PendingPermission[];
}

/** Group only identical approval subjects, and the changes of settings one chat
 * asks for, which a row lists one by one. Keep every canonical request ID so a
 * visible group decision answers each request through the normal API. */
export function groupPermissions(permissions: readonly PendingPermission[]): PermissionGroup[] {
  const groups = new Map<string, PermissionGroup>();
  const seen = new Set<string>();
  for (const request of permissions) {
    if (request.status !== "pending") continue;
    const identity = JSON.stringify([request.sessionId, request.requestId]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const subject = request.change ? "change" : [
      request.permission,
      request.tool ?? null,
      request.patterns,
      request.preview
        ? [request.preview.title, request.preview.lines, request.preview.risk ?? null]
        : null,
      [...new Set(request.allowedScopes ?? ["once", "session", "project"])].sort(),
    ];
    // A parent's mirrored cards stay separate per subagent.
    const key = JSON.stringify([request.sessionId, request.sourceSessionId ?? null, subject]);
    const group = groups.get(key);
    if (group) group.requests.push(request);
    else groups.set(key, { key, requests: [request] });
  }
  return [...groups.values()];
}

/** What these requests change: each place once, with all that changes there. */
export function changesByPlace(requests: readonly PendingPermission[]): SettingsChangeCard[] {
  const places = new Map<string, SettingsChangeCard>();
  for (const { change } of requests) {
    if (!change) continue;
    const key = JSON.stringify([change.area, change.list, change.item]);
    const rows = places.get(key)?.rows ?? [];
    const shown = new Set(rows.map((row) => JSON.stringify(row)));
    places.set(key, { ...change, rows: [...rows, ...change.rows.filter((row) => !shown.has(JSON.stringify(row)))] });
  }
  return [...places.values()];
}
