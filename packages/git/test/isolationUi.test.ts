import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { IsolationStatusDto, SessionIsolation, SessionProjection } from "@polyth/contracts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node,
});
// These cases cover logic, not motion (the motion modules have their own
// tests). happy-dom implements Element.animate, so run them with the
// product's reduce-animations setting, as before it did.
dom.document.documentElement.dataset.reduceAnimations = "true";
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", {
  configurable: true,
  value: (callback: FrameRequestCallback) => { callback(0); return 1; },
});
Object.defineProperty(globalThis, "cancelAnimationFrame", {
  configurable: true,
  value: () => {},
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { activateSession, getState, seedSessionCache, upsertSession } = await import("../../../apps/web/src/store.ts");
const { IsolationLock, IsolationCard, IsolationListBadge } = await import("../widgets/IsolationCard.tsx");
const { tr } = await import("../../../apps/web/src/i18n/index.ts");
const { api } = await import("@polyth/session/web-api");
const wait = () => new Promise((resolve) => setTimeout(resolve, 0));
const base = {
  kind: "git-worktree" as const, worktreePath: "/repo-isolated", worktreeBranch: "polyth/isolate/test",
  targetBranch: "main", targetPath: "/repo", originPath: "/repo", baseCommit: "base", createdAt: "today",
};
const projection = (id: string, isolation: SessionIsolation, extra: Partial<SessionProjection> = {}): SessionProjection => ({
  id, projectId: "ui-test", title: id, status: "idle", createdAt: 1, updatedAt: 1, isolation, ...extra,
});
const readySuggestion = {
  eligible: true, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "rev",
};
async function mount(session: SessionProjection) {
  seedSessionCache(session);
  activateSession(session.id);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(IsolationCard)); await wait(); });
  return { container, async close() { await act(async () => root.unmount()); container.remove(); } };
}
async function mountBadge(session: SessionProjection) {
  seedSessionCache(session);
  activateSession(session.id);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(IsolationLock)); await wait(); });
  return { container, async close() { await act(async () => root.unmount()); container.remove(); } };
}
/** Progress marks are drawn elements; their state is the contract. */
function markStates(container: ParentNode): string[] {
  return [...container.querySelectorAll(".isolation-card-progress-mark")].map((mark) => mark.getAttribute("data-state") ?? "");
}
function buttons(container: ParentNode) {
  return [...container.querySelectorAll("button")];
}
// The overflow trigger is an icon button, so its name lives in aria-label
// rather than in text. Match on the accessible name either way.
function named(container: ParentNode, name: string) {
  return buttons(container).find((button) =>
    button.textContent === name || button.getAttribute("aria-label") === name);
}

test("IsolationListBadge names Isolated when isolation is present and is absent otherwise", async () => {
  const isolated = projection("list-badge", { ...base, state: "active" });
  seedSessionCache(isolated);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(createElement(IsolationListBadge, { sessionId: isolated.id }));
      await wait();
    });
    const badge = container.querySelector(".isolation-list-badge");
    assert.ok(badge);
    assert.equal(badge?.getAttribute("aria-label"), tr("isolation.isolated"));
    assert.equal(badge?.getAttribute("title"), tr("isolation.isolated"));
    // The navigator shows a lock glyph instead of the word "isolated"; the
    // accessible name still carries the full state for screen readers.
    assert.equal(badge?.textContent, "");
    assert.ok(badge?.querySelector("svg"));

    await act(async () => {
      seedSessionCache({
        id: "list-badge-plain", projectId: "ui-test", title: "plain", status: "idle", createdAt: 1, updatedAt: 1,
      });
      root.render(createElement(IsolationListBadge, { sessionId: "list-badge-plain" }));
      await wait();
    });
    assert.equal(container.querySelector(".isolation-list-badge"), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("IsolationListBadge turns the lock into a spinner while the row menu merges, then lands as merged", async () => {
  const { markIntegrating, markIntegrationLanded, clearIntegration } = await import("../widgets/isolationIntegrating.ts");
  const session = projection("list-badge-integrating", { ...base, state: "merge-ready" });
  seedSessionCache(session);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(IsolationListBadge, { sessionId: session.id })); await wait(); });
    assert.equal(container.querySelector(".isolation-list-badge")?.getAttribute("aria-label"), tr("isolation.isolated"));
    await act(async () => { markIntegrating(session.id, "main"); await wait(); });
    const busy = container.querySelector(".isolation-list-badge.is-integrating");
    assert.ok(busy?.querySelector(".ui-spinner"));
    assert.equal(busy?.getAttribute("aria-label"), tr("isolation.integratingInto", { branch: "main" }));
    // Cleanup may already have dropped isolation and the merge receipt.
    await act(async () => {
      seedSessionCache({ id: session.id, projectId: "ui-test", title: "t", status: "idle", createdAt: 1, updatedAt: 2 });
      markIntegrationLanded(session.id, "main");
      await wait();
    });
    const landed = container.querySelector(".isolation-list-badge.is-merged.is-landed");
    assert.ok(landed?.querySelector("svg"));
    assert.equal(landed?.getAttribute("aria-label"), tr("isolation.mergedIntoBranch", { branch: "main" }));
    await act(async () => { clearIntegration(session.id); await wait(); });
    assert.equal(container.querySelector(".isolation-list-badge"), null);
  } finally {
    clearIntegration(session.id);
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("IsolationListBadge marks a merged session with the branch it merged into", async () => {
  const merged: SessionProjection = {
    id: "list-badge-merged", projectId: "ui-test", title: "merged", status: "idle", createdAt: 1, updatedAt: 1,
    branch: "main", isolationMerge: { targetBranch: "main", commit: "abc1234", at: 2 },
  };
  // Publication proven, cleanup still pending: merged outranks isolated.
  const cleanupPending = projection("list-badge-cleanup", {
    ...base, state: "cleanup-pending", resultCommit: "abc1234",
  }, { isolationMerge: { targetBranch: "main", commit: "abc1234", at: 2 } });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    for (const session of [merged, cleanupPending]) {
      await act(async () => {
        seedSessionCache(session);
        root.render(createElement(IsolationListBadge, { sessionId: session.id }));
        await wait();
      });
      const badge = container.querySelector(".isolation-list-badge");
      assert.ok(badge, session.id);
      assert.ok(badge?.classList.contains("is-merged"), session.id);
      assert.equal(badge?.getAttribute("aria-label"), tr("isolation.mergedIntoBranch", { branch: "main" }));
      assert.ok(badge?.querySelector("svg"));
    }
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("header isolation lock is passive status only with no mutation controls", async () => {
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  const mounted = await mountBadge(projection("badge-passive", isolation));
  try {
    const lock = mounted.container.querySelector(".isolation-lock");
    assert.ok(lock);
    assert.equal(lock?.tagName, "SPAN");
    assert.equal(lock?.textContent, "");
    assert.equal(lock?.getAttribute("aria-label"), `${tr("isolation.isolatedBranch", { branch: base.targetBranch })}. ${base.targetBranch} · ${base.worktreeBranch} · ${base.worktreePath} · ${base.createdAt}`);
    assert.equal(mounted.container.querySelector('[role="menu"]'), null);
    assert.equal(mounted.container.querySelector("button"), null);
    for (const label of [
      tr("isolation.integrateInto", { branch: base.targetBranch }),
      tr("isolation.continueWorking"),
      tr("isolation.discard"),
      tr("isolation.resolveAndProceed"),
      tr("sidebar.sessionlist.deleteSession"),
    ]) {
      assert.equal(mounted.container.textContent?.includes(label), false);
    }
  } finally {
    await mounted.close();
  }
});

test("changes-ready deletes the isolated session without invoking discard/rebind", async () => {
  const originalStatus = api.isolationStatus;
  const originalDelete = api.deleteSession;
  const originalDiscard = api.isolationDiscard;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  let deleted = 0;
  let discarded = 0;
  api.deleteSession = async () => { deleted++; return { ok: true as const }; };
  api.isolationDiscard = async (id) => { discarded++; return projection(id, isolation); };
  const mounted = await mount(projection("ready-ui", isolation));
  try {
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.changesAreReady")));
    assert.ok(text.includes(tr("isolation.basedOn", { branch: base.targetBranch })));
    const integrate = buttons(mounted.container).find((b) => b.textContent === tr("isolation.integrateInto", { branch: base.targetBranch }));
    const review = buttons(mounted.container).find((b) => b.textContent === tr("isolation.reviewChanges"));
    const more = named(mounted.container, tr("common.more"));
    assert.ok(integrate && !integrate.disabled);
    assert.ok(review && !review.disabled);
    assert.ok(more);
    await act(async () => { more!.click(); await wait(); });
    const deleteEntry = [...document.querySelectorAll('[role="menuitem"]')]
      .find((entry) => entry.textContent === tr("sidebar.sessionlist.deleteSession"));
    assert.ok(deleteEntry);
    await act(async () => { (deleteEntry as HTMLButtonElement).click(); await wait(); });
    assert.ok(document.body.textContent?.includes(tr("sidebar.sessionlist.deleteSession")));
    const confirm = buttons(document.body).find((b) => b.textContent === tr("common.delete"));
    assert.ok(confirm);
    await act(async () => { confirm!.click(); await wait(); });
    assert.equal(deleted, 1);
    assert.equal(discarded, 0);
    assert.equal(mounted.container.querySelector(".isolation-card"), null);
  } finally {
    await act(async () => { document.querySelectorAll(".dialog-backdrop, [role=dialog]").forEach((node) => node.remove()); });
    await mounted.close();
    api.isolationStatus = originalStatus;
    api.deleteSession = originalDelete;
    api.isolationDiscard = originalDiscard;
  }
});

test("changes-ready stays away while a provider limit holds the turn's resume", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  // The stopped turn is not over: the server re-sends it when the provider
  // window opens, and the chat shows its limit window meanwhile.
  const waiting: SessionProjection = projection("rate-limited-card", isolation, {
    lastTurnAt: 10,
    resume: { resumeAt: Date.now() + 60_000, scope: "rate", attempt: 1, userMessageSeq: 3 },
  });
  const mounted = await mount(waiting);
  try {
    assert.equal(mounted.container.querySelector(".isolation-card"), null);
    // The resume starting clears the wait; the finished turn's work is then
    // the card's business again.
    await act(async () => {
      seedSessionCache(projection("rate-limited-card", isolation, { lastTurnAt: 10 }));
      await wait();
    });
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.changesAreReady")));
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("changes-ready stays away while a person has the turn paused", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  // A paused turn reads idle, but its work waits for Continue: the card must
  // not offer to integrate it next to the paused line.
  const paused: SessionProjection = projection("paused-card", isolation, {
    lastTurnAt: 10,
    paused: { at: Date.now(), stopSeq: 4 },
  });
  const mounted = await mount(paused);
  try {
    assert.equal(mounted.container.querySelector(".isolation-card"), null);
    // Continue (or a final stop) clears the pause; the work is the card's
    // business again.
    await act(async () => {
      seedSessionCache(projection("paused-card", isolation, { lastTurnAt: 10 }));
      await wait();
    });
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.changesAreReady")));
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("changes-ready stays away while the agent waits to continue", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  // The turn ended on a polyth_wait (a test run in the background): the chat
  // reads idle, but the agent continues when the wait fires.
  const waiting: SessionProjection = projection("waiting-card", isolation, {
    lastTurnAt: 10,
    waits: [{ id: "w1", kind: "file", label: "full-test.exit", since: Date.now() }],
  });
  const mounted = await mount(waiting);
  try {
    assert.equal(mounted.container.querySelector(".isolation-card"), null);
    await act(async () => {
      seedSessionCache(projection("waiting-card", isolation, { lastTurnAt: 10 }));
      await wait();
    });
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.changesAreReady")));
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("changes-ready hides until the session's next turn", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const mounted = await mount(projection("hidden-card", isolation, { lastTurnAt: 10 }));
  try {
    const more = named(mounted.container, tr("common.more"));
    assert.ok(more);
    await act(async () => { more!.click(); await wait(); });
    const hide = [...document.querySelectorAll('[role="menuitem"]')]
      .find((entry) => entry.textContent === tr("isolation.hideUntilNextTurn"));
    assert.ok(hide);
    await act(async () => { (hide as HTMLButtonElement).click(); await wait(); });
    assert.equal(mounted.container.querySelector(".isolation-card"), null);

    // The next admitted turn stamps a new `lastTurnAt` and brings it back.
    await act(async () => {
      seedSessionCache(projection("hidden-card", isolation, { lastTurnAt: 20 }));
      await wait();
    });
    assert.ok(mounted.container.querySelector(".isolation-card"));
  } finally {
    await act(async () => { document.querySelectorAll(".dialog-backdrop, [role=dialog]").forEach((node) => node.remove()); });
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("changes-ready never exposes the isolation keep mutation as Continue working", async () => {
  const originalStatus = api.isolationStatus;
  const originalKeep = api.isolationKeep;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  let kept = 0;
  api.isolationKeep = async (id) => { kept++; return projection(id, isolation); };
  const mounted = await mount(projection("keep-ui", isolation));
  try {
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.continueWorking")), false);
    assert.equal(kept, 0);
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
    api.isolationKeep = originalKeep;
  }
});

test("dirty target explains blocked integration without review changes", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { eligible: false, hasChanges: true, targetBranch: "main", targetDirty: true, revision: "rev", reason: "dirty-target" },
    actions: { canReview: true, canMerge: false, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const mounted = await mount(projection("dirty-ui", isolation));
  try {
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.cantIntegrateYet", { branch: base.targetBranch })));
    assert.ok(text.includes(tr("isolation.dirtyTargetDetail", { branch: base.targetBranch })));
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.integrateInto", { branch: base.targetBranch }) && !b.disabled), false);
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.reviewChanges")), false);
    assert.ok(buttons(mounted.container).some((b) => b.textContent === tr("gitview.checkAgain")));
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.continueWorking")), false);
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("a chat whose runtime is still recovering keeps a blocked card instead of vanishing", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "active" };
  const blocked = { canReview: true, canMerge: false, canKeep: false, canResolve: false, canDiscard: false, canRecover: false, canAbandon: false };
  let hasChanges = true;
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { eligible: false, hasChanges, targetBranch: "main", targetDirty: false, revision: "rev", reason: "runtime-recovering" },
    actions: blocked,
  });
  const mounted = await mount(projection("runtime-recovering-ui", isolation, { status: "epoch-pending" }));
  try {
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.runtimeRecovering")));
    assert.ok(text.includes(tr("isolation.runtimeRecoveringDetail")));
    assert.ok(mounted.container.querySelector('.isolation-card[data-tone="warning"]'));
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.integrateInto", { branch: base.targetBranch })), false);
    assert.ok(buttons(mounted.container).some((b) => b.textContent === tr("isolation.reviewChanges") && !b.disabled));
  } finally {
    await mounted.close();
  }
  // Nothing to integrate: a recovering chat with no changes stays quiet.
  hasChanges = false;
  const quiet = await mount(projection("runtime-recovering-empty-ui", isolation, { status: "epoch-pending" }));
  try {
    assert.equal(quiet.container.querySelector(".isolation-card"), null);
  } finally {
    await quiet.close();
    api.isolationStatus = originalStatus;
  }
});

test("compatible dirty target stays mergeable and explains that parent work is preserved", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { eligible: true, hasChanges: true, targetBranch: "main", targetDirty: true, revision: "rev" },
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const mounted = await mount(projection("dirty-mergeable-ui", isolation));
  try {
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.changesAreReady")));
    assert.ok(text.includes(tr("isolation.dirtyTargetDetail", { branch: base.targetBranch })));
    assert.ok(buttons(mounted.container).some((button) =>
      button.textContent === tr("isolation.integrateInto", { branch: base.targetBranch }) && !button.disabled));
    assert.ok(buttons(mounted.container).some((button) =>
      button.textContent === tr("isolation.reviewChanges") && !button.disabled));
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("conflict offers review and resolve without integrate", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = {
    ...base, state: "conflict", conflict: { message: "boom", files: ["x.ts"] },
  };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { eligible: false, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "rev" },
    actions: { canReview: true, canMerge: false, canKeep: true, canResolve: true, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const mounted = await mount(projection("conflict-ui", isolation));
  try {
    assert.ok(mounted.container.textContent?.includes(tr("isolation.mergeNeedsAttention")));
    assert.ok(buttons(mounted.container).some((b) => b.textContent === tr("isolation.reviewConflicts") && !b.disabled));
    assert.ok(buttons(mounted.container).some((b) => b.textContent === tr("isolation.resolveAndProceed") && !b.disabled));
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.integrateInto", { branch: base.targetBranch })), false);
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("resolve with AI is one action; the card steps aside while the agent resolves, then merges", async () => {
  const originalStatus = api.isolationStatus;
  const originalResolve = api.isolationResolve;
  const originalMerge = api.isolationMerge;
  const isolation: SessionIsolation = {
    ...base, state: "conflict", conflict: { message: "boom", files: ["x.ts"] },
  };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { eligible: false, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "rev" },
    actions: { canReview: true, canMerge: false, canKeep: true, canResolve: true, canDiscard: true, canRecover: false, canAbandon: false },
  });
  let resolved = 0;
  let merged = 0;
  const resolveInputs: unknown[] = [];
  api.isolationResolve = async (id, input) => { resolved++; resolveInputs.push(input); return { sessionId: id }; };
  api.isolationMerge = (async (id: string) => {
    merged++;
    return { session: projection(id, isolation) };
  }) as typeof api.isolationMerge;
  const mounted = await mount(projection("resolve-ui", isolation));
  try {
    const resolveButtons = buttons(mounted.container).filter((b) => /resolve/iu.test(b.textContent ?? ""));
    assert.deepEqual(resolveButtons.map((b) => b.textContent), [tr("isolation.resolveAndProceed")]);
    // The resolve's model is one quiet row of the card: the composer's model
    // chip, closed, reading as the chat's own model.
    const modelRow = mounted.container.querySelector(".isolation-model .ui-dock-card-row");
    assert.ok(modelRow, "the conflict card offers the resolve's model");
    const modelChip = modelRow.querySelector<HTMLButtonElement>(".model-picker-trigger");
    assert.ok(modelChip, "the row's control is the composer's model picker");
    assert.equal(modelChip.getAttribute("aria-expanded"), "false");
    assert.ok(modelRow.textContent?.includes(tr("isolation.resolveModelChat")));
    // The conflicted file is a row of the card's well that opens it.
    const fileRow = mounted.container.querySelector<HTMLButtonElement>(".isolation-card-links .ui-dock-card-row");
    assert.equal(fileRow?.textContent, "x.ts");
    await act(async () => { resolveButtons[0]!.click(); await wait(); });
    assert.equal(resolved, 1);
    assert.deepEqual(resolveInputs, [{}], "without a choice the chat's own model resolves");
    assert.equal(mounted.container.querySelector(".isolation-card"), null, "conflict card hides once resolving starts");
    await act(async () => { upsertSession(projection("resolve-ui", isolation, { status: "working", updatedAt: 2 })); await wait(); });
    assert.equal(mounted.container.querySelector(".isolation-card"), null, "card stays hidden while the agent works");
    assert.equal(merged, 0);
    await act(async () => { upsertSession(projection("resolve-ui", isolation, { status: "idle", updatedAt: 3 })); await wait(); });
    assert.equal(merged, 1, "the merge proceeds once the resolve turn ends");
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
    api.isolationResolve = originalResolve;
    api.isolationMerge = originalMerge;
  }
});

test("the resolve's picker offers the harness tabs; a harness picked there runs the resolve turn", async () => {
  const originalStatus = api.isolationStatus;
  const originalResolve = api.isolationResolve;
  const isolation: SessionIsolation = {
    ...base, state: "conflict", conflict: { message: "boom", files: ["x.ts"] },
  };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { eligible: false, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "rev" },
    actions: { canReview: true, canMerge: false, canKeep: true, canResolve: true, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const resolveInputs: unknown[] = [];
  // Resolving hides the card for good in this test; the request is what counts.
  api.isolationResolve = async (id, input) => { resolveInputs.push(input); return { sessionId: id }; };
  // The host's header slot, as the harnesses package fills it: one tab per
  // harness that reports the choice through `onSelectHarness`.
  const contexts: Array<Record<string, unknown>> = [];
  const host = {
    ui: {
      Slot: ({ slot, context = {} }: { slot: string; context?: Record<string, unknown> }) => {
        contexts.push({ slot, ...context });
        const select = context.onSelectHarness as (selection: { mode: "pinned"; harnessId: string }) => void;
        return createElement("div", { className: "test-harness-tabs" }, ["claude", "codex"].map((harnessId) =>
          createElement("button", { key: harnessId, type: "button", "data-harness": harnessId, onClick: () => select({ mode: "pinned", harnessId }) }, harnessId)));
      },
    },
  };
  const session = projection("resolve-harness-ui", isolation, {
    resolvedHarnessId: "claude",
    harness: { mode: "auto" },
    model: { providerID: "anthropic", modelID: "opus" },
  });
  seedSessionCache(session);
  activateSession(session.id);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(IsolationCard, { host: host as never })); await wait(); });
  const chip = () => container.querySelector<HTMLButtonElement>(".isolation-model .model-picker-trigger")!;
  const tab = (harnessId: string) => document.body.querySelector<HTMLButtonElement>(`.test-harness-tabs [data-harness="${harnessId}"]`);
  try {
    assert.ok(chip(), "the conflict card offers the resolve's route");
    await act(async () => { chip().click(); await wait(); });
    assert.ok(tab("codex"), "the open picker carries the harness tabs in its header");
    const header = contexts.at(-1)!;
    assert.equal(header.slot, "modelPicker.header");
    assert.equal(header.resolvedHarnessId, "claude");
    assert.equal("sessionId" in header, false, "a tab only stages the choice, it never switches the chat's harness");
    await act(async () => { tab("codex")!.click(); await wait(); });
    assert.deepEqual(contexts.at(-1)!.pendingHarnessSelection, { mode: "pinned", harnessId: "codex" });
    const row = container.querySelector(".isolation-model .ui-dock-card-row")!;
    assert.ok(row.textContent?.includes(tr("isolation.resolveModelStays")), "the row says the chat continues on the choice");
    assert.ok(chip().textContent?.includes(tr("isolation.resolveModelHarnessDefault", { harness: "codex" })),
      "another harness runs on its own default until a model is picked there");
    // Back on the chat's own harness, nothing is overridden.
    await act(async () => { tab("claude")!.click(); await wait(); });
    assert.equal(contexts.at(-1)!.pendingHarnessSelection, undefined);
    assert.ok(row.textContent?.includes(tr("isolation.resolveModelChat")));
    await act(async () => { tab("codex")!.click(); await wait(); });
    const resolve = buttons(container).find((b) => b.textContent === tr("isolation.resolveAndProceed"))!;
    await act(async () => { resolve.click(); await wait(); });
    assert.deepEqual(resolveInputs, [{ harness: { mode: "pinned", harnessId: "codex" } }]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    api.isolationStatus = originalStatus;
    api.isolationResolve = originalResolve;
  }
});

test("a resolve route becomes the request the composer would send", async () => {
  const { resolveRequest } = await import("../widgets/IsolationCard.tsx");
  const model = { providerID: "openai", modelID: "gpt-5.5", variant: "high" };
  assert.deepEqual(resolveRequest(undefined), {});
  assert.deepEqual(resolveRequest({ model }), { model });
  assert.deepEqual(resolveRequest({ harnessId: "codex" }), { harness: { mode: "pinned", harnessId: "codex" } });
  assert.deepEqual(resolveRequest({ harnessId: "codex", model }), { model, harness: { mode: "pinned", harnessId: "codex" } });
});

test("Review conflicts opens Source Control's Conflicts view at the chosen file", async () => {
  const { consumeReviewScope } = await import("../widgets/reviewScopeHandoff.ts");
  const { workspacePresentationKey } = await import("../../../apps/web/src/store.ts");
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = {
    ...base, state: "conflict", conflict: { message: "main changed in conflicting areas.", files: ["src/a.ts", "src/b.ts"], at: 5 },
  };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { eligible: false, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "rev", reason: "conflict" },
    actions: { canReview: true, canMerge: false, canKeep: true, canResolve: true, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const key = workspacePresentationKey("git-review-handoff", "ui-test", "review-conflicts-handoff");
  const mounted = await mount(projection("review-conflicts-handoff", isolation));
  const diffPathBefore = getState().gitDiffPath;
  try {
    const review = named(mounted.container, tr("isolation.reviewConflicts"));
    assert.ok(review && !review.disabled);
    await act(async () => { review.click(); await wait(); });
    assert.deepEqual(consumeReviewScope(key), { scope: "conflicts", path: "src/a.ts" });
    const file = named(mounted.container, "src/b.ts");
    assert.ok(file);
    await act(async () => { file.click(); await wait(); });
    assert.deepEqual(consumeReviewScope(key), { scope: "conflicts", path: "src/b.ts" });
    assert.equal(getState().gitDiffPath, diffPathBefore, "the working-tree diff path is not repurposed for conflicts");
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("a long conflict list shows four files, then one row that opens them all", async () => {
  const { consumeReviewScope } = await import("../widgets/reviewScopeHandoff.ts");
  const { workspacePresentationKey } = await import("../../../apps/web/src/store.ts");
  const originalStatus = api.isolationStatus;
  const files = ["a/1.ts", "a/2.ts", "a/3.ts", "a/4.ts", "a/5.ts", "a/6.ts", "a/7.ts"];
  const isolation: SessionIsolation = { ...base, state: "conflict", conflict: { message: "main changed.", files } };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { eligible: false, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "rev", reason: "conflict" },
    actions: { canReview: true, canMerge: false, canKeep: true, canResolve: true, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const key = workspacePresentationKey("git-review-handoff", "ui-test", "conflict-many-files");
  const mounted = await mount(projection("conflict-many-files", isolation));
  try {
    const rows = [...mounted.container.querySelectorAll<HTMLButtonElement>(".isolation-card-links button")];
    assert.deepEqual(rows.slice(0, 4).map((row) => row.getAttribute("aria-label")), files.slice(0, 4));
    assert.deepEqual(rows.slice(0, 4).map((row) => row.querySelector(".isolation-card-link-name")?.textContent), ["1.ts", "2.ts", "3.ts", "4.ts"]);
    const more = rows[4]!;
    assert.equal(rows.length, 5);
    assert.equal(more.textContent, tr("isolation.conflictFilesMore", { count: "3" }));
    await act(async () => { more.click(); await wait(); });
    assert.deepEqual(consumeReviewScope(key), { scope: "conflicts", path: "a/5.ts" }, "the rest open in the Conflicts view, at the first one left out");
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("a conflict recorded elsewhere replaces Changes ready at once; its actions wait for the read", async () => {
  const { upsertSession } = await import("../../../apps/web/src/store.ts");
  const originalStatus = api.isolationStatus;
  const ready: SessionIsolation = { ...base, state: "merge-ready" };
  const conflicted: SessionIsolation = {
    ...base, state: "conflict", conflict: { message: "main changed in conflicting areas.", files: ["src/a.ts"], at: 9 },
  };
  let answer!: (value: IsolationStatusDto) => void;
  api.isolationStatus = async () => ({ isolation: ready, effectiveState: "merge-ready", suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false } });
  const mounted = await mount(projection("conflict-elsewhere", ready));
  try {
    assert.ok(mounted.container.textContent?.includes(tr("isolation.changesAreReady")));
    api.isolationStatus = () => new Promise<IsolationStatusDto>((resolve) => { answer = resolve; });
    // Another client (or a judge) pressed Merge; only the projection moved yet.
    await act(async () => { upsertSession({ ...projection("conflict-elsewhere", conflicted), updatedAt: 2 }); await wait(); });
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.mergeNeedsAttention")));
    assert.ok(named(mounted.container, "src/a.ts"), "the conflicted file is listed at once");
    assert.equal(text.includes(tr("isolation.changesAreReady")), false);
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.integrateInto", { branch: base.targetBranch })), false);
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.resolveAndProceed") && !b.disabled), false);
    await act(async () => {
      answer({ isolation: conflicted, effectiveState: "conflict",
        suggestion: { eligible: false, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "rev", reason: "conflict" },
        actions: { canReview: true, canMerge: false, canKeep: true, canResolve: true, canDiscard: true, canRecover: false, canAbandon: false } });
      await wait();
    });
    assert.ok(buttons(mounted.container).some((b) => b.textContent === tr("isolation.resolveAndProceed") && !b.disabled));
    assert.ok(buttons(mounted.container).some((b) => b.textContent === tr("isolation.reviewConflicts") && !b.disabled));
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("pending delegated work keeps the parent's card visible and points at each child instead of integrating", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { eligible: true, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "rev" },
    delegated: [{
      sessionId: "delegated-child", title: "Fix the parser", status: "idle", state: "active", hasChanges: true,
      revision: "child-rev", worktreePath: "/repo-child", worktreeBranch: "polyth/isolate/child", targetBranch: base.worktreeBranch,
    }],
    actions: { canReview: true, canMerge: false, canKeep: true, canResolve: false, canDiscard: false, canRecover: false, canAbandon: false },
  });
  seedSessionCache(projection("delegated-child", { ...base, state: "active", worktreePath: "/repo-child", worktreeBranch: "polyth/isolate/child", targetBranch: base.worktreeBranch }, { parentId: "delegating-parent-ui" }));
  const mounted = await mount(projection("delegating-parent-ui", isolation));
  try {
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.delegatedPending")));
    assert.ok(text.includes(tr("isolation.delegatedPendingDetail", { count: "1" })));
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.integrateInto", { branch: base.targetBranch })), false);
    const child = named(mounted.container, "Fix the parser");
    assert.ok(child, "each pending child is reachable from the parent's card");
    await act(async () => { child!.click(); await wait(); });
    assert.equal(getState().activeSessionId, "delegated-child");
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("a running delegator keeps integrating its children without a pending-work card", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "active" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { eligible: false, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "", reason: "working" },
    delegated: [{
      sessionId: "busy-child", title: "Still delegating", status: "working", state: "active", hasChanges: false,
      revision: "", worktreePath: "/repo-busy", worktreeBranch: "polyth/isolate/busy", targetBranch: base.worktreeBranch,
    }],
    actions: { canReview: true, canMerge: false, canKeep: false, canResolve: false, canDiscard: false, canRecover: false, canAbandon: false },
  });
  const mounted = await mount(projection("working-delegator-ui", isolation, { status: "working" }));
  try {
    assert.equal((mounted.container.textContent ?? "").includes(tr("isolation.delegatedPending")), false);
    assert.equal(named(mounted.container, "Still delegating"), undefined);
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("a resting delegator waiting on running delegated agents shows no card until they rest", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "active" };
  const childIsolation: SessionIsolation = { ...base, state: "active", worktreePath: "/repo-running", worktreeBranch: "polyth/isolate/running", targetBranch: base.worktreeBranch };
  let reads = 0;
  api.isolationStatus = async () => {
    reads += 1;
    return {
      isolation, effectiveState: isolation.state,
      suggestion: { eligible: false, hasChanges: false, targetBranch: "main", targetDirty: false, revision: "rev" },
      delegated: [{
        sessionId: "running-child", title: "Scrub the env", status: "working", state: "active", hasChanges: false,
        revision: "", worktreePath: "/repo-running", worktreeBranch: "polyth/isolate/running", targetBranch: base.worktreeBranch,
      }],
      actions: { canReview: true, canMerge: false, canKeep: true, canResolve: false, canDiscard: false, canRecover: false, canAbandon: false },
    };
  };
  seedSessionCache(projection("running-child", childIsolation, { parentId: "waiting-delegator-ui", status: "working" }));
  const mounted = await mount(projection("waiting-delegator-ui", isolation));
  try {
    const text = mounted.container.textContent ?? "";
    assert.equal(text.includes(tr("isolation.delegatedPending")), false, "the subagent list alone shows running delegated work");
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.commitAndPush")), false);
    assert.equal(named(mounted.container, "Scrub the env"), undefined);
    const before = reads;
    // The child rests without its parent waking to merge it: the work is stranded.
    await act(async () => { upsertSession(projection("running-child", childIsolation, { parentId: "waiting-delegator-ui", status: "idle", updatedAt: 2 })); await wait(); });
    assert.ok(reads > before, "a delegated agent coming to rest re-reads the status");
    assert.ok((mounted.container.textContent ?? "").includes(tr("isolation.delegatedPending")));
    assert.ok(named(mounted.container, "Scrub the env"));
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("a resting agent whose subagent still works is not offered Integrate, even by a server that would allow it", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  // An older server answers "ready" without knowing about the running subagent.
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const integrateLabel = tr("isolation.integrateInto", { branch: base.targetBranch });
  // A shared-workspace subagent: no isolation of its own, so it is not in `delegated`.
  seedSessionCache({ id: "screenshot-child", projectId: "ui-test", title: "Screenshots", status: "working", createdAt: 1, updatedAt: 1, parentId: "waiting-on-shared-child", worktreePath: base.worktreePath });
  const mounted = await mount(projection("waiting-on-shared-child", isolation));
  try {
    assert.equal(buttons(mounted.container).some((b) => b.textContent === integrateLabel), false);
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.commitAndPush")), false);
    await act(async () => { upsertSession({ id: "screenshot-child", projectId: "ui-test", title: "Screenshots", status: "idle", createdAt: 1, updatedAt: 2, parentId: "waiting-on-shared-child", worktreePath: base.worktreePath }); await wait(); });
    assert.ok(buttons(mounted.container).some((b) => b.textContent === integrateLabel), "the card returns once every subagent rests");
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("a delegated child's card names its parent workspace instead of the managed branch", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready", targetBranch: "polyth/isolate/parent123456", originPath: "/repo-parent" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { ...readySuggestion, targetBranch: isolation.targetBranch },
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const mounted = await mount(projection("nested-child-ui", isolation, { parentId: "some-parent" }));
  try {
    const text = mounted.container.textContent ?? "";
    assert.ok(buttons(mounted.container).some((b) =>
      b.textContent === tr("isolation.integrateInto", { branch: tr("isolation.parentWorkspace") }) && !b.disabled));
    assert.equal(text.includes("polyth/isolate/parent123456"), false);
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("target-local overlap exposes the one-click AI repair action", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = {
    ...base,
    state: "conflict",
    conflict: { message: "Local target work is backed up and needs reconciliation.", files: ["README.md"] },
    targetRepair: {
      kind: "target-overlap",
      targetHead: "a".repeat(40),
      targetFingerprint: "0123456789abcdef",
      snapshotSha: "b".repeat(40),
      files: ["README.md"],
      applied: false,
    },
  };
  api.isolationStatus = async () => ({
    isolation,
    effectiveState: isolation.state,
    suggestion: { eligible: false, hasChanges: true, targetBranch: "main", targetDirty: true, revision: "rev", reason: "target-overlap" },
    actions: { canReview: true, canMerge: false, canKeep: true, canResolve: true, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const mounted = await mount(projection("target-overlap-ui", isolation));
  try {
    assert.ok(mounted.container.textContent?.includes("backed up"));
    assert.ok(buttons(mounted.container).some((b) => b.textContent === tr("isolation.resolveAndProceed") && !b.disabled));
    assert.equal(buttons(mounted.container).some((b) => b.textContent === tr("isolation.integrateInto", { branch: base.targetBranch })), false);
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("missing source offers no Keep action; published recovery stays visible and retries explicitly", async () => {
  const originalStatus = api.isolationStatus;
  const originalRecover = api.isolationRecover;
  let mounted: Awaited<ReturnType<typeof mount>> | undefined;
  try {
    let isolation: SessionIsolation = { ...base, state: "missing" };
    api.isolationStatus = async () => ({ isolation, suggestion: null, effectiveState: isolation.state });
    mounted = await mount(projection("missing", isolation));
    assert.match(mounted.container.textContent ?? "", new RegExp(tr("isolation.missingWorkspace"), "u"));
    assert.ok(mounted.container.textContent?.includes(base.worktreePath));
    assert.equal(buttons(mounted.container).some((button) => button.textContent === tr("isolation.continueWorking") && !button.disabled), false);
    assert.ok(buttons(mounted.container).some((button) =>
      button.textContent === tr("sidebar.sessionlist.deleteSession") && !button.disabled));
    await mounted.close();
    for (const state of ["unowned", "corrupt"] as const) {
      isolation = { ...base, state };
      mounted = await mount(projection(state, isolation));
      assert.ok(mounted.container.textContent?.includes(tr("isolation.ownershipUnverified")));
      assert.ok(mounted.container.textContent?.includes(base.worktreePath));
      for (const label of ["isolation.continueWorking", "isolation.resolveAndProceed", "sidebar.sessionlist.deleteSession"] as const) {
        assert.equal(buttons(mounted.container).some((button) => button.textContent === tr(label) && !button.disabled), false);
      }
      assert.equal(buttons(mounted.container).some((button) => button.textContent === tr("isolation.integrateInto", { branch: base.targetBranch }) && !button.disabled), false);
      await mounted.close();
    }
    isolation = { ...base, state: "rebind-pending", resultCommit: "published" };
    let recovered = 0;
    api.isolationRecover = async (id) => { recovered++; return projection(id, isolation); };
    mounted = await mount(projection("published", isolation));
    assert.ok(mounted.container.textContent?.includes("/repo"));
    const retry = buttons(mounted.container).find((button) => button.textContent === tr("isolation.retryRecovery"));
    assert.ok(retry && !retry.disabled, "published session needs an enabled recovery action");
    await act(async () => { retry.click(); await wait(); });
    assert.equal(recovered, 1);
    assert.equal(buttons(mounted.container).some((button) => button.textContent === tr("isolation.integrateInto", { branch: base.targetBranch })), false);
  } finally {
    await mounted?.close();
    api.isolationStatus = originalStatus;
    api.isolationRecover = originalRecover;
  }
});

test("a vanished workspace offers isolating again or returning, with deleting behind the overflow", async () => {
  const { beginProjectListRequest, publishProjectList } = await import("../../../apps/web/src/store.ts");
  const originalStatus = api.isolationStatus;
  const originalReturn = api.isolationReturn;
  const originalIsolate = api.isolationIsolate;
  const isolation: SessionIsolation = { ...base, state: "active" };
  const vanished: IsolationStatusDto = {
    isolation,
    effectiveState: "missing",
    suggestion: { eligible: false, hasChanges: false, targetBranch: "main", targetDirty: false, revision: "", reason: "missing" },
    actions: { canReview: false, canMerge: false, canKeep: false, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  };
  const calls: string[] = [];
  let refuseIsolate = false;
  api.isolationStatus = async () => vanished;
  api.isolationReturn = async (id) => {
    calls.push(`return:${id}`);
    return { ...projection(id, isolation), isolation: undefined };
  };
  api.isolationIsolate = async (id) => {
    calls.push(`isolate:${id}`);
    if (refuseIsolate) throw Object.assign(new Error("repository checkout is unavailable"), { code: "conflict" });
    return { ok: true as const, targetBranch: "main", originUncommitted: 0, session: projection(id, { ...base, worktreePath: "/repo-isolated-again", state: "active" }) };
  };
  const isolatedAt = (id: string) => getState().sessions.find((candidate) => candidate.id === id)?.isolation?.worktreePath;
  let mounted: Awaited<ReturnType<typeof mount>> | undefined;
  try {
    publishProjectList(beginProjectListRequest(), [{ id: "ui-test", name: "UI", path: "/repo", createdAt: 1, defaults: { isolation: "workspace" } }]);
    mounted = await mount(projection("vanished-again", isolation));
    assert.ok(mounted.container.textContent?.includes(tr("isolation.missingWorkspace")));
    assert.ok(mounted.container.textContent?.includes(tr("isolation.missingDetail", { branch: "main" })));
    assert.ok(mounted.container.textContent?.includes(base.worktreePath));
    const again = named(mounted.container, tr("isolation.isolateAgain"));
    const back = named(mounted.container, tr("isolation.returnTo", { branch: "main" }));
    assert.equal(again?.disabled, false);
    assert.equal(back?.disabled, false);
    assert.equal(named(mounted.container, tr("sidebar.sessionlist.deleteSession")) === undefined, true, "deleting the chat is not the card's lead any more");
    const more = named(mounted.container, tr("common.more"));
    await act(async () => { more!.click(); await wait(); });
    const deleteEntry = [...document.querySelectorAll('[role="menuitem"]')]
      .find((entry) => entry.textContent === tr("sidebar.sessionlist.deleteSession"));
    assert.equal(deleteEntry !== undefined, true, "deleting stays reachable behind the overflow");
    await act(async () => { more!.click(); await wait(); });

    // Isolating again leaves the vanished workspace first, then isolates anew.
    await act(async () => { again!.click(); await wait(); await wait(); });
    assert.deepEqual(calls, ["return:vanished-again", "isolate:vanished-again"]);
    assert.equal(isolatedAt("vanished-again"), "/repo-isolated-again");
    await mounted.close();

    // A refused second step leaves the chat out of isolation, and it says so.
    calls.length = 0;
    refuseIsolate = true;
    mounted = await mount(projection("vanished-refused", isolation));
    await act(async () => { named(mounted!.container, tr("isolation.isolateAgain"))!.click(); await wait(); await wait(); });
    assert.deepEqual(calls, ["return:vanished-refused", "isolate:vanished-refused"]);
    assert.equal(isolatedAt("vanished-refused"), undefined);
    await mounted.close();

    // Returning alone is one request; without isolation in the project it is
    // the card's only way forward.
    calls.length = 0;
    publishProjectList(beginProjectListRequest(), [{ id: "ui-test", name: "UI", path: "/repo", createdAt: 1, defaults: {} }]);
    mounted = await mount(projection("vanished-return", isolation));
    assert.equal(named(mounted.container, tr("isolation.isolateAgain")) === undefined, true);
    assert.equal(mounted.container.textContent?.includes(tr("isolation.missingDetail", { branch: "main" })), false);
    await act(async () => { named(mounted!.container, tr("isolation.returnTo", { branch: "main" }))!.click(); await wait(); await wait(); });
    assert.deepEqual(calls, ["return:vanished-return"]);
    assert.equal(isolatedAt("vanished-return"), undefined);
  } finally {
    await mounted?.close();
    publishProjectList(beginProjectListRequest(), []);
    api.isolationStatus = originalStatus;
    api.isolationReturn = originalReturn;
    api.isolationIsolate = originalIsolate;
  }
});

test("a late status response cannot enable actions or show another session's branch", async () => {
  const originalStatus = api.isolationStatus;
  let finishOld!: (status: IsolationStatusDto) => void;
  const oldIsolation: SessionIsolation = { ...base, targetBranch: "old-session-branch", state: "merge-ready" };
  const newIsolation: SessionIsolation = { ...base, state: "missing" };
  api.isolationStatus = (id) => id === "old-session"
    ? new Promise((resolve) => { finishOld = resolve; })
    : Promise.resolve({ isolation: newIsolation, suggestion: null, effectiveState: "missing" });
  const mounted = await mount(projection("old-session", oldIsolation));
  try {
    await act(async () => {
      seedSessionCache(projection("new-session", newIsolation));
      activateSession("new-session");
      await wait();
    });
    await act(async () => {
      finishOld({ isolation: oldIsolation, suggestion: { eligible: true, hasChanges: true, targetBranch: oldIsolation.targetBranch, targetDirty: false, revision: "old" } });
      await wait();
    });
    assert.equal(mounted.container.textContent?.includes("old-session-branch"), false);
    assert.equal(buttons(mounted.container).some((button) => button.textContent === tr("isolation.integrateInto", { branch: base.targetBranch })), false);
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("a failed authoritative status request never enables stale conflict actions", async () => {
  const originalStatus = api.isolationStatus;
  api.isolationStatus = async () => { throw new Error("status unavailable"); };
  const stale: SessionIsolation = {
    ...base,
    state: "conflict",
    conflict: { message: "stale conflict", files: ["stale.ts"] },
  };
  const mounted = await mount(projection("failed-status", stale));
  try {
    const enabledLabels = new Set(
      buttons(mounted.container).filter((button) => !button.disabled).map((button) => button.textContent),
    );
    for (const label of [
      "isolation.continueWorking",
      "isolation.integrateInto",
      "isolation.resolveAndProceed",
      "isolation.discard",
      "isolation.reviewConflicts",
      "sidebar.sessionlist.deleteSession",
    ] as const) {
      assert.equal(enabledLabels.has(tr(label, label === "isolation.integrateInto" ? { branch: base.targetBranch } : undefined)), false);
    }
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("unavailable return checkout is explained before publication; running sessions cannot recover", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({ isolation, effectiveState: isolation.state, suggestion: {
    eligible: false, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "changed",
    reason: "destination-unavailable",
  } });
  let mounted = await mount(projection("destination", isolation));
  try {
    assert.ok(mounted.container.textContent?.includes(tr("isolation.cantReturnYet", { branch: base.targetBranch })));
    assert.ok(mounted.container.textContent?.includes("/repo"));
    assert.equal(buttons(mounted.container).some((button) => button.textContent === tr("isolation.integrateInto", { branch: base.targetBranch }) && !button.disabled), false);
    await mounted.close();
    const pending: SessionIsolation = { ...base, state: "rebind-pending", resultCommit: "published" };
    api.isolationStatus = async () => ({ isolation: pending, effectiveState: pending.state, suggestion: null });
    mounted = await mount({ ...projection("busy-recovery", pending), status: "working" });
    const retry = buttons(mounted.container).find((button) => button.textContent === tr("isolation.retryRecovery"));
    assert.ok(!retry || retry.disabled, "a running session cannot retry recovery");
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

/** Rows of the open menu by their visible label (a row's text also carries
 *  its detail line). */
function menuRow(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    .find((row) => row.querySelector(".ui-menu-item-label")?.textContent === label);
}
const switchedSuggestion = {
  eligible: false, hasChanges: true, targetBranch: "main", targetDirty: false, revision: "changed",
  reason: "destination-unavailable" as const,
};
const chooseActions = {
  canReview: true, canMerge: false, canKeep: true, canResolve: false, canDiscard: false,
  canRecover: false, canAbandon: false, canChooseTarget: true,
};

test("a switched origin checkout stays the calm ready card and integrates into its new branch", async () => {
  const originalStatus = api.isolationStatus;
  const originalMerge = api.isolationMerge;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: switchedSuggestion,
    targets: [
      { branch: "devel", path: "/repo", origin: true, current: false },
      { branch: "feature", path: "/repo-feature", origin: false, current: false },
    ],
    actions: chooseActions,
  });
  const calls: unknown[] = [];
  api.isolationMerge = (async (id: string, input?: unknown) => {
    calls.push(input);
    return { ok: true, commit: "c", targetBranch: "devel", finalized: true, session: projection(id, isolation) };
  }) as typeof api.isolationMerge;
  const mounted = await mount(projection("origin-switched", isolation));
  try {
    const card = mounted.container.querySelector(".isolation-card");
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.changesAreReady")));
    assert.ok(text.includes(tr("isolation.basedOn", { branch: "main" })));
    assert.ok(text.includes(tr("isolation.originSwitchedDetail", { path: "/repo", current: "devel", branch: "main" })));
    assert.equal(text.includes(tr("isolation.cantReturnYet", { branch: "main" })), false);
    assert.equal(card?.getAttribute("data-tone") === "warning", false, "a way forward is not a warning");
    // Same two-plus-one shape as a ready card: no Check again, no extra row.
    assert.deepEqual(
      [...mounted.container.querySelectorAll(".ui-dock-card-actions > button")].map((button) => button.textContent),
      [tr("isolation.reviewChanges"), tr("isolation.commitAndPush"), tr("isolation.integrateInto", { branch: "devel" })],
    );
    const integrate = named(mounted.container, tr("isolation.integrateInto", { branch: "devel" }));
    assert.ok(integrate && !integrate.disabled);
    await act(async () => { integrate.click(); await wait(); });
    assert.deepEqual(calls, [{ target: { branch: "devel", path: "/repo" } }]);
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
    api.isolationMerge = originalMerge;
  }
});

function destinationToggle(container: ParentNode) {
  return container.querySelector<HTMLButtonElement>(".isolation-target .isolation-target-toggle");
}
function destinationRow(container: ParentNode, branch: string) {
  return [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    .find((row) => row.querySelector(".isolation-target-branch")?.textContent === branch);
}
const otherBranches = [
  "chore/deps", "devel", "feat/a", "feat/b", "feat/c", "fix/a", "fix/b", "hotfix/1", "perf/x", "spike/y",
];

test("the destination picker is a collapsed row that opens into both groups of branches", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state,
    suggestion: { ...readySuggestion, checkedOutBranch: "agent/own" },
    targets: [
      { branch: "main", path: "/repo", origin: true, current: true },
      { branch: "feature", path: "/repo-feature", origin: false, current: false },
    ],
    branches: ["agent/own", ...otherBranches],
    actions: { ...chooseActions, canMerge: true },
  });
  const mounted = await mount(projection("destination-collapsed", isolation));
  try {
    const toggle = destinationToggle(mounted.container);
    assert.ok(toggle, "the card names where the work goes");
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "collapsed by default");
    assert.ok(toggle.textContent?.includes("main"));
    const panelId = toggle.getAttribute("aria-controls");
    assert.ok(panelId);
    assert.equal(mounted.container.querySelector('[role="radio"]'), null, "no list while collapsed");
    // Two-plus-one shape is kept: the overflow no longer carries branches.
    assert.deepEqual(
      [...mounted.container.querySelectorAll(".ui-dock-card-actions > button")].map((button) => button.textContent),
      [tr("isolation.reviewChanges"), tr("isolation.commitAndPush"), tr("isolation.integrateInto", { branch: "main" })],
    );
    const more = named(mounted.container, tr("common.more"));
    await act(async () => { more!.click(); await wait(); });
    assert.equal(menuRow(tr("isolation.integrateElsewhere")), undefined, "the old overflow submenu is gone");
    await act(async () => { more!.click(); await wait(); });

    await act(async () => { toggle.click(); await wait(); });
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.ok(mounted.container.querySelector(`[id="${panelId}"]`), "aria-controls names the open panel");
    const headings = [...mounted.container.querySelectorAll(".isolation-target-heading")].map((heading) => heading.firstChild?.textContent);
    assert.deepEqual(headings, [tr("isolation.targetsCheckedOut"), tr("isolation.targetsOther")]);
    const rows = [...mounted.container.querySelectorAll('[role="radio"]')]
      .map((row) => row.querySelector(".isolation-target-branch")?.textContent);
    assert.deepEqual(rows, ["main", "feature", ...otherBranches], "checked-out branches first, then the rest");
    assert.equal(destinationRow(mounted.container, "agent/own"), undefined, "the agent's own branch is never a destination");
    assert.equal(destinationRow(mounted.container, "main")?.getAttribute("aria-checked"), "true");
    assert.ok(destinationRow(mounted.container, "main")?.textContent?.includes(tr("isolation.targetOrigin")), "the original checkout is marked");
    assert.ok(destinationRow(mounted.container, "feature")?.textContent?.includes("/repo-feature"));
    // Twelve choices: a filter narrows them.
    const filter = mounted.container.querySelector<HTMLInputElement>(".isolation-target-filter input");
    assert.ok(filter, "a long list gets a filter field");
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
      setValue.call(filter, "FEAT/");
      filter.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
      await wait();
    });
    assert.deepEqual(
      [...mounted.container.querySelectorAll('[role="radio"]')].map((row) => row.querySelector(".isolation-target-branch")?.textContent),
      ["feat/a", "feat/b", "feat/c"],
    );
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("picking a branch checked out nowhere relabels the primary and integrates without a path", async () => {
  const originalStatus = api.isolationStatus;
  const originalMerge = api.isolationMerge;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    targets: [
      { branch: "main", path: "/repo", origin: true, current: true },
      { branch: "feature", path: "/repo-feature", origin: false, current: false },
    ],
    branches: ["devel", "release"],
    actions: { ...chooseActions, canMerge: true },
  });
  const calls: unknown[] = [];
  api.isolationMerge = (async (id: string, input?: unknown) => {
    calls.push(input);
    return { ok: true, commit: "c", targetBranch: "devel", finalized: true, session: projection(id, isolation) };
  }) as typeof api.isolationMerge;
  const mounted = await mount(projection("destination-pathless", isolation));
  try {
    const toggle = destinationToggle(mounted.container)!;
    await act(async () => { toggle.click(); await wait(); });
    assert.equal(mounted.container.querySelector(".isolation-target-filter"), null, "a short list needs no filter");
    const devel = destinationRow(mounted.container, "devel");
    assert.ok(devel && !devel.disabled);
    await act(async () => { devel.click(); await wait(); });
    assert.deepEqual(calls, [], "picking only chooses; it never integrates by itself");
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "the list folds back into its row");
    assert.ok(toggle.textContent?.includes("devel"));
    assert.ok(toggle.textContent?.includes(tr("isolation.targetOpensCheckout")));
    const integrate = named(mounted.container, tr("isolation.integrateInto", { branch: "devel" }));
    assert.ok(integrate && integrate.classList.contains("ui-dock-card-lead"));
    assert.equal(named(mounted.container, tr("isolation.integrateInto", { branch: "main" })), undefined);
    await act(async () => { integrate.click(); await wait(); });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { target: { branch: "devel" } });
    assert.equal("path" in ((calls[0] as { target: object }).target), false, "no path: the server opens a checkout");
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
    api.isolationMerge = originalMerge;
  }
});

test("picking another checked-out branch integrates there with its checkout path", async () => {
  const originalStatus = api.isolationStatus;
  const originalMerge = api.isolationMerge;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    targets: [
      { branch: "main", path: "/repo", origin: true, current: true },
      { branch: "feature", path: "/repo-feature", origin: false, current: false },
    ],
    actions: { ...chooseActions, canMerge: true },
  });
  const calls: unknown[] = [];
  api.isolationMerge = (async (id: string, input?: unknown) => {
    calls.push(input);
    return { ok: true, commit: "c", targetBranch: "feature", finalized: true, session: projection(id, isolation) };
  }) as typeof api.isolationMerge;
  const mounted = await mount(projection("destination-checked-out", isolation));
  try {
    await act(async () => { destinationToggle(mounted.container)!.click(); await wait(); });
    // Arrow keys move the choice like any radio group.
    const main = destinationRow(mounted.container, "main")!;
    main.focus();
    await act(async () => {
      main.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }) as unknown as Event);
      await wait();
    });
    assert.equal(destinationRow(mounted.container, "feature")?.getAttribute("aria-checked"), "true");
    await act(async () => { destinationRow(mounted.container, "feature")!.click(); await wait(); });
    const integrate = named(mounted.container, tr("isolation.integrateInto", { branch: "feature" }));
    assert.ok(integrate);
    await act(async () => { integrate.click(); await wait(); });
    assert.deepEqual(calls, [{ target: { branch: "feature", path: "/repo-feature" } }]);
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
    api.isolationMerge = originalMerge;
  }
});

test("with no default target left, the destination list opens on its own", async () => {
  const originalStatus = api.isolationStatus;
  const originalMerge = api.isolationMerge;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: switchedSuggestion,
    targets: [{ branch: "feature", path: "/repo-feature", origin: false, current: false }],
    branches: ["devel"],
    actions: chooseActions,
  });
  const calls: unknown[] = [];
  api.isolationMerge = (async (id: string, input?: unknown) => {
    calls.push(input);
    return { ok: true, commit: "c", targetBranch: "feature", finalized: true, session: projection(id, isolation) };
  }) as typeof api.isolationMerge;
  const mounted = await mount(projection("stranded-choose", isolation));
  try {
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.cantReturnYet", { branch: "main" })));
    assert.ok(text.includes(tr("isolation.restoreOriginOrChoose", { path: "/repo", branch: "main" })));
    const toggle = destinationToggle(mounted.container);
    assert.equal(toggle?.getAttribute("aria-expanded"), "true", "choosing is the card's way forward");
    assert.ok(toggle?.textContent?.includes(tr("isolation.chooseDestination")));
    assert.equal(mounted.container.querySelector(".ui-dock-card-lead"), null, "nothing to integrate into until a branch is chosen");
    await act(async () => { destinationRow(mounted.container, "feature")!.click(); await wait(); });
    const integrate = named(mounted.container, tr("isolation.integrateInto", { branch: "feature" }));
    assert.ok(integrate && integrate.classList.contains("ui-dock-card-lead"));
    await act(async () => { integrate.click(); await wait(); });
    assert.deepEqual(calls, [{ target: { branch: "feature", path: "/repo-feature" } }]);
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
    api.isolationMerge = originalMerge;
  }
});

test("publication repair shows integrating copy without restoreOrigin; cleanup keeps path visible", async () => {
  const originalStatus = api.isolationStatus;
  let isolation: SessionIsolation = { ...base, state: "publishing", publish: {
    expectedTargetSha: "old", resultCommit: "published", snapshotSha: "snapshot", targetRef: "refs/heads/main",
    receiptRef: "refs/polyth/isolation/ui", checkoutPath: base.originPath, sourceRevision: "source",
  } };
  api.isolationStatus = async () => ({ isolation, effectiveState: isolation.state, suggestion: null });
  let mounted = await mount(projection("repair-published-checkout", isolation));
  try {
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.integratingInto", { branch: base.targetBranch })));
    assert.equal(text.includes(tr("isolation.restoreOrigin", { path: base.originPath, branch: base.targetBranch })), false);
    assert.equal(text.includes(tr("isolation.merging")), false);
    assert.ok(text.includes(base.worktreePath));
    await mounted.close();
    isolation = { ...base, state: "cleanup-pending", resultCommit: "published", sourceRevision: "before-late-edits", rebound: true };
    mounted = await mount(projection("preserved-late-edits", isolation));
    assert.ok(mounted.container.textContent?.includes(tr("isolation.cleanupPendingDetail")));
    assert.ok(mounted.container.textContent?.includes(base.worktreePath), "the user must be able to locate preserved source edits");
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("discard recovery never shows merging or integrating copy", async () => {
  const originalStatus = api.isolationStatus;
  try {
    for (const state of ["rebind-pending", "cleanup-pending"] as const) {
      const isolation: SessionIsolation = { ...base, state };
      api.isolationStatus = async () => ({ isolation, effectiveState: isolation.state, suggestion: null });
      const mounted = await mount(projection(`discard-${state}`, isolation));
      try {
        const text = mounted.container.textContent ?? "";
        assert.equal(text.includes(tr("isolation.merging")), false);
        assert.equal(text.includes("Merging"), false);
        assert.equal(text.includes(tr("isolation.integratingInto", { branch: base.targetBranch })), false);
        const marks = markStates(mounted.container);
        assert.ok(marks.includes("current"));
        assert.ok(marks.includes("pending") || marks.includes("done"));
        if (state === "rebind-pending") {
          assert.ok(text.includes(tr("isolation.returningWorkspace")));
          assert.ok(text.includes(tr("isolation.cleaningWorkspace")));
          assert.equal(text.includes(tr("isolation.returnedWorkspace")), false);
        }
        if (state === "cleanup-pending") {
          assert.ok(text.includes(tr("isolation.returnedWorkspace")));
          assert.ok(text.includes(tr("isolation.cleaningWorkspace")));
        }
      } finally {
        await mounted.close();
      }
    }
  } finally {
    api.isolationStatus = originalStatus;
  }
});

test("integration recovery uses integrating and returning copy with resultCommit", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "rebind-pending", resultCommit: "published" };
  api.isolationStatus = async () => ({ isolation, effectiveState: isolation.state, suggestion: null });
  const mounted = await mount(projection("integrate-rebind", isolation));
  try {
    const text = mounted.container.textContent ?? "";
    assert.ok(text.includes(tr("isolation.returningWorkspace")));
    assert.ok(text.includes(tr("isolation.integratingChanges")));
    assert.deepEqual(markStates(mounted.container), ["done", "current", "pending"]);
    assert.ok(text.includes(base.worktreePath), "stuck recovery still exposes the worktree path");
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("idle recovery has no spinner and in-flight recovery shows activity while hiding the path", async () => {
  const originalStatus = api.isolationStatus;
  const originalRecover = api.isolationRecover;
  const isolation: SessionIsolation = { ...base, state: "rebind-pending", resultCommit: "published" };
  api.isolationStatus = async () => ({ isolation, effectiveState: isolation.state, suggestion: null });
  let finish!: (session: SessionProjection) => void;
  api.isolationRecover = () => new Promise((resolve) => { finish = resolve; });
  const mounted = await mount(projection("path-progress", isolation));
  try {
    assert.ok(mounted.container.textContent?.includes(base.worktreePath));
    assert.equal(mounted.container.querySelector('.ui-dock-card-glyph .ui-spinner'), null);
    assert.equal(mounted.container.querySelector('.isolation-card')?.getAttribute('aria-busy'), 'false');
    assert.equal(mounted.container.querySelector('.ui-dock-card-title')?.textContent, tr('isolation.recoveryNeeded'));
    const retry = buttons(mounted.container).find((button) => button.textContent === tr("isolation.retryRecovery"));
    assert.ok(retry && !retry.disabled);
    await act(async () => { retry.click(); await wait(); });
    assert.equal(mounted.container.textContent?.includes(base.worktreePath), false);
    assert.ok(mounted.container.querySelector('.ui-dock-card-glyph .ui-spinner'));
    assert.equal(mounted.container.querySelector('.isolation-card')?.getAttribute('aria-busy'), 'true');
    await act(async () => { finish(projection("path-progress", isolation)); await wait(); });
    assert.equal(mounted.container.querySelector('.ui-dock-card-glyph .ui-spinner'), null);
    assert.equal(mounted.container.querySelector('.isolation-card')?.getAttribute('aria-busy'), 'false');
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
    api.isolationRecover = originalRecover;
  }
});

test("retry recovery stays hidden while an integration or recovery is still moving", async () => {
  const originalStatus = api.isolationStatus;
  const originalRecover = api.isolationRecover;
  let isolation: SessionIsolation = {
    ...base,
    state: "merging",
    publish: { expectedTargetSha: "target", resultCommit: "result", snapshotSha: "snapshot", targetRef: "refs/heads/main" },
  };
  api.isolationStatus = async () => ({ isolation, effectiveState: isolation.state, suggestion: null });
  let mounted = await mount(projection("merging-live", isolation));
  try {
    const hasRetry = () => buttons(mounted.container).some((button) => button.textContent === tr("isolation.retryRecovery"));
    assert.equal(hasRetry(), false, "a fresh merging phase is in flight, not stuck");
    assert.ok(mounted.container.querySelector(".ui-dock-card-glyph .ui-spinner"));
    await mounted.close();
    isolation = { ...base, state: "rebind-pending", resultCommit: "published" };
    let finish!: (session: SessionProjection) => void;
    api.isolationRecover = () => new Promise((resolve) => { finish = resolve; });
    mounted = await mount(projection("recover-in-flight", isolation));
    const retry = buttons(mounted.container).find((button) => button.textContent === tr("isolation.retryRecovery"));
    assert.ok(retry);
    await act(async () => { retry.click(); await wait(); });
    assert.equal(hasRetry(), false, "retry hides while its own request runs");
    await act(async () => { finish(projection("recover-in-flight", isolation)); await wait(); });
    assert.equal(hasRetry(), true, "an unfinished phase offers retry again once idle");
  } finally {
    await mounted.close();
    api.isolationStatus = originalStatus;
    api.isolationRecover = originalRecover;
  }
});

test("discard confirmation closes when the session changes", async () => {
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  const mounted = await mount(projection("discard-session-a", isolation));
  try {
    const more = named(mounted.container, tr("common.more"));
    assert.ok(more);
    await act(async () => { more!.click(); await wait(); });
    const deleteEntry = [...document.querySelectorAll('[role="menuitem"]')]
      .find((entry) => entry.textContent === tr("sidebar.sessionlist.deleteSession"));
    assert.ok(deleteEntry);
    await act(async () => { (deleteEntry as HTMLButtonElement).click(); await wait(); });
    assert.ok(document.body.textContent?.includes(tr("sidebar.sessionlist.deleteSession")));
    await act(async () => {
      seedSessionCache(projection("discard-session-b", isolation));
      activateSession("discard-session-b");
      await wait();
    });
    assert.equal(document.body.textContent?.includes(tr("sidebar.sessionlist.deleteSession")), false);
  } finally {
    await act(async () => { document.querySelectorAll(".dialog-backdrop, [role=dialog]").forEach((node) => node.remove()); });
    await mounted.close();
    api.isolationStatus = originalStatus;
  }
});

test("changes-ready opens a commit-and-push dialog and calls the push endpoint", async () => {
  const originalStatus = api.isolationStatus;
  const originalPush = api.isolationPush;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false },
  });
  let pushed: { branch?: string; message?: string } | undefined;
  api.isolationPush = async (_id, input) => {
    pushed = input;
    return { ok: true as const, branch: input?.branch ?? "", remote: "origin", commit: "abc" };
  };
  const mounted = await mount(projection("push-ui", isolation));
  try {
    const push = buttons(mounted.container).find((button) => button.textContent === tr("isolation.commitAndPush"));
    assert.ok(push && !push.disabled);
    await act(async () => { push!.click(); await wait(); });
    const dialog = document.querySelector('[role="dialog"]');
    assert.ok(dialog);
    const inputs = [...(dialog as Element).querySelectorAll<HTMLInputElement>(".isolation-push-field input")];
    assert.equal(inputs.length, 2);
    assert.equal(inputs[0]!.value, base.worktreeBranch);
    const confirm = [...(dialog as Element).querySelectorAll("button")]
      .find((button) => button.textContent === tr("isolation.commitAndPush"));
    assert.ok(confirm);
    await act(async () => { (confirm as HTMLButtonElement).click(); await wait(); });
    assert.ok(pushed);
    assert.equal(pushed!.branch, base.worktreeBranch);
  } finally {
    await act(async () => { document.querySelectorAll(".dialog-backdrop, [role=dialog]").forEach((node) => node.remove()); });
    await mounted.close();
    api.isolationStatus = originalStatus;
    api.isolationPush = originalPush;
  }
});

test("Review changes hands Branch scope to the matching session", async () => {
  const { consumeReviewScope } = await import("../widgets/reviewScopeHandoff.ts");
  const { workspacePresentationKey } = await import("../../../apps/web/src/store.ts");
  const originalStatus = api.isolationStatus;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({ isolation, effectiveState: isolation.state, suggestion: readySuggestion,
    actions: { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false } });
  const view = await mount(projection("review-branch-handoff", isolation));
  try {
    const button = named(view.container, tr("isolation.reviewChanges"));
    assert.ok(button && !button.disabled);
    await act(async () => { button.click(); await wait(); });
    assert.equal(consumeReviewScope(workspacePresentationKey("git-review-handoff", "ui-test", "another-session")), undefined);
    assert.deepEqual(consumeReviewScope(workspacePresentationKey("git-review-handoff", "ui-test", "review-branch-handoff")), { scope: "branch" });
  } finally { await view.close(); api.isolationStatus = originalStatus; }
});

async function mountMenuAction(session: SessionProjection, closeMenu: () => void = () => {}) {
  const { IsolationMenuAction } = await import("../widgets/IsolationMenuAction.tsx");
  seedSessionCache(session);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(IsolationMenuAction, { sessionId: session.id, status: session.status, closeMenu }));
    await wait();
  });
  return { container, async close() { await act(async () => root.unmount()); container.remove(); } };
}

async function mountMoveItem(session: SessionProjection, closeMenu: () => void = () => {}) {
  const { IsolateMoveItem } = await import("../widgets/IsolationMenuAction.tsx");
  seedSessionCache(session);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(IsolateMoveItem, { sessionId: session.id, status: session.status, closeMenu }));
    await wait();
  });
  return { container, async close() { await act(async () => root.unmount()); container.remove(); } };
}

const allowAll = { canReview: true, canMerge: true, canKeep: true, canResolve: false, canDiscard: true, canRecover: false, canAbandon: false };

test("session menu returns an isolation with nothing to integrate", async () => {
  const originalStatus = api.isolationStatus;
  const originalReturn = api.isolationReturn;
  const originalMerge = api.isolationMerge;
  const isolation: SessionIsolation = { ...base, state: "active" };
  api.isolationStatus = async () => ({
    isolation, effectiveState: "active",
    suggestion: { eligible: false, hasChanges: false, targetBranch: "main", targetDirty: false, revision: "", reason: "no-changes" },
    actions: { ...allowAll, canMerge: false },
  });
  const calls: string[] = [];
  api.isolationReturn = async (id) => { calls.push(`return:${id}`); return projection(id, isolation, { isolation: undefined }); };
  api.isolationMerge = async () => { calls.push("merge"); throw new Error("unexpected"); };
  let closed = 0;
  const view = await mountMenuAction(projection("menu-return", isolation), () => { closed++; });
  try {
    const entry = buttons(view.container).find((b) => b.textContent === tr("isolation.returnTo", { branch: "main" }));
    assert.ok(entry);
    await act(async () => { entry!.click(); await wait(); });
    assert.deepEqual(calls, ["return:menu-return"]);
    assert.equal(closed, 1);
  } finally {
    await view.close();
    api.isolationStatus = originalStatus;
    api.isolationReturn = originalReturn;
    api.isolationMerge = originalMerge;
  }
});

test("session menu integrates committed work after confirmation and never offers return", async () => {
  const { resolveAlert } = await import("../../../apps/web/src/alerts.ts");
  const originalStatus = api.isolationStatus;
  const originalReturn = api.isolationReturn;
  const originalMerge = api.isolationMerge;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  api.isolationStatus = async () => ({ isolation, effectiveState: "merge-ready", suggestion: readySuggestion, actions: allowAll });
  const calls: string[] = [];
  api.isolationReturn = async () => { calls.push("return"); throw new Error("unexpected"); };
  api.isolationMerge = async (id) => {
    calls.push(`merge:${id}`);
    return { ok: true as const, commit: "abc", targetBranch: "main", finalized: true, session: projection(id, isolation, { isolation: undefined }) };
  };
  const view = await mountMenuAction(projection("menu-merge", isolation));
  try {
    assert.equal(buttons(view.container).some((b) => b.textContent === tr("isolation.returnTo", { branch: "main" })), false);
    const entry = buttons(view.container).find((b) => b.textContent === tr("isolation.integrateInto", { branch: "main" }));
    assert.ok(entry);
    await act(async () => { entry!.click(); await wait(); });
    assert.deepEqual(calls, []);
    await act(async () => { resolveAlert(true); await wait(); await wait(); });
    assert.deepEqual(calls, ["merge:menu-merge"]);
    const { integrationMarkOf } = await import("../widgets/isolationIntegrating.ts");
    assert.equal(integrationMarkOf("menu-merge")?.phase, "landed", "the row's badge lands as merged");
  } finally {
    await view.close();
    api.isolationStatus = originalStatus;
    api.isolationReturn = originalReturn;
    api.isolationMerge = originalMerge;
  }
});

test("session menu integrates even when the status predicted a refusal, and a refusal offers the chat", async () => {
  const { resolveAlert } = await import("../../../apps/web/src/alerts.ts");
  const { getState, setSidebarOpen, clearUiError } = await import("../../../apps/web/src/store.ts");
  const { integrationMarkOf } = await import("../widgets/isolationIntegrating.ts");
  const originalStatus = api.isolationStatus;
  const originalMerge = api.isolationMerge;
  const isolation: SessionIsolation = { ...base, state: "merge-ready" };
  // Overlapping edits in the destination: the status read says no merge yet.
  api.isolationStatus = async () => ({ isolation, effectiveState: "merge-ready", suggestion: readySuggestion, actions: { ...allowAll, canMerge: false } });
  const calls: string[] = [];
  let refuse: (cause: Error) => void = () => {};
  api.isolationMerge = (id) => {
    calls.push(`merge:${id}`);
    return new Promise((_resolve, reject) => { refuse = reject; });
  };
  let closed = 0;
  const view = await mountMenuAction(projection("menu-refused", isolation), () => { closed++; });
  try {
    const label = tr("isolation.integrateInto", { branch: "main" });
    assert.equal(buttons(view.container).some((b) => b.textContent === `${label}…`), false, "the entry no longer just opens the chat");
    const entry = buttons(view.container).find((b) => b.textContent === label);
    assert.ok(entry);
    await act(async () => { entry!.click(); await wait(); });
    assert.equal(closed, 1);
    await act(async () => { resolveAlert(true); await wait(); await wait(); });
    assert.deepEqual(calls, ["merge:menu-refused"]);
    assert.deepEqual(integrationMarkOf("menu-refused"), { phase: "integrating", branch: "main" }, "the row's badge shows the merge running");
    await act(async () => { refuse(new Error("The destination has uncommitted edits in the same files")); await wait(); await wait(); });
    assert.equal(integrationMarkOf("menu-refused"), null);
    const action = getState().uiErrorAction;
    assert.equal(action?.label, tr("notify.openChat"), "a refusal offers the chat, whose card has the way forward");
    setSidebarOpen(true);
    void action!.run();
    assert.equal(getState().sidebarOpen, false, "opening the chat closes the phone Navigator");
  } finally {
    clearUiError();
    setSidebarOpen(false);
    await view.close();
    api.isolationStatus = originalStatus;
    api.isolationMerge = originalMerge;
  }
});

test("a page that asks about an isolated chat is offered its review and its integration, and nothing it cannot finish", async () => {
  const { resolveAlert } = await import("../../../apps/web/src/alerts.ts");
  const { isolationWorkActions } = await import("../widgets/workActions.ts");
  const originalStatus = api.isolationStatus;
  const originalMerge = api.isolationMerge;
  const ready: SessionIsolation = { ...base, state: "merge-ready" };
  let isolation: SessionIsolation = ready;
  const asked: string[] = [];
  const merged: string[] = [];
  api.isolationStatus = async (id) => { asked.push(id); return { isolation, effectiveState: isolation.state, suggestion: readySuggestion, actions: allowAll }; };
  api.isolationMerge = async (id) => {
    merged.push(id);
    return { ok: true as const, commit: "abc", targetBranch: "main", finalized: true, session: projection(id, ready, { isolation: undefined, isolationMerge: { targetBranch: "main", commit: "abc", at: 5 } }) };
  };
  try {
    seedSessionCache(projection("work-plain", ready, { isolation: undefined }));
    assert.deepEqual(isolationWorkActions.read("work-plain"), [], "an ordinary chat is answered without asking the server");
    assert.deepEqual(asked, []);

    seedSessionCache(projection("work-ready", ready));
    const actions = await isolationWorkActions.read("work-ready");
    assert.deepEqual(actions.map(({ label, main, leads }) => [label, !!main, !!leads]), [
      [tr("isolation.reviewChanges"), false, true],
      [tr("isolation.integrateInto", { branch: "main" }), true, false],
    ]);
    const going = actions[1]!.run();
    await wait();
    resolveAlert(false);
    await going;
    assert.deepEqual(merged, [], "nothing is merged without a yes");
    const gone = actions[1]!.run();
    await wait();
    resolveAlert(true);
    await gone;
    assert.deepEqual(merged, ["work-ready"]);
    assert.equal(getState().sessions.find(({ id }) => id === "work-ready")?.isolationMerge?.targetBranch, "main", "the list knows it landed");

    isolation = { ...base, state: "conflict", conflict: { message: "x", files: ["a"] } };
    seedSessionCache(projection("work-conflict", isolation));
    assert.deepEqual(await isolationWorkActions.read("work-conflict"), [], "a conflict is explained by the chat's own card");
    isolation = ready;
    seedSessionCache(projection("work-busy", ready, { status: "working" }));
    assert.deepEqual(await isolationWorkActions.read("work-busy"), []);
  } finally {
    api.isolationStatus = originalStatus;
    api.isolationMerge = originalMerge;
  }
});

test("session menu sends blocked or busy isolations to the card instead of integrating", async () => {
  const { isolationMenuChoice } = await import("../widgets/IsolationMenuAction.tsx");
  const conflict: SessionIsolation = { ...base, state: "conflict", conflict: { files: ["a.ts"], message: "" } } as SessionIsolation;
  const status = (isolation: SessionIsolation, actions = allowAll): IsolationStatusDto => ({
    isolation, effectiveState: isolation.state, suggestion: readySuggestion, actions,
  });
  assert.equal(isolationMenuChoice(status(conflict), "idle")?.kind, "open");
  assert.equal(isolationMenuChoice(status({ ...base, state: "merge-ready" }, { ...allowAll, canMerge: false }), "idle")?.kind, "open");
  assert.equal(isolationMenuChoice(status({ ...base, state: "merge-ready" }), "working"), null);
  assert.equal(isolationMenuChoice(status({ ...base, state: "cleanup-pending" } as SessionIsolation), "idle"), null);
  assert.equal(isolationMenuChoice({ isolation: null, suggestion: null }, "idle"), null);
  // A vanished workspace holds nothing to integrate: the menu only returns it.
  const vanished = (actions = allowAll): IsolationStatusDto => ({
    isolation: { ...base, state: "active" },
    effectiveState: "missing",
    suggestion: { eligible: false, hasChanges: false, targetBranch: "main", targetDirty: false, revision: "", reason: "missing" },
    actions,
  });
  assert.equal(isolationMenuChoice(vanished(), "idle")?.kind, "return");
  assert.equal(isolationMenuChoice(vanished({ ...allowAll, canDiscard: false }), "idle"), null);
  assert.equal(isolationMenuChoice(vanished(), "working"), null);
});

test("an ordinary chat in a project with isolation is offered the move into an isolated workspace", async () => {
  const { resolveAlert } = await import("../../../apps/web/src/alerts.ts");
  const { beginProjectListRequest, publishProjectList } = await import("../../../apps/web/src/store.ts");
  const { canIsolateSession } = await import("../widgets/IsolationMenuAction.tsx");
  const enabled = { defaults: { isolation: "workspace" as const } };
  assert.equal(canIsolateSession(enabled, "idle"), true);
  assert.equal(canIsolateSession(enabled, "working"), false);
  assert.equal(canIsolateSession(enabled, "archived"), false);
  assert.equal(canIsolateSession({ defaults: {} }, "idle"), false, "isolation is opt-in per project");
  assert.equal(canIsolateSession({ ...enabled, remote: { kind: "ssh", connectionId: "c1" } }, "idle"), false);
  assert.equal(canIsolateSession(undefined, "idle"), false);

  publishProjectList(beginProjectListRequest(), [{ id: "ui-test", name: "UI", path: "/repo", createdAt: 1, defaults: { isolation: "workspace" } }]);
  const originalStatus = api.isolationStatus;
  const originalIsolate = api.isolationIsolate;
  const calls: string[] = [];
  api.isolationStatus = async () => { calls.push("status"); return { isolation: null, suggestion: null }; };
  api.isolationIsolate = async (id) => {
    calls.push(`isolate:${id}`);
    return { ok: true as const, targetBranch: "main", originUncommitted: 0, session: projection(id, { ...base, state: "active" }) };
  };
  const plain = { ...projection("menu-plain", { ...base, state: "active" }), isolation: undefined };
  // The move lives in the menu's Move to list; the actions entry has nothing
  // to say about an ordinary chat.
  const actions = await mountMenuAction(plain);
  assert.equal(buttons(actions.container).length, 0, "no isolation action for an ordinary chat");
  await actions.close();
  const view = await mountMoveItem(plain);
  try {
    const entry = buttons(view.container).find((b) => b.textContent === tr("isolation.moveShort"));
    assert.ok(entry, "the Move to list offers the isolated workspace");
    await act(async () => { entry!.click(); await wait(); });
    assert.deepEqual(calls, [], "an ordinary chat needs no status read, and nothing moves before the confirmation");
    await act(async () => { resolveAlert(true); await wait(); await wait(); });
    assert.deepEqual(calls, ["isolate:menu-plain"]);
    assert.equal(buttons(view.container).length, 0, "an isolated chat is not offered the move again");
  } finally {
    await view.close();
    api.isolationStatus = originalStatus;
    api.isolationIsolate = originalIsolate;
  }
});
