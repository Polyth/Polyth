import type { Disposable, RouteHandler, SpaceContext } from "@polyth/contracts";
import { roleAtLeast } from "@polyth/contracts";
import {
  CONTEXT_SOURCES,
  localOnlyRemoteAccess,
  type ContextSourcePolicy,
  type ServerPackage,
  type ServerPackageHost,
} from "@polyth/plugins";
import { firstRequestTokens, reportTotals } from "./report.ts";
import { chatSourceRows, createChatOverridesStore, normalizeChatOverrides } from "./chat.ts";
import { createContextPolicyStore } from "./store.ts";
import { settingsPage } from "./settingsPage.ts";
import { subagentRule } from "./subagents.ts";
import {
  CONTEXT_CHAT_PATH,
  CONTEXT_PACKAGE_ID,
  CONTEXT_POLICY_PATH,
  CONTEXT_REPORT_PATH,
  FULL_PROFILE_ID,
  chatRule,
  profileFor,
  ruleFor,
  type ChatSourcesView,
  type ContextPolicySnapshot,
  type ContextReport,
} from "./types.ts";

const publicError = (cause: unknown): { status: number; code: string; message: string } => {
  const code = typeof (cause as { code?: unknown })?.code === "string" ? (cause as { code: string }).code : "unavailable";
  const message = cause instanceof Error ? cause.message : "Context settings are unavailable";
  if (code === "invalid-input") return { status: 400, code, message };
  if (code === "conflict") return { status: 409, code, message };
  if (code === "forbidden") return { status: 403, code, message };
  // A chat of another Space reads like one that does not exist.
  if (code === "not-found") return { status: 404, code, message: "Chat not found" };
  return { status: 503, code: "unavailable", message: "Context settings are unavailable" };
};

const ID_RE = /^[\x21-\x7e]{1,128}$/;
const queryId = (url: URL, name: string): string | undefined => {
  const value = url.searchParams.get(name);
  return value && ID_RE.test(value) ? value : undefined;
};

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const dirOf = (spaceId: string): string =>
    host.spaceStorage(host.systemSpaceContext(spaceId)).packageDir(CONTEXT_PACKAGE_ID);
  const store = createContextPolicyStore(dirOf);
  const chats = createChatOverridesStore(dirOf);
  let installed: Disposable | undefined;
  // A chat's first request never changes once it is recorded.
  const measured = new Map<string, { projectId: string; tokens: number }>();

  // A chat's own switch only takes a source away; the profile answers the rest.
  const policy: ContextSourcePolicy = (source, scope) => {
    const own = scope.sessionId ? chatRule(chats.read(scope.spaceId, scope.sessionId), source) : undefined;
    if (own) return own;
    const saved = store.read(scope.spaceId);
    const profile = profileFor(saved, scope);
    return scope.worker ? subagentRule(saved, profile, source) : ruleFor(profile, source);
  };

  /** The chat as the caller may see it: the Space-scoped service refuses a
   *  chat of another Space or one hidden from this person. */
  const chatView = async (space: SpaceContext, sessionId: string): Promise<ChatSourcesView> => {
    const sources = host.services.get(CONTEXT_SOURCES);
    if (!sources) throw Object.assign(new Error("context sources are unavailable"), { code: "unavailable" });
    const session = await host.forSpace(space).sessions.snapshot(sessionId);
    const harnessId = session.resolvedHarnessId
      ?? (session.harness?.mode === "pinned" ? session.harness.harnessId : undefined);
    const rows = await sources.report({
      space,
      projectId: session.projectId,
      sessionId,
      ...(harnessId ? { harnessId } : {}),
    });
    const profile = profileFor(store.read(space.spaceId), { projectId: session.projectId, harnessId });
    // A chat whose harness is not chosen yet starts on a per-chat runtime unless told otherwise.
    const perChat = harnessId && sources.perChat
      ? await sources.perChat({ space, projectId: session.projectId, harnessId }).catch(() => true)
      : true;
    return {
      sessionId,
      ...chatSourceRows(rows, profile, chats.read(space.spaceId, sessionId)),
      canEdit: roleAtLeast(space.role, "member"),
      perChat,
    };
  };

  const snapshot = (space: SpaceContext): ContextPolicySnapshot =>
    ({ policy: store.read(space.spaceId), canManage: roleAtLeast(space.role, "admin") });

  /** Only a chat of this Space, in the project the caller named, is measured. */
  const measure = async (space: SpaceContext, projectId: string | undefined, sessionId: string): Promise<number | undefined> => {
    const key = `${space.spaceId}\0${sessionId}`;
    const known = measured.get(key);
    if (known) return !projectId || known.projectId === projectId ? known.tokens : undefined;
    const sessions = host.forSpace(space).sessions;
    const session = await sessions.snapshot(sessionId).catch(() => undefined);
    if (!session || (projectId && session.projectId !== projectId)) return undefined;
    const tokens = await firstRequestTokens((afterSeq, limit) =>
      sessions.events(sessionId, afterSeq, { direction: "forward", limit }));
    if (tokens !== undefined) {
      if (measured.size >= 500) measured.delete(measured.keys().next().value!);
      measured.set(key, { projectId: session.projectId, tokens });
    }
    return tokens;
  };

  const routes: RouteHandler = async (request) => {
    const { path, method, space, url, body, json } = request;
    if (path !== CONTEXT_POLICY_PATH && path !== CONTEXT_REPORT_PATH && path !== CONTEXT_CHAT_PATH) return false;
    try {
      if (path === CONTEXT_POLICY_PATH && method === "GET") {
        json(200, snapshot(space));
        return true;
      }
      if (path === CONTEXT_POLICY_PATH && method === "PUT") {
        // The policy decides what every chat of the Space is told.
        if (!roleAtLeast(space.role, "admin")) {
          throw Object.assign(new Error("Only Space admins can change what Polyth adds to chats"), { code: "forbidden" });
        }
        const input = await body();
        store.save(space.spaceId, input.policy, input.expectedRevision);
        await host.services.get(CONTEXT_SOURCES)?.changed();
        json(200, snapshot(space));
        return true;
      }
      if (path === CONTEXT_CHAT_PATH && method === "GET") {
        const sessionId = queryId(url, "sessionId");
        if (!sessionId) throw Object.assign(new Error("name a chat"), { code: "invalid-input" });
        json(200, await chatView(space, sessionId));
        return true;
      }
      if (path === CONTEXT_CHAT_PATH && method === "PUT") {
        const input = await body();
        const sessionId = typeof input.sessionId === "string" && ID_RE.test(input.sessionId) ? input.sessionId : undefined;
        if (!sessionId) throw Object.assign(new Error("name a chat"), { code: "invalid-input" });
        // A viewer reads chats; changing what a chat's agent gets is a member's.
        if (!roleAtLeast(space.role, "member")) {
          throw Object.assign(new Error("Only Space members can change a chat's tools"), { code: "forbidden" });
        }
        const overrides = normalizeChatOverrides(input);
        await host.forSpace(space).sessions.snapshot(sessionId);
        chats.save(space.spaceId, sessionId, overrides);
        await host.services.get(CONTEXT_SOURCES)?.changed();
        json(200, await chatView(space, sessionId));
        return true;
      }
      if (path === CONTEXT_REPORT_PATH && method === "GET") {
        const sources = host.services.get(CONTEXT_SOURCES);
        if (!sources) throw Object.assign(new Error("context sources are unavailable"), { code: "unavailable" });
        const projectId = queryId(url, "projectId");
        const harnessId = queryId(url, "harnessId");
        const sessionId = queryId(url, "sessionId");
        const rows = await sources.report({
          space,
          ...(projectId ? { projectId } : {}),
          ...(harnessId ? { harnessId } : {}),
          ...(sessionId ? { sessionId } : {}),
        });
        const tokens = sessionId ? await measure(space, projectId, sessionId).catch(() => undefined) : undefined;
        const report: ContextReport = {
          profileId: profileFor(store.read(space.spaceId), { projectId, harnessId })?.id ?? FULL_PROFILE_ID,
          sources: rows,
          totals: reportTotals(rows),
          ...(tokens !== undefined ? { measured: { firstRequestTokens: tokens } } : {}),
        };
        json(200, report);
        return true;
      }
    } catch (cause) {
      const error = publicError(cause);
      json(error.status, { error: error.code, message: error.message });
      return true;
    }
    return false;
  };

  return {
    remoteAccess: localOnlyRemoteAccess([CONTEXT_PACKAGE_ID]),
    routes,
    settings: settingsPage,
    onEnable() {
      // Resolved here, not at registration: the host provides it during boot.
      installed ??= host.services.get(CONTEXT_SOURCES)?.setPolicy(CONTEXT_PACKAGE_ID, policy);
    },
    async onDisable() {
      const filtering = installed !== undefined && (store.filtering() || chats.filtering());
      await installed?.dispose();
      installed = undefined;
      // Chats that were told less get the full set back.
      if (filtering) await host.services.get(CONTEXT_SOURCES)?.changed();
    },
  };
}
