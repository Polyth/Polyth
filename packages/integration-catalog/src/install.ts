// Turning a manifest into the MCP installation the host already owns.
//
// The package never writes configuration itself: it produces the input for
// `mcp.project` (create/createPersonal/remove), which stores secrets where the
// host already keeps them and keeps them out of every response. Two rules are
// this module's whole value:
//
//   1. A token goes to the person's own store — the Credential Vault partition
//      behind their MCP servers — because only that store is write-only by
//      contract. A Space installation keeps its secrets in the Space's MCP
//      secret file, which is fine for a service account and wrong for a
//      personal API key.
//   2. A local package must arrive from the manifest already pinned to an exact
//      version. There is no "install latest and hope": the reviewed bytes are
//      the installed bytes.
import {
  inputValueError,
  interpolateInputs,
  localPinningErrors,
  type IntegrationManifest,
} from "./manifest.ts";

/** `project` is a Space-owned server scoped to one project; `space` covers the
 *  whole Space; `person` is owned by one person and reaches their own chats. */
export type InstallScope = "project" | "space" | "person";

/** Structural mirror of the host's `McpCreateInput` (packages/server/src/mcp.ts)
 *  and of the transport it accepts. Kept local so this package never imports
 *  server internals — the host validates everything again on its side. */
export type InstallTransport =
  | { kind: "stdio"; command: string; args: string[]; envKeys: string[] }
  | { kind: "http"; url: string; headersSecretRefs: string[] };

export interface McpInstallInput {
  name: string;
  transport: InstallTransport;
  secrets?: Record<string, string>;
  enabled?: boolean;
}

export type InstallFailure =
  | "unknown-entry"
  | "token-required"
  | "token-header-missing"
  | "local-unpinned"
  | "input-invalid"
  | "scope-not-allowed";

export type InstallPlan =
  | {
    ok: true;
    scope: InstallScope;
    input: McpInstallInput;
    /** What the person should know before it takes effect. */
    notes: string[];
  }
  | { ok: false; failure: InstallFailure; message: string };

const isHttps = (value: string): boolean => {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

/** One catalog entry as one MCP server: the entry id is the server name, so an
 *  installation is recognizable without an extra marker in the native config. */
export const serverNameFor = (entry: IntegrationManifest): string => entry.id;

/** The header a token travels in, or undefined when the entry does not say. */
function tokenHeaderOf(entry: IntegrationManifest): { name: string; prefix: string } | undefined {
  const header = entry.mcp.remote?.tokenHeader;
  if (!header) return undefined;
  return { name: header.name, prefix: header.valuePrefix ?? "" };
}

/**
 * Every declared input resolved to a checked value: what the person typed or
 * picked, else the manifest default. Undeclared keys are ignored, so a client
 * cannot smuggle a token the endpoint does not name.
 */
export function resolveInputs(
  entry: IntegrationManifest,
  supplied: Readonly<Record<string, unknown>> = {},
): { ok: true; values: Record<string, string> } | { ok: false; message: string } {
  const values: Record<string, string> = {};
  for (const input of entry.mcp.inputs ?? []) {
    const raw = supplied[input.id];
    const value = typeof raw === "string" && raw.trim() ? raw.trim() : input.default;
    if (value === undefined) return { ok: false, message: `${input.label} is required.` };
    const problem = inputValueError(input, value);
    if (problem) return { ok: false, message: problem };
    values[input.id] = value;
  }
  return { ok: true, values };
}

/**
 * Decide the scope, the transport and the secrets for one entry.
 *
 * `requestedScope` is a preference, not an override: a token entry is always
 * person-owned, and asking for a Space copy of a personal key is refused
 * instead of silently downgraded.
 */
/** What the server knows about the machine a local server will run on. The
 *  browser plans without it; the server plans again with it before installing. */
export interface InstallHost {
  /** The home folder of the account Polyth runs local servers as. */
  home: string;
  /** Snap names installed here (`/snap/bin/<name>` exists). */
  snaps: readonly string[];
}

/** The data folder a snap-launching local server gets on this host, if any. */
export function snapDataEnv(
  entry: IntegrationManifest,
  host: InstallHost | undefined,
): { env: Record<string, string>; folder: string } | undefined {
  const snap = entry.mcp.local?.snapData;
  if (!snap || !host || !host.home.startsWith("/") || !host.snaps.includes(snap.snap)) return undefined;
  const folder = `snap/${snap.snap}/common/${snap.folder}`;
  // Linear scan: `/\/+$/` is quadratic on a long run of `/` that is not at the end.
  let end = host.home.length;
  while (end > 0 && host.home[end - 1] === "/") end--;
  return { env: { [snap.env]: `${host.home.slice(0, end)}/${folder}` }, folder: `~/${folder}` };
}

export function planInstall(
  entry: IntegrationManifest | undefined,
  options: { token?: string; scope?: InstallScope; inputs?: Readonly<Record<string, unknown>>; host?: InstallHost } = {},
): InstallPlan {
  if (!entry) {
    return { ok: false, failure: "unknown-entry", message: "No integration by that name." };
  }
  const resolved = resolveInputs(entry, options.inputs);
  if (!resolved.ok) return { ok: false, failure: "input-invalid", message: resolved.message };
  const fillIn = (template: string): string => interpolateInputs(template, resolved.values);
  const remote = entry.mcp.remote ? { ...entry.mcp.remote, url: fillIn(entry.mcp.remote.url) } : undefined;
  const local = entry.mcp.local
    ? { ...entry.mcp.local, command: entry.mcp.local.command.map(fillIn) as [string, ...string[]] }
    : undefined;
  if (remote && !isHttps(remote.url)) {
    return { ok: false, failure: "input-invalid", message: "The endpoint would not be an https address." };
  }

  if (entry.mcp.auth === "token") {
    if (options.scope && options.scope !== "person") {
      return {
        ok: false,
        failure: "scope-not-allowed",
        message: "An API token installs into your own credentials, not a shared Space server.",
      };
    }
    const header = tokenHeaderOf(entry);
    if (!header) {
      return {
        ok: false,
        failure: "token-header-missing",
        message: `${entry.name} does not say how its token travels, so the catalog will not guess. This entry needs a tokenHeader before it can connect.`,
      };
    }
    const token = options.token?.trim() ?? "";
    if (!token && remote?.tokenOptional !== true) {
      return { ok: false, failure: "token-required", message: `${entry.name} needs an API token.` };
    }
    if (!remote) {
      return { ok: false, failure: "scope-not-allowed", message: "A token entry needs a remote endpoint." };
    }
    return {
      ok: true,
      scope: "person",
      input: {
        name: serverNameFor(entry),
        transport: { kind: "http", url: remote.url, headersSecretRefs: token ? [header.name] : [] },
        ...(token ? { secrets: { [header.name]: `${header.prefix}${token}` } } : {}),
        enabled: true,
      },
      notes: token
        ? ["The token is stored write-only in your Credential Vault and never shown again."]
        : ["Installed without a key; some tools may refuse until you add one."],
    };
  }

  if (local) {
    // The manifest validator already refuses a floating version; this is the
    // second gate, because an unpinned command must never reach an install.
    const unpinned = localPinningErrors(local.command)[0];
    if (unpinned) return { ok: false, failure: "local-unpinned", message: unpinned };
    // The host passes environment values to a stdio server only as stored
    // values named in `envKeys`; a folder path is no secret, but it travels
    // the same way and is never shown back.
    const snap = snapDataEnv(entry, options.host);
    return {
      ok: true,
      scope: options.scope === "space" ? "space" : "project",
      input: {
        name: serverNameFor(entry),
        transport: { kind: "stdio", command: local.command[0]!, args: local.command.slice(1), envKeys: snap ? Object.keys(snap.env) : [] },
        ...(snap ? { secrets: snap.env } : {}),
        enabled: true,
      },
      notes: [
        "Runs on the machine Polyth runs on; the first start downloads the package.",
        ...(snap ? [`${entry.name} keeps its data in ${snap.folder}: ${local.snapData!.snap} is a snap here, and a snap cannot write hidden folders.`] : []),
      ],
    };
  }

  if (!remote) {
    return { ok: false, failure: "scope-not-allowed", message: "This entry has nothing to install." };
  }
  return {
    ok: true,
    scope: options.scope === "space" ? "space" : "project",
    input: { name: serverNameFor(entry), transport: { kind: "http", url: remote.url, headersSecretRefs: [] }, enabled: true },
    notes: [],
  };
}

/** What a live MCP installation means for the catalog. */
export interface InstalledIntegration {
  entryId: string;
  /** The MCP installation id, needed to remove exactly this server. */
  serverId: string;
  name: string;
  scope: InstallScope;
  projectId?: string;
  revision: number;
  enabled: boolean;
  /** True when this ledger recorded the install, so the catalog owns removal. */
  catalogManaged: boolean;
  /** The service wants an account and nobody has signed in yet, or the sign-in ended. */
  needsSignIn?: boolean;
}

/** The subset of a host installation this module reads. */
export interface LiveInstallation {
  id: string;
  name: string;
  revision?: number;
  enabled?: boolean;
  projectId?: string;
  scope?: string;
  transport?: { kind: string; headersSecretRefs?: readonly string[] };
  inspection?: { ok: boolean };
  signIn?: { state: string };
}

/** A key the person typed, or a check that passed without an account, needs no sign-in. */
const waitsForSignIn = (entry: IntegrationManifest, server: LiveInstallation): boolean =>
  entry.mcp.auth === "oauth"
  && (server.signIn ? server.signIn.state === "renew" : !server.transport?.headersSecretRefs?.length)
  && !server.inspection?.ok;

/**
 * Match live servers to catalog entries by name. A server the person created by
 * hand keeps working; it is reported as not catalog-managed, so the catalog
 * never removes something it did not add.
 */
export function installedFrom(
  entries: readonly IntegrationManifest[],
  spaceServers: readonly LiveInstallation[],
  personalServers: readonly LiveInstallation[],
  managed: readonly { serverId: string }[] = [],
): InstalledIntegration[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const owned = new Set(managed.map((record) => record.serverId));
  const out: InstalledIntegration[] = [];
  for (const server of spaceServers) {
    const entry = byId.get(server.name);
    if (!entry) continue;
    out.push({
      entryId: entry.id,
      serverId: server.id,
      name: server.name,
      scope: server.projectId ? "project" : "space",
      ...(server.projectId ? { projectId: server.projectId } : {}),
      revision: server.revision ?? 0,
      enabled: server.enabled !== false,
      catalogManaged: owned.has(server.id),
      ...(waitsForSignIn(entry, server) ? { needsSignIn: true } : {}),
    });
  }
  for (const server of personalServers) {
    const entry = byId.get(server.name);
    if (!entry) continue;
    out.push({
      entryId: entry.id,
      serverId: server.id,
      name: server.name,
      scope: "person",
      revision: server.revision ?? 0,
      enabled: server.enabled !== false,
      catalogManaged: owned.has(server.id),
      ...(waitsForSignIn(entry, server) ? { needsSignIn: true } : {}),
    });
  }
  return out;
}
