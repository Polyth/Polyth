import type {
  CapabilityProvisionStatus,
  HarnessCapabilityStatusDto,
  McpTransport,
} from "@polyth/contracts";
import type { McpFailureReason, McpInstallationDto, McpToolDto } from "@polyth/contracts/capability-installations";
import { formatDate, tr } from "../../../apps/web/src/i18n/index.ts";
import type { TranslationKey } from "../../../apps/web/src/i18n/index.ts";

/** Visible MCP copy lives in the harness-runtime catalog under `harnessruntime.mcp.*`. */
export const mcpText = (key: string, values?: Record<string, string | number>): string =>
  tr(`harnessruntime.mcp.${key}` as TranslationKey, values);

export const RESERVED_MCP_NAME = "polyth-agent-tools";
const MCP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export interface McpImportEntry {
  name: string;
  transport: McpTransport;
  secrets?: Record<string, string>;
  enabled: boolean;
}

export interface McpImportResult {
  entries: McpImportEntry[];
  errors: string[];
}

interface McpImportPreview {
  name: string;
  kind: "stdio" | "http";
  summary: string;
  secretKeys: string[];
  enabled: boolean;
  issue?: string;
}

interface McpImportServerBody {
  name: string;
  transport: McpTransport;
  enabled?: boolean;
  secrets?: Record<string, string>;
}

interface NativeMcpStatus {
  harnessId: string;
  count: number;
  status: CapabilityProvisionStatus;
  label: string;
  /** First sanitized provisioner reason for this status, when reported. */
  reason?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringMap = (value: unknown): Record<string, string> => {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") Object.defineProperty(out, key, { value: item, enumerable: true });
  }
  return out;
};

const isNonEmptyRecord = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).length > 0;

export function validateMcpName(value: string): string | undefined {
  const name = value.trim();
  if (!MCP_NAME_PATTERN.test(name)) {
    return mcpText("error.nameInvalid");
  }
  if (name === RESERVED_MCP_NAME) return mcpText("error.nameReserved");
  return undefined;
}

export function validateStdioCommand(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return mcpText("error.stdioNeedsCommand");
  if (/[;&|<>`$\0]/.test(trimmed)) return mcpText("error.commandNotBare");
  return undefined;
}

export function validateHttpUrl(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return mcpText("error.urlInvalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return mcpText("error.urlProtocol");
  if (parsed.username || parsed.password || parsed.hash) return mcpText("error.urlCredentials");
  return undefined;
}

/** Bounds of the argument list the server accepts. */
const argsInBounds = (args: readonly string[]): boolean =>
  args.length <= 256 && args.every((item) => !item.includes("\0") && item.length <= 16_384);

const SHELL_WORDS = new Set(["&&", "||", "|", ";", "&", ">", ">>", "<", "<<"]);

/** A typed command line as the words it stands for. Quotes and backslashes
 *  group words the way a shell would; nothing else is a shell here, so a pipe
 *  or a second command is an error instead of an argument. */
export function parseCommandLine(text: string): { words: string[]; error?: string } {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  let quoted = false;
  let operator = false;
  const end = (): void => {
    if (word !== undefined) {
      if (!quoted && SHELL_WORDS.has(word)) operator = true;
      words.push(word);
    }
    word = undefined;
    quoted = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    const next = text[i + 1];
    if (quote) {
      if (char === quote) quote = "";
      else if (quote === '"' && char === "\\" && (next === '"' || next === "\\")) { word += next; i += 1; }
      else word += char;
    } else if (char === '"' || char === "'") { quote = char; quoted = true; word ??= ""; }
    // A Windows path keeps its backslashes; a line that goes on loses its last one.
    else if (char === "\\" && next !== undefined && /[\s"'\\]/.test(next)) {
      i += 1;
      if (next === "\n" || next === "\r") end();
      else word = (word ?? "") + next;
    } else if (/\s/.test(char)) end();
    else word = (word ?? "") + char;
  }
  if (quote) return { words, error: mcpText("error.quoteOpen") };
  end();
  if (operator) return { words, error: mcpText("error.commandNotBare") };
  if (!argsInBounds(words)) return { words, error: mcpText("error.argsNotBounded") };
  return { words };
}

export const formatCommandLine = (words: readonly string[]): string =>
  words.map((word) => /^[^\s"'\\]+$/.test(word) && !SHELL_WORDS.has(word) ? word : `"${word.replace(/["\\]/g, "\\$&")}"`).join(" ");

/** What a pasted text is, whichever field it landed in. */
export function pastedKind(text: string): "http" | "stdio" | "import" | undefined {
  const value = text.trim();
  if (value.startsWith("{")) return "import";
  if (/^https?:\/\/\S+$/i.test(value)) return "http";
  return /^(npx|uvx|bunx|docker|podman|python3?|node|deno|uv|pnpm|bun)\s/.test(value) ? "stdio" : undefined;
}

const plainName = (value: string): string => value
  .replace(/^(mcp-server|server|mcp)[-_.]/i, "").replace(/[-_.](mcp-server|server|mcp)$/i, "")
  .replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[^A-Za-z0-9]+|[-_.]+$/g, "").slice(0, 40);
const GENERIC = /^(mcp|server|mcp-server|mcp_server|index|main|src|dist|build)$/i;

/** A short name for what was typed, so most people never think of one. */
export function suggestMcpName(typed: { url?: string; words?: readonly string[] }, taken: ReadonlySet<string> = new Set()): string {
  let name = "";
  if (typed.url !== undefined) {
    try {
      const host = new URL(typed.url.trim()).hostname;
      const labels = /^[\d.]+$|:|^localhost$/.test(host) ? ["local"] : host.split(".");
      const top = labels.length > 2 && /^(co|com|org|net|gov|ac)$/.test(labels.at(-2)!) ? 3 : 2;
      name = plainName(labels.at(-Math.min(top, labels.length)) ?? "");
    } catch { /* not an address yet */ }
  } else if (typed.words) {
    const words = typed.words.slice(1);
    const module = words.indexOf("-m");
    const main = module >= 0 ? words[module + 1]?.split(".")[0]
      : words.find((word) => !word.startsWith("-") && !/^(run|exec|dlx|x|tool|start)$/.test(word)) ?? typed.words[0];
    // The package or file, or what holds it when that says only "index" or "mcp".
    const parts = (main ?? "").split(/[/\\]/)
      .map((part) => part.replace(/(?!^)[@:].*$/, "").replace(/\.(?:[cm]?[jt]s|py|exe)$/i, "")).filter(Boolean);
    name = plainName(parts.findLast((part) => !GENERIC.test(part)) ?? parts.at(-1) ?? "");
  }
  if (!name || name === RESERVED_MCP_NAME) return "";
  for (let i = 1; ; i += 1) {
    const free = i === 1 ? name : `${name}-${i}`;
    if (!taken.has(free)) return free;
  }
}

export function secretKeys(transport: McpTransport): string[] {
  return transport.kind === "stdio" ? transport.envKeys : transport.headersSecretRefs;
}

export function describeTransport(transport: McpTransport): string {
  return transport.kind === "stdio" ? formatCommandLine([transport.command, ...transport.args]) : transport.url;
}

/** The same for a list line: a web address without its scheme. */
export const shortTransport = (transport: McpTransport): string =>
  describeTransport(transport).replace(/^https?:\/\//, "").replace(/\/$/, "");

const hostOf = (transport: McpTransport): string => {
  if (transport.kind !== "http") return "";
  try { return new URL(transport.url).host; } catch { return transport.url; }
};

function parseOne(name: string, raw: unknown): McpImportEntry | string {
  if (!isRecord(raw)) return mcpText("import.entryNotObject", { name });
  const nameError = validateMcpName(name);
  if (nameError) return mcpText("import.prefixed", { name: name || mcpText("import.unnamed"), message: nameError });
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") return mcpText("import.enabledNotBoolean", { name });
  for (const field of ["env", "environment", "headers", "http_headers"]) {
    const value = raw[field];
    if (value !== undefined && (!isRecord(value) || Object.values(value).some((item) => typeof item !== "string"))) {
      return mcpText("import.fieldNotStringMap", { name, field });
    }
  }
  if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((item) => typeof item !== "string"))) {
    return mcpText("import.argsNotArray", { name });
  }
  if (raw.disabled !== undefined && typeof raw.disabled !== "boolean") return mcpText("import.disabledNotBoolean", { name });
  const enabled = raw.enabled !== false && raw.disabled !== true;
  const url = typeof raw.url === "string" ? raw.url : undefined;
  if (url !== undefined || raw.type === "remote") {
    if (!url) return mcpText("import.remoteNeedsUrl", { name });
    const urlError = validateHttpUrl(url);
    if (urlError) return mcpText("import.prefixed", { name, message: urlError });
    const headers = { ...stringMap(raw.http_headers), ...stringMap(raw.headers) };
    const refs = Object.keys(headers);
    return {
      name: name.trim(),
      transport: { kind: "http", url: url.trim(), headersSecretRefs: refs },
      ...(refs.length ? { secrets: headers } : {}),
      enabled,
    };
  }
  let command = "";
  let args: string[] = [];
  if (typeof raw.command === "string") {
    command = raw.command;
    args = (raw.args as string[] | undefined) ?? [];
  } else if (Array.isArray(raw.command)) {
    if (raw.command.some((item) => typeof item !== "string")) return mcpText("import.commandNotStrings", { name });
    const parts = raw.command as string[];
    command = parts[0] ?? "";
    args = parts.slice(1);
  }
  const commandError = validateStdioCommand(command);
  if (commandError) return mcpText("import.prefixed", { name, message: commandError });
  if (!argsInBounds(args)) return mcpText("import.argsNotBounded", { name });
  const env = { ...stringMap(raw.env), ...stringMap(raw.environment) };
  const envKeys = Object.keys(env);
  return {
    name: name.trim(),
    transport: { kind: "stdio", command: command.trim(), args, envKeys },
    ...(envKeys.length ? { secrets: env } : {}),
    enabled,
  };
}

const importBlock = (parsed: Record<string, unknown>): Record<string, unknown> | undefined => {
  if (isRecord(parsed.mcp) && isRecord(parsed.mcp.servers)) return parsed.mcp.servers;
  const wrappers = [parsed.mcpServers, parsed.mcp_servers, parsed.mcp];
  const filled = wrappers.find(isNonEmptyRecord);
  if (filled) return filled;
  if (wrappers.some(isRecord)) return undefined;
  return parsed;
};

/** Parse pasted JSON. Never throws; malformed entries land in `errors`. Secret values stay off the preview path. */
export function parseMcpServersJson(text: string): McpImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { entries: [], errors: [mcpText("import.notJson")] };
  }
  if (!isRecord(parsed)) return { entries: [], errors: [mcpText("import.expectedObject")] };
  const block = importBlock(parsed);
  if (!block) return { entries: [], errors: [mcpText("import.noServers")] };
  const names = Object.keys(block);
  if (names.length > 64) return { entries: [], errors: [mcpText("import.tooMany")] };
  if (names.length === 0) return { entries: [], errors: [mcpText("import.noServers")] };
  const entries: McpImportEntry[] = [];
  const errors: string[] = [];
  for (const name of names) {
    const result = parseOne(name, block[name]);
    if (typeof result === "string") errors.push(result);
    else entries.push(result);
  }
  return { entries, errors };
}

export function validateImportBatch(entries: readonly McpImportEntry[], existingNames: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const nameError = validateMcpName(entry.name);
    if (nameError) errors.push(mcpText("import.prefixed", { name: entry.name, message: nameError }));
    if (seen.has(entry.name)) errors.push(mcpText("import.duplicate", { name: entry.name }));
    else if (existingNames.has(entry.name)) errors.push(mcpText("error.nameExists", { name: entry.name }));
    seen.add(entry.name);
  }
  return errors;
}

export function sanitizeImportPreview(
  entry: McpImportEntry,
  existingNames: ReadonlySet<string>,
): McpImportPreview {
  const nameError = validateMcpName(entry.name);
  const issue = nameError
    ?? (existingNames.has(entry.name) ? mcpText("import.issueNameExists") : undefined);
  return {
    name: entry.name,
    kind: entry.transport.kind,
    summary: describeTransport(entry.transport),
    secretKeys: secretKeys(entry.transport),
    enabled: entry.enabled,
    ...(issue ? { issue } : {}),
  };
}

export function toImportRequestBody(entries: readonly McpImportEntry[]): { servers: McpImportServerBody[] } {
  return {
    servers: entries.map((entry) => ({
      name: entry.name,
      transport: entry.transport,
      ...(entry.enabled === false ? { enabled: false } : {}),
      ...(entry.secrets && Object.keys(entry.secrets).length ? { secrets: entry.secrets } : {}),
    })),
  };
}

/** The one step that helps, when a person has to take it. */
type McpNeed = "sign-in" | "key" | "check";

export interface McpServerState {
  tone: "quiet" | "ok" | "ask" | "fault";
  /** One line for the list. */
  label: string;
  /** What it means and what helps, for the server's own page. */
  help?: string;
  need?: McpNeed;
}

const FAULTS: readonly McpFailureReason[] = ["timeout", "unreachable", "address", "command", "stopped", "remote", "server"];

/** How one server is doing. Never "connected" from a check that did not run. */
export function serverState(
  server: Pick<McpInstallationDto, "enabled" | "status" | "transport" | "inspection" | "signIn">,
  checking = false,
): McpServerState {
  const { transport, inspection, signIn } = server;
  const values = { host: hostOf(transport), command: transport.kind === "stdio" ? transport.command : "" };
  if (!server.enabled || server.status === "disabled") return { tone: "quiet", label: mcpText("state.off") };
  if (checking) return { tone: "quiet", label: mcpText("state.checking") };
  if (signIn?.state === "renew") return { tone: "ask", label: mcpText("state.renew"), help: mcpText("why.renew", values), need: "sign-in" };
  if (!inspection?.checkedAt) return { tone: "quiet", label: mcpText("state.unchecked"), need: "check" };
  if (inspection.ok) {
    return signIn?.state === "wider"
      ? { tone: "ask", label: mcpText("state.wider"), help: mcpText("why.wider", values), need: "sign-in" }
      : { tone: "ok", label: mcpText("tools.count", { count: inspection.tools.length }) };
  }
  const { reason } = inspection;
  if (reason === "sign-in") return { tone: "ask", label: mcpText("state.signIn"), help: mcpText("why.signIn", values), need: "sign-in" };
  if (reason === "key") return { tone: "ask", label: mcpText("state.key"), help: mcpText("why.key", values), need: "key" };
  if (!reason || !FAULTS.includes(reason)) return { tone: "fault", label: mcpText("state.failed"), help: inspection.message, need: "check" };
  // A program and a web address fail the same way for different causes.
  const local = transport.kind === "stdio" && (reason === "timeout" || reason === "address");
  return {
    tone: "fault",
    label: mcpText(`state.${reason}`),
    help: mcpText(`why.${reason}${local ? "Local" : ""}`, values),
    ...(reason === "remote" ? {} : { need: "check" as const }),
  };
}

export interface McpToolParameter { name: string; type: string; required: boolean; description?: string }

/** A tool's inputs as a flat list; what it cannot say stays in the schema. */
export function toolParameters(schema: unknown): McpToolParameter[] {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const required = Array.isArray(schema.required) ? schema.required : [];
  return Object.entries(schema.properties).slice(0, 100).map(([name, raw]) => {
    const property = isRecord(raw) ? raw : {};
    const types = Array.isArray(property.type) ? property.type : [property.type];
    const values = Array.isArray(property.enum) ? property.enum.filter((item) => typeof item === "string" || typeof item === "number") : [];
    return {
      name,
      type: values.length ? values.slice(0, 12).join(" | ") : types.filter((item) => typeof item === "string").join(" | "),
      required: required.includes(name),
      ...(typeof property.description === "string" && property.description ? { description: property.description } : {}),
    };
  });
}

/** When something happened: the hour today, the day before that. */
export function formatCheckedAt(at: number, now = Date.now()): string | undefined {
  if (!at) return undefined;
  const today = new Date(at).toDateString() === new Date(now).toDateString();
  return formatDate(at, today ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });
}

export function filterTools(tools: readonly McpToolDto[], query: string): McpToolDto[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...tools];
  return tools.filter((tool) =>
    tool.name.toLowerCase().includes(needle)
    || (tool.description?.toLowerCase().includes(needle) ?? false));
}

export function nativeStatusLabel(status: CapabilityProvisionStatus): string {
  if (status === "pending" || status === "pending-restart") return mcpText("native.status.waiting");
  if (status === "applied" || status === "unverifiable") return mcpText("native.status.ready");
  if (status === "failed") return mcpText("native.status.failed");
  if (status === "degraded") return mcpText("native.status.degraded");
  if (status === "unsupported") return mcpText("native.status.unsupported");
  return mcpText("native.status.unknown");
}

export function nativeTone(status: CapabilityProvisionStatus): "neutral" | "success" | "warning" | "danger" {
  if (status === "applied" || status === "unverifiable") return "success";
  if (status === "failed") return "danger";
  if (status === "degraded") return "warning";
  return "neutral";
}

export function describeNativeProvision(status: CapabilityProvisionStatus): string {
  if (status === "pending" || status === "pending-restart") return mcpText("native.describe.pending");
  if (status === "applied") return mcpText("native.describe.applied");
  if (status === "unverifiable") return mcpText("native.describe.unverifiable");
  if (status === "failed") return mcpText("native.describe.failed");
  if (status === "degraded") return mcpText("native.describe.degraded");
  if (status === "unsupported") return mcpText("native.describe.unsupported");
  return mcpText("native.describe.unknown");
}

export function nativeMcpStatuses(rows: readonly HarnessCapabilityStatusDto[]): NativeMcpStatus[] {
  const out: NativeMcpStatus[] = [];
  for (const row of rows) {
    for (const record of row.records) {
      if (record.kind !== "mcp-server") continue;
      const existing = out.find((entry) => entry.harnessId === row.harnessId && entry.status === record.status);
      const reason = record.reason?.trim();
      if (existing) {
        existing.count++;
        if (!existing.reason && reason) existing.reason = reason;
        continue;
      }
      out.push({
        harnessId: row.harnessId,
        count: 1,
        status: record.status,
        label: describeNativeProvision(record.status),
        ...(reason ? { reason } : {}),
      });
    }
  }
  return out;
}
