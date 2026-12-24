import type { JsonObject, JsonValue } from "@polyth/contracts";
import type { ToolActivityDescription } from "@polyth/web-sdk";
import type { FileDiff } from "./diff.ts";
import { fileDiffsFromInput, looksLikeDiff, splitFileDiffs } from "./diff.ts";
import { tr, type TranslationKey } from "./i18n/index.ts";
import {
  actionWords,
  describeMcpCall,
  effectiveToolCall,
  humanizeName,
  endTruncate,
  isNativeTodoTool,
  isPolythMcpCall,
  nativeTodoItems,
  type ActionGlyph,
  type ActionKey,
  type ActionWords,
  type McpCall,
  type McpCallView,
  type McpDescribeContext,
} from "./toolCallView.ts";
import type { ToolMsg } from "./reduce.ts";
import { shellCommandGlyph } from "./shellCommandGlyph.ts";

export { endTruncate };

export type ExecutionKind =
  | "shell"
  | "read"
  | "edit"
  | "write"
  | "create"
  | "delete"
  | "move"
  | "search"
  | "web"
  | "browser"
  | "mcp"
  | "subagent"
  | "test"
  | "git"
  | "tool";

export interface ExecutionPresentation {
  kind: ExecutionKind;
  /** What the step did, once finished: "Searched", "Picked a subagent model". */
  label: string;
  /** What the step is doing while it runs: "Searching", "Picking a subagent model". */
  activeLabel: string;
  /** The step updates the agent's plan. */
  plan?: boolean;
  /** What the step is drawn with: its kind, or the tool when that says more. */
  glyph: ActionGlyph;
  /** The glyph and the content already say what the step did (a search and
   *  its query, a page and its address, a command, a file): a line that draws
   *  the glyph leaves the action word out. */
  wordless?: boolean;
  /** The action in one word ("Reading" for "Reading a web page"), for a line
   *  that has no glyph and little room: the status line above the composer. */
  brief?: ActionWords;
  preview: string;
  path?: string;
  command?: string;
  query?: string;
  diff?: string;
  stats?: { add: number; del: number };
  files?: FileDiff[];
  /** Human projection of an MCP call (Polyth agent tools or another server). */
  mcp?: McpCallView;
  /** JavaScript of an OpenCode Code Mode `execute` call. */
  code?: string;
}

export interface ExecutionPathParts {
  filename: string;
  directory: string;
  relativePath: string;
}

const firstString = (input: JsonObject, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
};

const lineCount = (text: string): number => text === "" ? 0 : text.split(/\r?\n/).length;

function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let quote = "";
  let escaped = false;
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === ";" || (char === "&" && command[index + 1] === "&")) {
      segments.push(command.slice(start, index).trim());
      if (char === "&") index++;
      start = index + 1;
    }
  }
  segments.push(command.slice(start).trim());
  return segments.filter(Boolean);
}

function stripEnvironmentPrefix(segment: string): string {
  return segment
    .replace(/^env(?:\s+(?:-[A-Za-z]+|--[A-Za-z-]+(?:=\S+)?))*\s+/i, "")
    .replace(/^(?:(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/i, "")
    .trim();
}

function unwrapShellLauncher(command: string): string {
  const match = command.match(/^(?:\/(?:usr\/)?bin\/)?(?:(?:ba|da|z|k)?sh|fish)\s+(?:-[A-Za-z]*c[A-Za-z]*|--command)\s+([\s\S]+)$/i);
  if (!match) return command;
  const body = match[1]!.trim();
  const quote = body[0];
  return (quote === "'" || quote === '"') && body.at(-1) === quote
    ? body.slice(1, -1).trim()
    : body.replace(/^["']/, "").trim();
}

function compactCommandPaths(command: string): string {
  return command.replace(/(?:"[^"\n]*[\\/][^"\n]*"|'[^'\n]*[\\/][^'\n]*'|[^\s"'`;|&]+[\\/][^\s"'`;|&]+)/g, (token) => {
    const quote = token[0] === '"' || token[0] === "'" ? token[0] : "";
    const value = quote ? token.slice(1, -1) : token;
    if (/^[a-z]+:\/\//i.test(value) || value.length <= 52) return token;
    const compact = middleTruncatePath(value, 52);
    return quote ? `${quote}${compact}${quote}` : compact;
  });
}

export function cleanShellCommand(command: string): string {
  // Native runtimes commonly wrap the complete compound command in `sh -c`.
  // Unwrap before splitting so a leading formatter (`printf`) does not hide
  // the repository operation that follows it.
  const launched = unwrapShellLauncher(command.trim());
  const segments = shellSegments(launched);
  let operative = "";
  for (const candidate of segments) {
    if (/^(?:cd|pushd|popd)\b/i.test(candidate)) continue;
    if (/^(?:export|unset)\s+[A-Za-z_][A-Za-z0-9_]*(?:=|$)/i.test(candidate)) continue;
    const stripped = stripEnvironmentPrefix(candidate);
    if (stripped) operative = stripped;
  }
  const cleaned = operative || stripEnvironmentPrefix(segments.at(-1) ?? launched) || launched;
  return compactCommandPaths(unwrapShellLauncher(cleaned).replace(/\s+/g, " "));
}

export function middleTruncatePath(path: string, max = 58): string {
  if (path.length <= max) return path;
  const normalized = path.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(Boolean);
  const tail = parts.at(-1) ?? normalized;
  if (tail.length >= max - 4) return `…/${tail.slice(-(max - 2))}`;
  const prefix = parts.slice(0, Math.min(normalized.startsWith("/") ? 4 : 3, Math.max(1, parts.length - 1)));
  const leadingSlash = normalized.startsWith("/") ? "/" : "";
  while (prefix.length > 1) {
    const candidate = `${leadingSlash}${prefix.join("/")}/…/${tail}`;
    if (candidate.length <= max) return candidate;
    prefix.pop();
  }
  const head = `${leadingSlash}${prefix[0] ?? ""}`;
  const candidate = `${head}/…/${tail}`;
  if (candidate.length <= max) return candidate;
  const tailRoom = Math.max(4, max - head.length - 3);
  return `${head}/…/${tail.slice(-tailRoom)}`;
}

/** Filename-first mobile projection. The full path remains available to the
 * disclosure while the collapsed row drops a known project-root prefix. */
export function executionPathParts(path: string, projectRoot?: string | null): ExecutionPathParts {
  const normalized = path.replaceAll("\\", "/").replace(/\/{2,}/g, "/");
  const root = projectRoot?.replaceAll("\\", "/").replace(/\/+$/, "");
  const relativePath = root && (normalized === root || normalized.startsWith(`${root}/`))
    ? normalized.slice(root.length).replace(/^\/+/, "")
    : normalized.replace(/^\.\//, "");
  const parts = relativePath.split("/").filter(Boolean);
  const filename = parts.at(-1) ?? relativePath;
  return {
    filename,
    directory: parts.slice(0, -1).join("/"),
    relativePath,
  };
}

/** The folder a session's files live in: its own worktree (an isolated chat
 *  works in a copy outside the project folder), else the project. A row shows
 *  paths relative to it, so "apps/web/src" is not buried under the copy's
 *  absolute path. */
export function sessionFilesRoot(
  state: {
    sessions: readonly { id: string; projectId: string; worktreePath?: string; isolation?: { worktreePath: string } }[];
    projectRegistry: { projects: readonly { id: string; path: string }[] };
  },
  sessionId: string | null | undefined,
): string | null {
  const session = sessionId ? state.sessions.find((candidate) => candidate.id === sessionId) : undefined;
  if (!session) return null;
  return session.worktreePath
    ?? session.isolation?.worktreePath
    ?? state.projectRegistry.projects.find((project) => project.id === session.projectId)?.path
    ?? null;
}

export function compactUrl(raw: string, max = 62): string {
  try {
    const url = new URL(raw);
    const value = `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
    if (value.length <= max) return value;
    const parts = url.pathname.split("/").filter(Boolean);
    const tail = parts.slice(-2).join("/");
    const room = Math.max(8, max - url.host.length - tail.length - 2);
    return `${url.host}/${parts.slice(0, 1).join("").slice(0, room)}…/${tail}`;
  } catch {
    return raw.length <= max ? raw : `${raw.slice(0, max - 1)}…`;
  }
}

/** Antigravity wraps an applied edit's unified hunks in diff_block markers
 *  inside the native result text. Extract just the hunks so the rendered diff
 *  is not mixed with the prose status line. */
function diffBlockBody(output: string): string {
  const start = output.indexOf("[diff_block_start]");
  const end = output.indexOf("[diff_block_end]");
  return start >= 0 && end > start
    ? output.slice(start + "[diff_block_start]".length, end).trim()
    : output;
}

function fileChangesFor(kind: ExecutionKind, input: JsonObject, output: string | undefined, path?: string): FileDiff[] {
  if (kind !== "edit" && kind !== "write" && kind !== "create" && kind !== "delete") return [];
  const fromInput = fileDiffsFromInput(input, path ?? "file");
  if (fromInput.length > 0) return fromInput;
  const candidate = output ? diffBlockBody(output) : "";
  if (candidate && looksLikeDiff(candidate)) return splitFileDiffs(candidate, path ?? "file");
  return [];
}

function totalStats(files: readonly FileDiff[]): { add: number; del: number } | undefined {
  if (files.length === 0) return undefined;
  return files.reduce(
    (acc, file) => ({ add: acc.add + file.stats.add, del: acc.del + file.stats.del }),
    { add: 0, del: 0 },
  );
}

/** An MCP-looking tool no harness wrapped (`github.fetch_file`, `linear_x`):
 *  its first segment names the integration. */
function looseMcpCall(tool: string, input: JsonObject): McpCall {
  const name = tool.replace(/^mcp(?:__|[_:/-])*/i, "");
  const [server, ...rest] = name.split(/__|[.:/]/);
  return rest.length && server ? { server, tool: rest.join("."), args: input } : { server: name || "mcp", tool: name, args: input };
}

/** OpenCode's Code Mode runs one JavaScript script (`execute {code}`) that
 *  calls tools as `tools.<namespace>["tool-name"](input)`. ACP's `execute`
 *  kind is a shell command instead and carries `command`. */
function codeModeScript(tool: string, input: JsonObject): string | undefined {
  if (tool.toLowerCase() !== "execute" || firstString(input, ["command", "cmd"])) return undefined;
  return typeof input.code === "string" && input.code.trim() ? input.code : undefined;
}

/** The tools a Code Mode script calls, in first-call order. */
export function codeModeToolCalls(code: string): string[] {
  const names: string[] = [];
  const call = /\btools((?:\s*\??\.\s*[A-Za-z_$][\w$]*|\s*(?:\?\.\s*)?\[\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`)\s*\])+)\s*(?:\?\.\s*)?\(/g;
  for (const match of code.matchAll(call)) {
    const last = /(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*["'`]([^"'`\n]*)["'`]\s*\])\s*$/.exec(match[1] ?? "");
    const name = last?.[1] ?? last?.[2];
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function classifyMcpCall(call: McpCall): ExecutionKind {
  const tool = call.tool.toLowerCase();
  if (isPolythMcpCall(call)) {
    if ((tool === "polyth" || tool === "polyth_control" || tool === "control") && call.args.action === "agent.spawn") return "subagent";
    if (/^polyth_browser/.test(tool)) return "browser";
  }
  if (call.server?.toLowerCase() === "browser") return "browser";
  return "mcp";
}

export function classifyTool(rawTool: string, rawInput: JsonObject): ExecutionKind {
  // Every harness's MCP naming (wrappers included) is classified by the call it
  // carries; native argument shapes (Antigravity's `run_command`) by their meaning.
  const effective = effectiveToolCall(rawTool, rawInput);
  if (effective.mcp) return classifyMcpCall(effective.mcp);
  const { tool, input } = effective;
  // OpenCode prefixes project-provisioned package tools with the MCP server
  // name. "polyth-agent-tools" describes the bridge, not a delegated agent;
  // classify the contributed tool itself so ordinary package actions do not
  // render as Subagent cards.
  const value = tool.toLowerCase().replace(
    /^(?:mcp[_:/-]*)?polyth-agent-tools[_:/-]+/, "",
  );
  const action = firstString(input, ["action"]);
  if (value === "polyth" && action === "agent.spawn") return "subagent";
  // Harness bookkeeping (TaskCreate, AskUserQuestion, Skill, …) is named by
  // what it is; "TaskCreate" must not read as a file creation.
  if (Object.hasOwn(NATIVE_TOOLS, value)) return "tool";
  // A Code Mode script calls tools; it is not a shell command.
  if (codeModeScript(value, input)) return "tool";
  // `execute` is ACP's standard kind for a shell call (Copilot, DeepSeek, …).
  const shell = /^(bash|shell|shell_command|run_shell|exec|execute|terminal)$/.test(value);
  const command = firstString(input, ["command", "cmd"]);
  // Some native runtimes expose repository work through one command transport.
  // Keep that transport in history, but present the operation's semantic intent.
  if (shell && command) {
    if (browserCommandPreview(command)) return "browser";
    const operation = cleanShellCommand(command);
    const executable = operation.match(/^\s*(?:command\s+)?([^\s]+)/)?.[1]
      ?.replace(/^["']|["']$/g, "")
      .split(/[\\/]/).at(-1)?.toLowerCase();
    if (executable && /^(rg|ripgrep|grep|egrep|fgrep|fd)$/.test(executable)) return "search";
    if (executable === "find"
      && !/(?:^|\s)-(?:delete|exec(?:dir)?|ok(?:dir)?|fprint(?:0)?|fls|fprintf)(?:\s|$)/.test(operation)) return "search";
    if (executable === "sed" && /(?:^|\s)-(?:[A-Za-z]*n[A-Za-z]*)(?:\s|$)/.test(operation)
      && !/(?:^|\s)(?:-[A-Za-z]*i[A-Za-z]*|--in-place)(?:[=\s]|$)/.test(operation)) return "read";
    if (executable && /^(cat|head|tail|less|more|bat|nl)$/.test(executable)) return "read";
    if (/^(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|check|lint|build)\b/.test(operation)
      || /^node(?:\s+--[\w-]+(?:=\S+)?)*\s+--test(?:\s|$)/.test(operation)) return "test";
    if (/^git\s+(?:diff|status|log|show|blame)\b/.test(operation)) return "git";
  }
  if (shell) return "shell";
  // A full-list todo tool (TodoWrite, todo_write, update_plan, …) updates the
  // agent's plan; its name must not read as a file write.
  if (isNativeTodoTool(value)) return "tool";
  if (/(^|[_:/-])(subagent|agent|task)([_:/-]|$)/.test(value) || value === "task") return "subagent";
  if (/polyth_browser|^(?:mcp__)?browser(?:[_.:/-]|$)/.test(value)) return "browser";
  if (/mcp|github|linear|slack|notion|figma/.test(value)) return "mcp";
  if (/web|fetch|url|http/.test(value)) return "web";
  if (/grep|glob|search|ripgrep|find/.test(value)) return "search";
  if (/delete|remove|unlink/.test(value)) return "delete";
  if (/move|rename/.test(value)) return "move";
  if (/create|mkdir|touch/.test(value)) return "create";
  if (/apply_patch|patch|edit|replace|sed[._-]?file/.test(value)) return "edit";
  if (/write|save/.test(value)) return "write";
  if (/read|view|file/.test(value)) return "read";
  if (/test|check|lint|build/.test(value)) return "test";
  if (/^git(?:[_:/-]|$)/.test(value)) return "git";
  if (command && (/^(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|check|lint|build)\b/.test(cleanShellCommand(command))
    || /^node(?:\s+--[\w-]+(?:=\S+)?)*\s+--test(?:\s|$)/.test(cleanShellCommand(command)))) return "test";
  return "tool";
}

const KIND_GLYPHS: Readonly<Record<ExecutionKind, ActionGlyph>> = {
  shell: "shell",
  read: "read",
  edit: "edit",
  write: "edit",
  create: "create",
  delete: "delete",
  move: "move",
  search: "search",
  web: "web",
  browser: "browser",
  mcp: "mcp",
  subagent: "subagent",
  test: "test",
  git: "git",
  tool: "tool",
};

const KIND_WORDS: Readonly<Record<Exclude<ExecutionKind, "tool" | "mcp">, ActionKey>> = {
  shell: "execution.action.ran",
  read: "execution.action.read",
  edit: "execution.action.edited",
  write: "execution.action.wrote",
  create: "execution.action.created",
  delete: "execution.action.deleted",
  move: "execution.action.moved",
  search: "execution.action.searched",
  web: "execution.action.usedWeb",
  browser: "execution.action.usedBrowser",
  subagent: "execution.action.delegated",
  test: "execution.action.ranChecks",
  git: "execution.action.ranGit",
};

/** The words a step of this kind is named by, before anything more specific. */
function kindWords(kind: ExecutionKind, tool: string): ActionWords {
  if (kind !== "tool" && kind !== "mcp") return actionWords(KIND_WORDS[kind]);
  // ACP's catch-all kind `other` names no tool.
  const name = /^(?:other|tool)$/i.test(tool) ? "" : humanizeName(tool.replace(/^mcp__[^_]+(?:_[^_]+)*?__/, ""));
  return name ? actionWords("execution.action.usedTool", { tool: name }) : actionWords("execution.action.usedATool");
}

const textOf = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

/** The first question an ask-the-person tool carried. */
function firstQuestion(input: JsonObject): string | undefined {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  const first = questions[0];
  const fromList = first && typeof first === "object" && !Array.isArray(first)
    ? textOf((first as JsonObject).question) ?? textOf((first as JsonObject).header)
    : textOf(first);
  return fromList ?? textOf(input.question) ?? textOf(input.prompt);
}

const TASK_STATUS: Readonly<Record<string, TranslationKey>> = {
  completed: "toolcall.todoDone",
  done: "toolcall.todoDone",
  in_progress: "toolcall.todoStarted",
  deleted: "toolcall.todoCancelled",
  cancelled: "toolcall.todoCancelled",
  pending: "toolcall.todoAdded",
};

type NativeTool = (input: JsonObject) => { words: ActionWords; preview: string; plan?: boolean; glyph: ActionGlyph };

/** Harness tools that keep the agent's own books rather than touch the
 *  project, by lower-case name. Each says what happened in plain words. */
const NATIVE_TOOLS: Readonly<Record<string, NativeTool>> = {
  taskcreate: (input) => ({ words: actionWords("execution.action.addedTask"), preview: textOf(input.subject) ?? textOf(input.description) ?? "", glyph: "plan" }),
  taskupdate: (input) => {
    const status = textOf(input.status);
    const verb = status && TASK_STATUS[status] ? tr(TASK_STATUS[status]) : undefined;
    const id = textOf(input.taskId) ?? (typeof input.taskId === "number" ? String(input.taskId) : undefined);
    return {
      words: actionWords("execution.action.updatedTask"),
      preview: textOf(input.subject) ?? [verb, id && `#${id}`].filter(Boolean).join(" · "),
      glyph: "plan",
    };
  },
  tasklist: () => ({ words: actionWords("execution.action.checkedTasks"), preview: "", glyph: "plan" }),
  taskget: (input) => ({ words: actionWords("execution.action.checkedTask"), preview: textOf(input.taskId) ? `#${textOf(input.taskId)}` : "", glyph: "plan" }),
  taskstop: () => ({ words: actionWords("execution.action.stoppedBackgroundTask"), preview: "", glyph: "stopTask" }),
  killshell: () => ({ words: actionWords("execution.action.stoppedBackgroundTask"), preview: "", glyph: "stopTask" }),
  killtask: () => ({ words: actionWords("execution.action.stoppedBackgroundTask"), preview: "", glyph: "stopTask" }),
  monitor: (input) => ({ words: actionWords("execution.action.watchedBackground"), preview: textOf(input.description) ?? "", glyph: "watch" }),
  taskoutput: () => ({ words: actionWords("execution.action.readBackgroundOutput"), preview: "", glyph: "output" }),
  bashoutput: () => ({ words: actionWords("execution.action.readBackgroundOutput"), preview: "", glyph: "output" }),
  manage_task: () => ({ words: actionWords("execution.action.checkedBackgroundTask"), preview: "", glyph: "watch" }),
  askuserquestion: (input) => ({ words: actionWords("execution.action.askedQuestion"), preview: firstQuestion(input) ?? "", glyph: "ask" }),
  question: (input) => ({ words: actionWords("execution.action.askedQuestion"), preview: firstQuestion(input) ?? "", glyph: "ask" }),
  ask_user: (input) => ({ words: actionWords("execution.action.askedQuestion"), preview: firstQuestion(input) ?? "", glyph: "ask" }),
  ask_followup_question: (input) => ({ words: actionWords("execution.action.askedQuestion"), preview: firstQuestion(input) ?? "", glyph: "ask" }),
  toolsearch: (input) => ({ words: actionWords("execution.action.loadedTools"), preview: (textOf(input.query) ?? "").replace(/^select:/, "").replace(/mcp__[^_]+(?:_[^_]+)*?__/g, "").replace(/,/g, ", "), glyph: "loadTools" }),
  search_tool_functions: () => ({ words: actionWords("execution.action.loadedTools"), preview: "", glyph: "loadTools" }),
  skill: (input) => {
    const raw = textOf(input.skill) ?? textOf(input.id) ?? textOf(input.name) ?? "";
    const name = raw.replace(/^[^:]*:/, "").replace(/-[0-9a-f]{8,}$/i, "");
    return { words: actionWords("execution.action.usedSkill"), preview: name ? humanizeName(name) : "", glyph: "skill" };
  },
  think: (input) => ({ words: actionWords("execution.action.thought"), preview: textOf(input.thought) ?? "", glyph: "think" }),
  enterplanmode: () => ({ words: actionWords("execution.action.startedPlanning"), preview: "", glyph: "planMode" }),
  exitplanmode: () => ({ words: actionWords("execution.action.proposedPlan"), preview: "", glyph: "planMode" }),
  update_steps: (input) => {
    const steps = Array.isArray(input.steps) ? input.steps.filter((step): step is JsonObject => !!step && typeof step === "object" && !Array.isArray(step)) : [];
    const done = steps.filter((step) => /^(?:done|completed)$/i.test(String(step.status ?? ""))).length;
    const current = steps.find((step) => /^in_progress$/i.test(String(step.status ?? "")));
    const progress = steps.length ? tr("toolcall.todoProgress", { done, total: steps.length }) : "";
    return { words: actionWords("toolcall.planUpdated"), preview: [progress, textOf(current?.title)].filter(Boolean).join(" · "), plan: true, glyph: "plan" };
  },
  "vibe.todo": () => ({ words: actionWords("toolcall.planUpdated"), preview: "", plan: true, glyph: "plan" }),
  schedule: (input) => ({ words: actionWords("execution.action.scheduledWakeUp"), preview: textOf(input.Prompt) ?? textOf(input.prompt) ?? "", glyph: "wakeUp" }),
};

function resultCount(output: string | undefined): number | undefined {
  if (!output?.trim()) return undefined;
  const jsonMatch = output.match(/^\s*\{[\s\S]*?"(?:total|count|matches|results)"\s*:\s*(\d+)/i);
  if (jsonMatch) return Number(jsonMatch[1]);
  return output.split(/\r?\n/).filter((line) => line.trim()).length;
}

function shellWords(command: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote = "";
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      word += char;
      escaped = false;
    } else if (char === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (/\s/.test(char)) {
      if (word) words.push(word);
      word = "";
    } else {
      word += char;
    }
  }
  if (escaped) word += "\\";
  if (word) words.push(word);
  return words;
}

const commandBasename = (value: string): string => value.replaceAll("\\", "/").split("/").at(-1) ?? value;

interface CommandWords {
  words?: ActionWords;
  preview: string;
}

function testCommandPreview(command: string): CommandWords {
  const words = shellWords(command);
  const executable = commandBasename(words[0] ?? "").toLowerCase();
  const npmAction = command.match(/^(?:npm|pnpm|yarn)\s+(?:run\s+)?(build(?::[^\s]+)?|test|check|lint)\b/i)?.[1];
  if (npmAction) {
    const [action, target] = npmAction.split(":", 2);
    const key: ActionKey = action === "build" ? "execution.action.built" : action === "lint" ? "execution.action.linted"
      : action === "check" ? "execution.action.ranChecks" : "execution.action.ranTests";
    return { words: actionWords(key), preview: target ?? "" };
  }
  if (executable === "node" && words.includes("--test")) {
    const pattern = words.find((word) => word.startsWith("--test-name-pattern="))?.slice("--test-name-pattern=".length);
    const testIndex = words.indexOf("--test");
    const path = words.slice(testIndex + 1).find((word) => !word.startsWith("-") && /(?:^|[\\/])[^\\/]+(?:\.test)?\.[cm]?[jt]sx?$/.test(word));
    const subject = path ? middleTruncatePath(path, 58) : "";
    return { words: actionWords("execution.action.ranTests"), preview: pattern ? [subject, `“${endTruncate(pattern, 42)}”`].filter(Boolean).join(" · ") : subject };
  }
  return { words: actionWords("execution.action.ranChecks"), preview: "" };
}

/** The first command of a chain, as typed. */
function firstCommandSegment(command: string): string {
  const segment = shellSegments(command).find((part) => !/^(?:cd|pushd|popd)\s/.test(part.trim())) ?? command;
  return stripEnvironmentPrefix(segment.trim()).replace(/\s+/g, " ");
}

/** The program a command runs ("npm", "curl"). A collapsed row never shows
 *  the arguments: they can carry tokens, and the row is copied into the status
 *  line and notifications. The full command stays in the expanded section. */
function commandProgram(command: string): string {
  const words = shellWords(firstCommandSegment(command));
  // Wrappers name how a command runs, not what: `timeout 60 node …` ran node.
  let index = 0;
  while (index < words.length - 1 && /^(?:timeout|sudo|nice|nohup|env|time|exec|xargs|stdbuf)$/.test(commandBasename(words[index]!))) {
    index++;
    while (index < words.length - 1) {
      const word = words[index]!;
      // An option that takes a value (`-u deploy`, `-s KILL`, `-I {}`) skips
      // both; a bare option, a duration or `NAME=value` skips one.
      if (/^-[A-Za-z]$/.test(word) && /^-(?:u|g|s|k|n|I|L|P|C|D|h|p|r|i|o|e)$/.test(word)) index += 2;
      else if (word.startsWith("-") || /^\d+(?:\.\d+)?[smhd]?$/.test(word) || /^\w+=/.test(word)) index++;
      else break;
    }
  }
  // A program name looks like one: not a placeholder, value or quoted script.
  const program = commandBasename(words[index] ?? "");
  return /^[\w.+-]+$/.test(program) ? program : "";
}

function readCommandPreview(command: string): string {
  const words = shellWords(command);
  const executable = commandBasename(words[0] ?? "").toLowerCase();
  if (executable === "sed") {
    const scriptIndex = words.findIndex((word) => /^(\d+)(?:,(\d+))?p$/.test(word));
    const script = scriptIndex >= 0 ? words[scriptIndex]! : "";
    const range = script.match(/^(\d+)(?:,(\d+))?p$/);
    const path = words.slice(scriptIndex + 1).find((word) => word !== "|" && !word.startsWith("-"));
    if (path) {
      const line = range ? ` · L${range[1]}${range[2] ? `–${range[2]}` : ""}` : "";
      return `${middleTruncatePath(path, 62)}${line}`;
    }
  }
  const path = [...words].reverse().find((word) => word !== "-" && !word.startsWith("-") && !/[|;&<>]/.test(word)
    && !/^\d+(?:,\d+)?p$/.test(word) && !/^(?:sed|cat|head|tail|less|more|bat|nl)$/.test(commandBasename(word)));
  return path ? middleTruncatePath(path, 72) : "";
}

const RG_OPTIONS_WITH_VALUE = new Set([
  "-A", "-B", "-C", "-e", "-f", "-g", "-j", "-M", "-m", "-r", "-t", "-T",
  "--after-context", "--before-context", "--context", "--encoding", "--engine", "--file", "--glob",
  "--iglob", "--max-columns", "--max-count", "--max-depth", "--path-separator", "--regexp", "--replace", "--type", "--type-not",
]);

function searchCommandPreview(command: string): string {
  const words = shellWords(command);
  const executable = commandBasename(words[0] ?? "").toLowerCase();
  if (executable === "find") {
    const root = words.slice(1).find((word) => !word.startsWith("-") && !word.startsWith("!"));
    return root && root !== "." ? middleTruncatePath(root, 48) : tr("execution.preview.workspaceFiles");
  }
  if (executable === "fd") {
    const query = words.slice(1).find((word) => !word.startsWith("-"));
    return query ? `“${endTruncate(query, 54)}”` : tr("execution.preview.workspaceFiles");
  }
  if (/^(?:rg|ripgrep|grep|egrep|fgrep)$/.test(executable)) {
    if (words.includes("--files")) return tr("execution.preview.workspaceFiles");
    const positionals: string[] = [];
    for (let index = 1; index < words.length; index++) {
      const word = words[index]!;
      if (RG_OPTIONS_WITH_VALUE.has(word)) {
        index++;
        continue;
      }
      if (word.startsWith("-")) continue;
      if (/^[|;&]/.test(word)) break;
      if (/^\d*[<>]/.test(word)) continue;
      positionals.push(word);
    }
    const query = positionals[0];
    const scopes = positionals.slice(1, 4);
    if (query) return `“${endTruncate(query, 48)}”${scopes.length ? ` · ${scopes.map((scope) => middleTruncatePath(scope, 24)).join(", ")}` : ""}`;
  }
  return "";
}

function gitCommandPreview(command: string): CommandWords {
  const key: ActionKey = /^git\s+diff\s+--check\b/.test(command) ? "execution.action.checkedWhitespace"
    : /^git\s+diff\b/.test(command) ? "execution.action.reviewedChanges"
      : /^git\s+status\b/.test(command) ? "execution.action.checkedWorkingTree"
        : /^git\s+log\b/.test(command) ? "execution.action.reviewedHistory"
          : /^git\s+(?:show|blame)\b/.test(command) ? "execution.action.inspectedHistory"
            : "execution.action.ranGit";
  // The paths and ranges after `git <verb>` are the useful detail; options,
  // pipes and redirects are not.
  const detail = shellWords(firstCommandSegment(command)).slice(2)
    .filter((word) => !/^(?:-|\||&|;|\d*[<>])/.test(word)).join(" ");
  const subcommand = shellWords(firstCommandSegment(command))[1] ?? "";
  return { words: actionWords(key), preview: endTruncate(key === "execution.action.ranGit" ? subcommand : detail, 72) };
}

/** Browser-transport previews: helper commands carrying
 *  `polyth-browser.mjs <verb>` read as browser actions, not "Run node". */
const BROWSER_VERBS: Readonly<Record<string, ActionKey>> = {
  capability: "execution.browser.checkedBrowser",
  projects: "execution.browser.listedProjects",
  sessions: "execution.browser.listedSessions",
  open: "execution.browser.opened",
  navigate: "execution.browser.wentTo",
  snapshot: "execution.browser.readPage",
  click: "execution.browser.clicked",
  type: "execution.browser.typed",
  scroll: "execution.browser.scrolled",
  action: "execution.action.usedBrowser",
  capture: "execution.browser.tookScreenshot",
  close: "execution.browser.closedPage",
};

const MORE_BROWSER_VERBS: Readonly<Record<string, ActionKey>> = {
  back: "execution.browser.wentBack",
  forward: "execution.browser.wentForward",
  inspect: "execution.browser.inspectedPage",
  resize: "execution.browser.resized",
  colorScheme: "execution.browser.changedAppearance",
};

function browserActionWords(action: string): ActionWords {
  const verb = action.replace(/^browser[._:/-]/, "");
  return actionWords((Object.hasOwn(BROWSER_VERBS, verb) ? BROWSER_VERBS[verb] : undefined)
    ?? (Object.hasOwn(MORE_BROWSER_VERBS, verb) ? MORE_BROWSER_VERBS[verb] : undefined)
    ?? "execution.action.usedBrowser");
}

/** The target of one browser action: the page, element or direction. */
function browserActionPreview(action: string, input: JsonObject): string {
  const verb = action.replace(/^browser[._:/-]/, "");
  const target = verb === "open" || verb === "navigate"
    ? firstString(input, ["url"])
    : verb === "click" ? firstString(input, ["text", "selector"])
    : verb === "type" || verb === "snapshot" ? firstString(input, ["selector"])
    : verb === "scroll" ? firstString(input, ["direction"])
    : verb === "resize" ? firstString(input, ["viewport"])
    : undefined;
  // Typed values and opaque session/project IDs are never summary text.
  return target ? endTruncate(verb === "open" || verb === "navigate" ? compactUrl(target) : target, 48) : "";
}

/** A `polyth-browser.mjs` helper chain: the first action names the row, the
 *  targets of every action follow. */
function browserCommandPreview(command: string): CommandWords | undefined {
  const previews: string[] = [];
  let first: string | undefined;
  for (const segment of shellSegments(unwrapShellLauncher(command.trim()))) {
    if (/^(?:cd|pushd|popd)\s/.test(segment)) continue;
    const words = shellWords(stripEnvironmentPrefix(segment));
    // Recognize a direct helper invocation, not its name inside echo, tests or JS.
    const scriptIndex = commandBasename(words[0] ?? "") === "node" ? 1 : 0;
    if (commandBasename(words[scriptIndex] ?? "") !== "polyth-browser.mjs") return undefined;
    const verb = words[scriptIndex + 1];
    if (!verb || !Object.hasOwn(BROWSER_VERBS, verb)) return undefined;
    const args = words.slice(scriptIndex + 2);
    if (args.some((arg) => /^(?:\|\|?|&|>|>>|<)$/.test(arg))) return undefined;
    const target = args[1]; // Every target follows an opaque project/session ID.
    first ??= verb;
    previews.push(browserActionPreview(verb, {
      ...(/^(?:open|navigate)$/.test(verb) && target ? { url: target } : {}),
      ...(/^(?:click|type|snapshot)$/.test(verb) && target ? { selector: target } : {}),
      ...(verb === "scroll" && target ? { direction: target } : {}),
    }));
  }
  return first ? { words: browserActionWords(first), preview: previews.filter(Boolean).join("; ") } : undefined;
}

/** Collapsed rows describe intent; the complete command remains available in
 * the expanded Command section for inspection and copying. */
function shellCommandPreview(kind: ExecutionKind, command: string, description?: string): CommandWords {
  const cleaned = cleanShellCommand(command);
  if (kind === "read") return { preview: readCommandPreview(cleaned) };
  if (kind === "search") return { preview: searchCommandPreview(cleaned) };
  if (kind === "test") return testCommandPreview(cleaned);
  if (kind === "git") return gitCommandPreview(cleaned);
  if (/^command\s+-v\b/.test(cleaned)) return { words: actionWords("execution.action.checkedCommand"), preview: shellWords(cleaned)[2] ?? "" };
  // The agent's own description of the command ("Find source of the label")
  // says why it ran; without one, the program it ran.
  return { preview: description ?? commandProgram(cleaned) };
}

/** The words a step is named by everywhere: the timeline row, the activity
 *  line and the agent's status line above the composer ("Ran tests · web").
 *  The title is the file name for a path step, else the action; the rest is
 *  the action and folder, or the preview. A running step names its action in
 *  progress ("Searching"), a settled one as done ("Searched"). One naming path
 *  for all of them. */
export function executionSummaryWords(
  presentation: ExecutionPresentation,
  projectRoot?: string | null,
  active = false,
  brief = false,
): { title: string; preview: string } {
  const label = brief && presentation.brief
    ? active ? presentation.brief.active : presentation.brief.done
    : active ? presentation.activeLabel : presentation.label;
  const pathParts = presentation.path ? executionPathParts(presentation.path, projectRoot) : undefined;
  return {
    title: pathParts?.filename ?? label,
    preview: pathParts ? [label, pathParts.directory].filter(Boolean).join(" · ") : presentation.preview,
  };
}

/** The same step on a line that draws its glyph: the timeline row and the
 *  activity block's live line. Where the glyph and the content already say
 *  what happened, the action word is left out and the content gets the line;
 *  `spoken` keeps the full words for the line's accessible name. */
export function executionLineWords(
  presentation: ExecutionPresentation,
  projectRoot?: string | null,
  active = false,
): { title: string; preview: string; spoken: { title: string; preview: string } } {
  const spoken = executionSummaryWords(presentation, projectRoot, active);
  if (!presentation.wordless) return { ...spoken, spoken };
  if (!presentation.path) return { title: "", preview: presentation.preview, spoken };
  return { title: spoken.title, preview: executionPathParts(presentation.path, projectRoot).directory, spoken };
}

const quote = (text: string, max: number): string => `“${endTruncate(text, max)}”`;

export function executionPresentation(
  message: Pick<ToolMsg, "tool" | "input" | "output" | "title">,
  context: McpDescribeContext = {},
): ExecutionPresentation {
  const { output, title } = message;
  const effective = effectiveToolCall(message.tool, message.input);
  const { tool, input } = effective;
  const kind = classifyTool(tool, input);
  const script = kind === "tool" ? codeModeScript(tool, input) : undefined;
  let words = script ? actionWords("execution.action.ranCode") : kindWords(kind, tool);
  let plan = false;
  let glyph: ActionGlyph = script ? "code" : KIND_GLYPHS[kind];
  let mcp: McpCallView | undefined;
  const path = firstString(input, [
    "filePath", "file_path", "path", "file", "target", "destination",
    "TargetFile", "AbsolutePath", "NotebookPath",
  ]);
  const command = firstString(input, ["command", "cmd"]);
  const query = firstString(input, ["pattern", "query", "search", "text"]);
  const url = firstString(input, ["url", "href"]);
  const description = firstString(input, ["description", "title", "operation", "action"]);
  const files = fileChangesFor(kind, input, output, path);
  const stats = totalStats(files);
  const diff = files.length === 0 ? undefined : files.map((file) => file.diff).join("\n");
  const displayPath = path ?? (files.length === 1 ? files[0]?.path : undefined);
  const compactPath = displayPath ? middleTruncatePath(displayPath) : undefined;
  const native = kind === "tool" && !script ? NATIVE_TOOLS[tool.toLowerCase()] : undefined;
  let preview = "";
  let wordless = false;
  let brief: ActionWords | undefined;

  if (command && (kind === "shell" || kind === "read" || kind === "search" || kind === "test" || kind === "git")) {
    const said = shellCommandPreview(kind, command, firstString(input, ["description"]));
    if (said.words) words = said.words;
    preview = endTruncate(said.preview);
    // "Ran tests", "Reviewed changes" say more than their glyph does.
    wordless = !said.words && kind !== "test" && kind !== "git";
    // A command is drawn by what it does (a folder for `ls`, the web for
    // `curl`); one that says nothing more keeps the terminal.
    if (kind === "shell") glyph = shellCommandGlyph(command) ?? glyph;
  } else if (kind === "read") {
    wordless = true;
    const offset = typeof input.offset === "number" ? input.offset : undefined;
    const limit = typeof input.limit === "number" ? input.limit : undefined;
    const range = offset !== undefined ? ` · L${offset}${limit ? `–${offset + limit - 1}` : ""}` : "";
    preview = `${compactPath ?? title ?? tr("execution.preview.aFile")}${range}`;
  } else if (kind === "edit" || kind === "write" || kind === "create") {
    wordless = true;
    preview = files.length > 1
      ? tr("execution.preview.files", { count: files.length })
      : (compactPath ?? title ?? tr("execution.preview.aFile"));
  } else if (kind === "delete") {
    preview = compactPath ?? description ?? title ?? "";
    wordless = true;
  } else if (kind === "move") {
    wordless = true;
    const from = firstString(input, ["from", "source", "oldPath", "old_path"]);
    const to = firstString(input, ["to", "destination", "newPath", "new_path", "path"]);
    preview = from && to ? `${middleTruncatePath(from, 28)} → ${middleTruncatePath(to, 28)}` : compactPath ?? description ?? "";
  } else if (kind === "search") {
    const count = resultCount(output);
    preview = [
      query ? quote(query, 46) : description ?? title,
      count === undefined ? undefined : tr(count === 1 ? "execution.preview.matchOne" : "execution.preview.matchOther", { count }),
    ].filter(Boolean).join(" · ");
    // A search scoped to a folder is named by that folder; it keeps its word.
    wordless = Boolean(query) && !displayPath;
  } else if (kind === "web") {
    wordless = Boolean(query || url);
    if (wordless) brief = actionWords(query && !url ? "execution.action.searched" : "execution.action.read");
    words = actionWords(query && !url ? "toolcall.webSearch" : url ? "toolcall.readWebPage" : "execution.action.usedWeb");
    if (query && !url) glyph = "webSearch";
    preview = [query && !url ? quote(query, 56) : description, url ? compactUrl(url, 56) : undefined].filter(Boolean).join(" · ");
  } else if (kind === "browser") {
    const parameters = input.parameters;
    const browserInput = parameters && typeof parameters === "object" && !Array.isArray(parameters) ? parameters : input;
    const action = firstString(input, ["action", "kind", "operation"]) ?? tool.split(/[._:/-]/).at(-1) ?? "browse";
    const chain = command ? browserCommandPreview(command) : undefined;
    words = chain?.words ?? browserActionWords(action);
    preview = endTruncate(chain?.preview ?? browserActionPreview(action, browserInput));
  } else if (kind === "mcp") {
    mcp = describeMcpCall(effective.mcp ?? looseMcpCall(tool, input), output, context);
    words = { done: mcp.title, active: mcp.activeTitle };
    plan = mcp.icon === "plan";
    glyph = mcp.icon;
    preview = endTruncate(mcp.preview, 96);
    brief = mcp.brief;
    wordless = brief !== undefined;
  } else if (kind === "subagent") {
    const parameters = input.parameters && typeof input.parameters === "object" && !Array.isArray(input.parameters)
      ? input.parameters as JsonObject
      : {};
    preview = endTruncate(
      firstString(parameters, ["title", "description"])
        ?? description
        ?? firstString(parameters, ["prompt"])
        ?? firstString(input, ["prompt"])
        ?? "",
      86,
    );
  } else if (script) {
    // The calls say what the script did; a script without one shows its
    // first line.
    const calls = codeModeToolCalls(script);
    preview = endTruncate(calls.length ? calls.map((call) => humanizeName(call)).join(" · ") : script.trim().split(/\r?\n/)[0] ?? "", 86);
  } else if (isNativeTodoTool(tool)) {
    words = actionWords("toolcall.planUpdated");
    plan = true;
    glyph = "plan";
    const items = nativeTodoItems(tool, input);
    const done = items?.filter((item) => item.status === "done").length ?? 0;
    const current = items?.find((item) => item.status === "active") ?? items?.find((item) => item.status === "pending");
    preview = items
      ? endTruncate([tr("toolcall.todoProgress", { done, total: items.length }), current?.text].filter(Boolean).join(" · "), 86)
      : endTruncate(description ?? title ?? "", 86);
  } else if (native) {
    const said = native(input);
    words = said.words;
    plan = said.plan === true;
    glyph = said.glyph;
    preview = endTruncate(said.preview.replace(/\s+/g, " "), 86);
  } else if (description && /^MCP: tool$/i.test(description)) {
    // Cursor names a call it hides only as "MCP: tool".
    words = actionWords("toolcall.usedMcpTool");
  } else {
    preview = endTruncate(description ?? compactPath ?? query ?? url ?? title ?? "", 86);
  }

  return {
    kind,
    label: words.done,
    activeLabel: words.active,
    ...(plan ? { plan } : {}),
    glyph,
    preview,
    // A line with no content has nothing but the word to show.
    ...(wordless && (preview !== "" || displayPath) ? { wordless } : {}),
    ...(brief ? { brief } : {}),
    ...(displayPath ? { path: displayPath } : {}),
    ...(command ? { command } : {}),
    ...(query ? { query } : {}),
    ...(diff ? { diff } : {}),
    ...(stats ? { stats } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(mcp ? { mcp } : {}),
    ...(script ? { code: script } : {}),
  };
}

function compactValue(value: JsonValue): string {
  if (typeof value === "string") return endTruncate(value.replace(/\s+/g, " "), 180);
  if (value === null || typeof value !== "object") return String(value);
  return endTruncate(JSON.stringify(value), 180);
}

const LARGE_INPUT_KEYS = new Set([
  "command", "cmd", "content", "oldString", "old_string", "newString", "new_string",
  "patch", "patchText", "patch_text", "diff", "prompt", "edits", "replacements",
]);

export function normalizedInputEntries(input: JsonObject): Array<{ key: string; value: string }> {
  return Object.entries(input)
    .filter(([key, value]) => !LARGE_INPUT_KEYS.has(key) && value !== undefined)
    .slice(0, 8)
    .map(([key, value]) => ({ key: key.replace(/_/g, " "), value: compactValue(value) }));
}

/** Extensions the files raw endpoint actually serves as an image. `.svg` is
 *  deliberately out: the server hands it back as a download, and reading one
 *  means reading its markup. */
const IMAGE_PATH = /\.(?:avif|bmp|gif|ico|jpe?g|png|webp)$/i;

export function isImagePath(path: string | undefined): boolean {
  return path !== undefined && IMAGE_PATH.test(path);
}

// "00012| text" pads the separator with one space; "  12→text" does not.
const NUMBERED_LINE = /^\s*(\d+)(?:\| ?|→)(.*)$/;

/** Read tools ship a transport, not a document: the body is wrapped in
 *  `<file>` tags and every line carries its own number ("00012| x", "  12→x").
 *  Strip that back to real source plus the line the fragment starts at, so it
 *  can be rendered with a real gutter and syntax colour. */
export function readFragment(output: string): { code: string; startLine: number } {
  const body = output
    .replace(/^\s*<file>\r?\n?/, "")
    .replace(/\r?\n?<\/file>\s*$/, "")
    .replace(/\s+$/, "");
  const lines = body.split(/\r?\n/);
  const numbered = lines
    .map((line) => NUMBERED_LINE.exec(line))
    .filter((match): match is RegExpExecArray => match !== null);
  // Trailing notes ("(File has more lines…)") are normal; a body that is only
  // incidentally numeric is not a numbered read.
  if (numbered.length < Math.max(2, lines.length - 2)) return { code: body, startLine: 1 };
  return { code: numbered.map((match) => match[2]).join("\n"), startLine: Number(numbered[0]![1]) };
}

/** Whether a failed call was cut short rather than failing by itself. Only the
 *  first line says so: the rest may be a command's output, where the same words
 *  mean nothing about the call. */
export function toolErrorIsCancellation(error: string | undefined): boolean {
  const first = (error ?? "").split("\n", 1)[0]!;
  return /cancel(?:led|ed)|aborted|stopped|interrupted/i.test(first);
}

export function outputLineCount(output: string): number {
  return lineCount(output);
}

export function executionGroupLabel(tools: readonly ToolMsg[]): string {
  const counts = new Map<ExecutionKind, number>();
  for (const tool of tools) {
    const mcpCall = effectiveToolCall(tool.tool, tool.input).mcp;
    // Polyth's own tools are agent bookkeeping, not external research; a plan
    // update says nothing about what the work was.
    if (mcpCall && isPolythMcpCall(mcpCall) && mcpCall.tool === "polyth_todo") continue;
    const kind = classifyTool(tool.tool, tool.input);
    const counted = kind === "mcp" && mcpCall && isPolythMcpCall(mcpCall) ? "tool" : kind;
    counts.set(counted, (counts.get(counted) ?? 0) + 1);
  }
  const dominant = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (dominant === "read" || dominant === "search") return "Repository inspection";
  if (dominant === "edit" || dominant === "write" || dominant === "create") return "Implementation";
  if (dominant === "test") return "Verification";
  if (dominant === "web" || dominant === "mcp") return "External research";
  if (dominant === "subagent") return "Delegated work";
  return "Agent work";
}

function cleanReasoningLine(line: string): string {
  return line.replace(/^[\s#>*+-]+/, "").replace(/[*_`]+/g, "").trim();
}

/** Two-line reasoning preview: the beginning once settled, the live tail while
 * streaming. The CSS owns the final clamp; this only keeps the mounted text
 * bounded and free of markdown markers. A zero max length keeps short static
 * thoughts complete so they never gain an ellipsis. */
export function reasoningPreview(reasoning: string, preferTail = false, maxLineLength = 180): string {
  const lines = reasoning
    .split(/\r?\n/)
    .map(cleanReasoningLine)
    .filter((line) => line !== "");
  return (preferTail ? lines.slice(-2) : lines.slice(0, 2))
    .map((line) => maxLineLength > 0 ? endTruncate(line, maxLineLength) : line)
    .join("\n");
}

/** Raw reasoning after the two meaningful lines shown in the header. Keeping
 * the split here makes the expanded body continue the preview instead of
 * repeating it. */
export function reasoningContinuation(reasoning: string): string {
  const lines = reasoning.split(/\r?\n/);
  let meaningful = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || cleanReasoningLine(line) === "") continue;
    meaningful += 1;
    if (meaningful > 2) return lines.slice(index).join("\n").trim();
  }
  return "";
}

/** Newest meaningful reasoning line for the collapsed live preview: markdown
 * emphasis/heading/list markers are stripped so the tail reads as prose. */
export function reasoningTail(reasoning: string): string {
  const line = reasoning
    .split(/\r?\n/)
    .reverse()
    .map(cleanReasoningLine)
    .find((candidate) => candidate !== "");
  return line === undefined ? "" : endTruncate(line, 110);
}

/** First meaningful reasoning line for the collapsed preview once thinking
 * finished (same stripping as reasoningTail, opposite end). */
export function reasoningHead(reasoning: string): string {
  const line = reasoning
    .split(/\r?\n/)
    .map(cleanReasoningLine)
    .find((candidate) => candidate !== "");
  return line === undefined ? "" : endTruncate(line, 110);
}

/** A speakable subject is a few plain words; a regex or code fragment is not. */
const speakableTerm = (value: string | undefined, max = 40): string | undefined => {
  if (!value || /[\\^$|*+?()[\]{}<>=;]/.test(value)) return undefined;
  const words = value.replace(/[^\p{L}\p{N}\s._-]+/gu, " ").replace(/\s+/g, " ").trim();
  return words && words.length <= max && /\p{L}/u.test(words) ? words : undefined;
};

/** The package-facing reading of a tool call (`host.execution.describe`):
 *  the same classification as the timeline cards, reduced to a kind and a
 *  short subject that is safe to say aloud — a file name, never its path. */
export function describeToolActivity(tool: string, input: JsonObject): ToolActivityDescription {
  const presentation = executionPresentation({ tool, input, output: undefined, title: undefined });
  const { kind } = presentation;
  const fileName = presentation.path && !(presentation.files && presentation.files.length > 1)
    ? executionPathParts(presentation.path).filename || undefined
    : undefined;
  const withTarget = (target: string | undefined): ToolActivityDescription =>
    target ? { kind, target } : { kind };
  switch (kind) {
    case "read":
    case "edit":
    case "write":
    case "create":
    case "delete":
      return withTarget(fileName);
    case "search":
      return withTarget(speakableTerm(presentation.query));
    case "shell": {
      const executable = presentation.command
        ? commandBasename(shellWords(cleanShellCommand(presentation.command))[0] ?? "")
        : "";
      return withTarget(speakableTerm(executable, 24));
    }
    case "web": {
      const url = firstString(effectiveToolCall(tool, input).input, ["url", "href"]);
      try {
        return withTarget(url ? new URL(url).host.replace(/^www\./, "") : undefined);
      } catch {
        return { kind };
      }
    }
    case "mcp":
      return withTarget(presentation.mcp && !presentation.mcp.polyth ? speakableTerm(presentation.mcp.service, 30) : undefined);
    case "tool":
      if (presentation.plan) return { kind: "plan" };
      return withTarget(speakableTerm(presentation.label, 30));
    default:
      return { kind };
  }
}
