// Web push routes. All behind the auth gate like the rest of /api: only
// an authorized page can register its own browser subscription. The public
// VAPID key is not a secret, but there is no reason to hand it out unauthed.
import type { RouteHandler } from "../http.ts";
import type { PushService } from "../push.ts";
import { buildPushPayload } from "../push.ts";
import { presenceDeviceKey } from "../devicePresence.ts";

export function pushRoutes(push: PushService): RouteHandler {
  return async (rc) => {
    const { path, method } = rc;
    if (!path.startsWith("/api/push/")) return false;
    const account = { userId: rc.space.userId, spaceId: rc.space.spaceId };

    if (path === "/api/push/key" && method === "GET") {
      rc.json(200, { publicKey: push.publicKey(), subscriptions: push.count(account) });
      return true;
    }
    if (path === "/api/push/subscribe" && method === "POST") {
      const b = await rc.body();
      // The same device key the page reports presence under, so an alert
      // skips this browser while its person works on another device.
      push.subscribe(account, b, presenceDeviceKey(rc.principal, b.clientId));
      rc.json(200, { ok: true, subscriptions: push.count(account) });
      return true;
    }
    if (path === "/api/push/subscribe" && method === "DELETE") {
      const b = await rc.body();
      const removed = push.unsubscribe(account, String(b.endpoint ?? ""));
      rc.json(200, { ok: removed, subscriptions: push.count(account) });
      return true;
    }
    if (path === "/api/push/presence" && method === "POST") {
      // Whether this window is on screen, so an alert is not pushed to a
      // device that is showing it. Unknown and foreign endpoints answer alike.
      const b = await rc.body();
      const ok = push.reportPresence(account, { endpoint: b.endpoint, windowId: b.windowId, visible: b.visible });
      rc.json(ok ? 200 : 404, { ok });
      return true;
    }
    if (path === "/api/push/test" && method === "POST") {
      // The caller may name its own endpoint so it learns whether *its*
      // subscription expired; other devices' endpoints never leave the server.
      const b = await rc.body();
      const own = typeof b.endpoint === "string" ? b.endpoint : "";
      const r = await push.send(account, buildPushPayload("completed", {
        sessionId: "",
        sessionTitle: "Test notification",
        statusText: "push is working",
        test: true,
      }));
      rc.json(200, {
        sent: r.sent,
        dropped: r.dropped,
        failed: r.failed,
        ownDropped: own !== "" && r.droppedEndpoints.includes(own),
      });
      return true;
    }
    return false;
  };
}
