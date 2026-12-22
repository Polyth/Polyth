// Polyth service worker: web push display, authenticated intervention actions,
// and deep links back into the installed app. Plain JS on purpose — this file
// is copied verbatim to dist/ and runs outside the bundle. It never caches
// session data or credentials.

const ACTIONS = {
  open: "polyth:open",
  permissionOnce: "polyth:permission-once",
  permissionReject: "polyth:permission-reject",
  questionReject: "polyth:question-reject",
  questionPrefix: "polyth:question-",
  noticePrefix: "polyth:notice:",
};

const NOTICE_ACTION_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Buttons a notice offers: the server sends them only while unexpired. */
function noticeButtons(payload) {
  if (typeof payload.notificationId !== "string" || !payload.notificationId || !Array.isArray(payload.actions)) return [];
  return payload.actions
    .filter((a) => a && typeof a.id === "string" && NOTICE_ACTION_ID.test(a.id)
      && typeof a.title === "string" && a.title && (a.mode === "background" || a.mode === "open"))
    .slice(0, 2);
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

function quickAnswers(payload) {
  return Array.isArray(payload.quickAnswers)
    ? payload.quickAnswers.filter((item) =>
        item && typeof item.title === "string"
        && item.answers && typeof item.answers === "object" && !Array.isArray(item.answers))
    : [];
}

function notificationActions(payload) {
  const buttons = noticeButtons(payload);
  if (buttons.length > 0) {
    return buttons.map((a) => ({ action: `${ACTIONS.noticePrefix}${a.id}`, title: a.title }));
  }
  if (!payload.requestId) return [];
  if (payload.kind === "permission") {
    return [
      { action: ACTIONS.permissionOnce, title: "Allow once" },
      { action: ACTIONS.permissionReject, title: "Deny" },
    ];
  }
  if (payload.kind !== "question") return [];
  const answers = quickAnswers(payload);
  if (answers.length > 0 && answers.length <= 2) {
    return answers.map((answer, index) => ({
      action: `${ACTIONS.questionPrefix}${index}`,
      title: answer.title,
    }));
  }
  return [
    { action: ACTIONS.open, title: "Answer" },
    { action: ACTIONS.questionReject, title: "Reject" },
  ];
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    /* non-JSON payload: show the generic notification below */
  }
  event.waitUntil((async () => {
    // Visibility handling: a visible window already runs the in-page
    // notifier — showing the push copy would double-notify.
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // Explicit Settings → Send test must be observable even while Polyth is
    // open; ordinary pushes still defer to the foreground in-page notifier.
    if (payload.test !== true && wins.some((c) => c.visibilityState === "visible")) return;
    const people = await peopleStack(payload);
    await self.registration.showNotification(people ? people.title : payload.title || "Polyth", {
      body: people ? people.body : payload.body || "",
      tag: payload.tag || "polyth",
      // A chat keeps one notification; each new message in it alerts again.
      ...(people ? { renotify: true } : {}),
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      actions: notificationActions(payload),
      data: {
        sessionId: payload.sessionId || "",
        kind: payload.kind || "",
        requestId: payload.requestId || "",
        quickAnswers: quickAnswers(payload),
        projectId: typeof payload.projectId === "string" ? payload.projectId : "",
        notificationId: typeof payload.notificationId === "string" ? payload.notificationId : "",
        noticeActions: noticeButtons(payload).map((a) => ({ id: a.id, mode: a.mode })),
        noticeTap: typeof payload.noticeTap === "string" && NOTICE_ACTION_ID.test(payload.noticeTap) ? payload.noticeTap : "",
        ...(people ? { lines: people.lines, count: people.count } : {}),
      },
    });
  })());
});

/** People's messages share one notification per chat (the server tags them
 *  `polyth-people-<session>`). A burst stacks its newest lines under the chat
 *  title instead of piling up one alert per message. */
async function peopleStack(payload) {
  if ((payload.kind !== "message" && payload.kind !== "mention") || !payload.tag || typeof payload.line !== "string") return null;
  let earlier = [];
  let count = 1;
  try {
    const [shown] = await self.registration.getNotifications({ tag: payload.tag });
    if (shown && shown.data && Array.isArray(shown.data.lines)) {
      earlier = shown.data.lines.filter((line) => typeof line === "string");
      count = (Number.isInteger(shown.data.count) ? shown.data.count : earlier.length) + 1;
    }
  } catch {
    /* no notification list here: show this message on its own */
  }
  const lines = [...earlier, payload.line].slice(-5);
  if (count === 1) return { title: payload.title || "Polyth", body: payload.body || "", lines, count };
  const chat = typeof payload.chat === "string" && payload.chat ? payload.chat : payload.title || "Polyth";
  return { title: `${chat} · ${count} new messages`, body: lines.join("\n"), lines, count };
}

async function openSession(sessionId) {
  const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const win = wins[0];
  if (win) {
    await win.focus();
    if (sessionId) win.postMessage({ type: "polyth:open-session", sessionId });
    return;
  }
  await self.clients.openWindow(sessionId ? `/?session=${encodeURIComponent(sessionId)}` : "/");
}

/** A notice with a project and no chat: an open window moves to the project,
 *  otherwise Polyth starts there. */
async function openProject(projectId, notificationId) {
  const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const win = wins[0];
  if (win) {
    await win.focus();
    win.postMessage({ type: "polyth:open-target", projectId, notificationId });
    return;
  }
  await self.clients.openWindow(`/?project=${encodeURIComponent(projectId)}`);
}

/** Where a notification's body tap leads: its chat, else its project. */
function openNotice(data) {
  const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
  const projectId = typeof data.projectId === "string" ? data.projectId : "";
  const notificationId = typeof data.notificationId === "string" ? data.notificationId : "";
  if (!sessionId && projectId) return openProject(projectId, notificationId);
  return openSession(sessionId);
}

/** An `open` button: the page performs the request and shows the result. The
 *  window is opened straight from the click, never after an awaited fetch. */
async function openNoticeAction(notificationId, actionId) {
  const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const win = wins[0];
  if (win) {
    await win.focus();
    win.postMessage({ type: "polyth:notice-action", notificationId, actionId });
    return;
  }
  await self.clients.openWindow(`/?notice=${encodeURIComponent(notificationId)}&noticeAction=${encodeURIComponent(actionId)}`);
}

/** A `background` button: any 200 settles it (the outcome is the server's).
 *  A network error or other status opens Polyth at the notification. */
async function backgroundNoticeAction(notificationId, actionId) {
  try {
    const response = await fetch(`/api/notifications/${encodeURIComponent(notificationId)}/actions/${encodeURIComponent(actionId)}`, {
      method: "POST",
      credentials: "same-origin",
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

function responseRequest(action, data) {
  const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
  const requestId = typeof data.requestId === "string" ? data.requestId : "";
  if (!sessionId || !requestId) return null;
  const session = encodeURIComponent(sessionId);
  const request = encodeURIComponent(requestId);
  if (action === ACTIONS.permissionOnce || action === ACTIONS.permissionReject) {
    return {
      url: `/api/sessions/${session}/permission/${request}`,
      body: { reply: action === ACTIONS.permissionOnce ? "once" : "reject" },
    };
  }
  if (action === ACTIONS.questionReject) {
    return {
      url: `/api/sessions/${session}/question/${request}/reject`,
      body: null,
    };
  }
  if (action.startsWith(ACTIONS.questionPrefix)) {
    const index = Number(action.slice(ACTIONS.questionPrefix.length));
    const answer = Array.isArray(data.quickAnswers) ? data.quickAnswers[index] : undefined;
    if (!Number.isInteger(index) || index < 0 || !answer || typeof answer.answers !== "object") return null;
    return {
      url: `/api/sessions/${session}/question/${request}`,
      body: { answers: answer.answers },
    };
  }
  return null;
}

async function sendResponse(action, data) {
  const request = responseRequest(action, data);
  if (!request) return false;
  const response = await fetch(request.url, {
    method: "POST",
    credentials: "same-origin",
    ...(request.body === null ? {} : {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request.body),
    }),
  });
  if (!response.ok) throw new Error(`intervention response failed (${response.status})`);
  return true;
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
  event.waitUntil((async () => {
    if (event.action && event.action.startsWith(ACTIONS.noticePrefix)) {
      const actionId = event.action.slice(ACTIONS.noticePrefix.length);
      const notificationId = typeof data.notificationId === "string" ? data.notificationId : "";
      const offered = Array.isArray(data.noticeActions) ? data.noticeActions.find((a) => a && a.id === actionId) : undefined;
      if (notificationId && offered) {
        if (offered.mode === "open") return openNoticeAction(notificationId, actionId);
        if (await backgroundNoticeAction(notificationId, actionId)) return;
      }
      await openNotice(data);
      return;
    }
    try {
      if (event.action && event.action !== ACTIONS.open && await sendResponse(event.action, data)) return;
    } catch {
      // Expired auth, a stale request, or a network failure must never be
      // reported as success. Open the owning session so the user can retry or
      // authenticate; the server has not rerouted the request.
    }
    // A body tap on a notice with a tap action opens what that action names.
    if (!event.action && typeof data.noticeTap === "string" && data.noticeTap
      && typeof data.notificationId === "string" && data.notificationId && NOTICE_ACTION_ID.test(data.noticeTap)) {
      return openNoticeAction(data.notificationId, data.noticeTap);
    }
    await openNotice({ ...data, sessionId });
  })());
});
