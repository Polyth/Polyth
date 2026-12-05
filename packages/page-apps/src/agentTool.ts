// `polyth_apps` and the short behavior section that routes "make me an app"
// here instead of to a Polyth package. Server-only. The tool acts only for
// the turn's own person, in the turn's Space: an app is that person's, and a
// turn with no person (system work) has no apps to keep.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { AgentCapabilityContribution, JsonObject, SpaceContext, ToolExecutionContext } from "@polyth/contracts";
import { PAGE_STORAGE_MAX_VALUE_BYTES } from "@polyth/chat-blocks/page";
import { APP_LIMITS, PAGE_APPS_PACKAGE_ID, invalidInput, notFound, tooLarge, type AppView } from "./apps.ts";
import type { PageAppsService } from "./service.ts";

export const PAGE_APPS_TOOL_ID = `${PAGE_APPS_PACKAGE_ID}.tool`;
export const PAGE_APPS_TOOL_NAME = "polyth_apps";

export const PAGE_APPS_RULE = [
  "## Apps",
  "",
  `When the person asks for an app (a tracker, checklist, calculator or other small tool they will come back to), write it as one self-contained HTML page that keeps its state in \`window.polyth.storage\` and save it with ${PAGE_APPS_TOOL_NAME} (action save). It opens from Apps, in a window of its own, sandboxed: no network and no access to chats, files or agents. Build a Polyth package only when they want Polyth itself to change (a panel, setting, chat action, agent tool or integration).`,
].join("\n");

export function pageAppsRuleSection(): string {
  return PAGE_APPS_RULE;
}

export interface PageAppsToolDeps {
  service: PageAppsService;
  /** The person's context in the Space, or undefined (no such member). */
  personSpace(userId: string, spaceId: string): SpaceContext | undefined;
  /** Who a chat is private to, if anyone; undefined when nothing is known. */
  sessionPrivacy?(spaceId: string, sessionId: string): { privateTo?: string } | undefined;
}

const ACTIONS = ["list", "get", "save"] as const;
type Action = typeof ACTIONS[number];

const inputSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [...ACTIONS],
      description: "list: the person's apps. get: one app's page, to change it. save: keep a page as an app (new, or a new version of the same one).",
    },
    id: { type: "string", description: "get: the app. save: replace this app's page (from list), instead of matching by file or name." },
    title: { type: "string", description: `save: the app's name, up to ${APP_LIMITS.titleChars} characters. Required for a new app; with id it renames.` },
    file: {
      type: "string",
      description: "save: project-relative .html file in this chat's checkout (for example _out/tracker.html). Saving the same file again updates the same app. Give file or html, not both.",
    },
    html: { type: "string", description: "save: the whole page, when it is not in a file. Saved again from this chat under the same name, it updates the same app." },
  },
};

const DESCRIPTION = [
  "Make and update the person's own apps: a tracker, checklist, calculator or other small tool they open from Apps (the launcher) in a window of its own and come back to. Use this, not a Polyth package, whenever they ask for an app.",
  `An app is one self-contained HTML page (full document or body fragment, up to ${APP_LIMITS.htmlBytes / 1024} KB) in a sandbox: scripts run, but there is no network, no external file, and no access to chats, files, tools or models; window.polyth.send does nothing in an app.`,
  `Keep its state in window.polyth.storage, shaped like localStorage (getItem, setItem, removeItem, clear, keys()): read it on load, write on every change, as JSON strings; up to ${APP_LIMITS.storageKeys} keys, ${PAGE_STORAGE_MAX_VALUE_BYTES / 1024} KB a value, ${APP_LIMITS.storageBytes / 1024} KB in all. The real localStorage and cookies do not exist there.`,
  "Write the page to a project file, then save with file (or pass html). To change an app, list, get its page, edit it and save with its id. Only the person sees their apps; renaming and removing are theirs to do in Apps.",
].join(" ");

const when = (time: number): string => new Date(time).toISOString().slice(0, 16).replace("T", " ");
const line = (app: AppView): string => `- ${app.id} · “${app.title}” · version ${app.version} · ${Math.ceil(app.bytes / 1024)} KB · updated ${when(app.updatedAt)}`;

/** A project-relative .html file inside the chat's checkout, never outside it
 *  (no absolute path, no `..`, no symlink that leaves the checkout). */
export function readProjectPage(cwd: string, file: unknown): { html: string; from: string } {
  if (typeof file !== "string" || file.trim() === "") throw invalidInput("file must be a project-relative path");
  const from = file.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  if (isAbsolute(from) || from.split("/").some((part) => part === ".." || part === "") || from.length > APP_LIMITS.sourceChars) {
    throw invalidInput("file must be a path inside this project, like _out/app.html");
  }
  if (!/\.html?$/i.test(from)) throw invalidInput("file must be an .html page");
  let root: string;
  let target: string;
  try {
    root = realpathSync(cwd);
    target = realpathSync(resolve(root, from));
  } catch {
    throw notFound(`No file ${from} in this project on the Polyth host; write it first, or pass html`);
  }
  const inside = relative(root, target);
  if (inside === "" || inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside)) {
    throw invalidInput("file must be a path inside this project");
  }
  const stat = lstatSync(target);
  if (!stat.isFile()) throw invalidInput(`${from} is not a file`);
  if (stat.size > APP_LIMITS.htmlBytes) throw tooLarge(`${from} is larger than ${APP_LIMITS.htmlBytes / 1024} KB, the most an app can be`);
  return { html: readFileSync(target, "utf8"), from };
}

export function createPageAppsTool(deps: PageAppsToolDeps): AgentCapabilityContribution {
  const person = (ctx: ToolExecutionContext): SpaceContext => {
    if (!ctx.spaceId || !ctx.sessionId) throw invalidInput(`${PAGE_APPS_TOOL_NAME} needs a Polyth chat`);
    if (!ctx.actorUserId || ctx.actorUserId.startsWith("system:")) {
      throw Object.assign(new Error("Apps belong to a person, and this turn acts for nobody"), { code: "forbidden" });
    }
    const space = deps.personSpace(ctx.actorUserId, ctx.spaceId);
    if (!space) throw Object.assign(new Error("The person of this chat is not a member of its Space"), { code: "forbidden" });
    return space;
  };

  // Apps are personal. In a chat other people read, the tool sees only the
  // apps saved from that chat, so their names and pages never surface there;
  // the person's whole list is reachable from a chat private to them.
  const visible = (ctx: ToolExecutionContext): ((app: AppView) => boolean) => {
    const privacy = deps.sessionPrivacy?.(ctx.spaceId!, ctx.sessionId);
    if (privacy === undefined || privacy.privateTo === ctx.actorUserId) return () => true;
    return (app) => app.source?.sessionId === ctx.sessionId;
  };

  const reachable = async (space: SpaceContext, id: unknown, ctx: ToolExecutionContext): Promise<void> => {
    const { apps } = await deps.service.list(space);
    const app = apps.find((candidate) => candidate.id === id);
    if (!app || !visible(ctx)(app)) throw notFound();
  };

  const save = async (space: SpaceContext, input: JsonObject, ctx: ToolExecutionContext): Promise<string> => {
    const hasFile = input.file !== undefined;
    const hasHtml = input.html !== undefined;
    if (hasFile === hasHtml) throw invalidInput("save needs file or html (one of them)");
    const page = hasFile ? readProjectPage(ctx.cwd, input.file) : { html: input.html, from: undefined };
    if (input.id !== undefined) {
      await reachable(space, input.id, ctx);
      const { app, outcome } = await deps.service.replace(space, input.id, { title: input.title, html: page.html });
      return outcome === "unchanged"
        ? `“${app.title}” already has this page (version ${app.version}).`
        : `Updated “${app.title}” (${app.id}) to version ${app.version}. An open window of it reloads when it next has focus.`;
    }
    const source = page.from
      ? { sessionId: ctx.sessionId, projectId: ctx.projectId, from: page.from }
      : { sessionId: ctx.sessionId };
    const { app, outcome } = await deps.service.save(space, { title: input.title, html: page.html, source });
    if (outcome === "unchanged") return `“${app.title}” (${app.id}) already has this page (version ${app.version}).`;
    if (outcome === "updated") return `Updated “${app.title}” (${app.id}) to version ${app.version}. An open window of it reloads when it next has focus.`;
    return `Saved the app “${app.title}” (${app.id}). The person opens it from Apps in the launcher, or in a window of its own; it keeps what it stores in window.polyth.storage.`;
  };

  const run = async (input: JsonObject, ctx: ToolExecutionContext): Promise<{ output: string; metadata?: JsonObject }> => {
    const action = input.action as Action;
    if (!ACTIONS.includes(action)) throw invalidInput(`action must be ${ACTIONS.join(", ")}`);
    const space = person(ctx);
    if (action === "list") {
      const apps = (await deps.service.list(space)).apps.filter(visible(ctx));
      return { output: apps.length === 0 ? "No apps yet." : apps.map(line).join("\n"), metadata: { count: apps.length } };
    }
    if (action === "get") {
      await reachable(space, input.id, ctx);
      const { app, html, storage } = await deps.service.open(space, input.id);
      return { output: `${line(app)}\nStored keys: ${Object.keys(storage).length}.\nPage:\n${html}` };
    }
    return { output: await save(space, input, ctx) };
  };

  return {
    descriptor: {
      id: PAGE_APPS_TOOL_ID,
      kind: "tool",
      owner: PAGE_APPS_PACKAGE_ID,
      scope: "deployment",
      revision: "1",
      name: PAGE_APPS_TOOL_NAME,
      description: DESCRIPTION,
      inputSchema,
      // Reads a page from the chat's own checkout; what it writes is the
      // person's own sandboxed app, which is given nothing to misuse, so it
      // asks for no approval. Removing an app stays the person's own action.
      trust: "workspace",
      mutating: false,
    },
    execute: run,
  };
}
