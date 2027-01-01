// Settings → MCP: the servers agents get their tools from. A list with one
// line each, and a page of its own for a server, for adding one and for
// editing it.
import { rootProjects } from "@polyth/contracts";
import "./mcp.css";
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { HarnessCapabilityStatusDto } from "@polyth/contracts";
import type { CapabilityInstallationScope, McpAccessDto, McpInspectionDto, McpInstallationDto } from "@polyth/contracts/capability-installations";
import { confirmAlert } from "../../../apps/web/src/alerts.ts";
import { useStore } from "../../../apps/web/src/store.ts";
import { useEscape } from "../../../apps/web/src/useEscape.ts";
import {
  AppsIcon, BackIcon, Badge, Button, GlobeIcon, Icon, PlusIcon, ProjectPicker, Switch, TerminalIcon, TextInput,
} from "../../../apps/web/src/components/ui/index.ts";
import {
  AdvancedSettings, EmptyState, ItemList, ItemRow, PageHead, Section, Seg, SettingsTargetContext,
  useSettingsDocument, useSettingsSubpage, type SettingsDocumentSpec,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { getLocaleSnapshot, subscribeLocale } from "../../../apps/web/src/i18n/index.ts";
import { McpServerForm, type McpFormKind } from "./McpServerForm.tsx";
import { McpServerView } from "./McpServerView.tsx";
import { useMcpSignIn } from "./McpSignIn.tsx";
import { api, errorText, queryFor, serverPath, serversPath } from "./mcpApi.ts";
import { describeTransport, mcpText, nativeMcpStatuses, nativeStatusLabel, nativeTone, serverState, shortTransport } from "./mcpHelpers.ts";
import { harnessDisplayName } from "./presentation.ts";

const SERVER_FILTER_THRESHOLD = 5;

/** The catalog window's public surface id, owned by the `integration-catalog`
 *  package. A string on purpose: offering a way into a package must not import
 *  that package's code, and when it is disabled the way in simply disappears. */
const CATALOG_SURFACE_ID = "integration-catalog";

/** Only the host seams this page needs, so the page (and its tests) never
 *  stand in a whole package host to offer one link. */
export interface McpCatalogHost {
  /** `has` is optional: a host that cannot answer gets no catalog button.
   *  `object &` keeps today's host (whose `surfaces` has no `has` yet)
   *  assignable instead of tripping TypeScript's weak-type check. */
  surfaces?: object & { has?(surfaceId: string): boolean };
  navigation?: {
    setOverlay?(overlay: string | null): void;
    openWorkspacePane?(surfaceId: string, resource?: string): boolean;
  };
}

/** Re-render when the language changes; copy is read through mcpText at render time. */
function useLocaleRefresh(): void {
  useSyncExternalStore(subscribeLocale, getLocaleSnapshot, getLocaleSnapshot);
}

/** Space-owned scopes plus the signed-in person's own servers (§14.6). */
type McpScope = CapabilityInstallationScope | "person";
/** Before ownership existed every caller could write; an older server keeps that. */
const LEGACY_ACCESS: McpAccessDto = { canManageSpace: true, canManagePersonal: false };

type RowBusy = "probe" | "remove" | "override" | "signOut";
type View =
  | { kind: "list" }
  | { kind: "server"; id: string }
  | { kind: "add"; form?: McpFormKind }
  | { kind: "edit"; id: string; addKey?: boolean };

const LIST: View = { kind: "list" };
/** Search results in Settings that lead into the form rather than the list. */
const ADD_TARGETS: Record<string, View> = {
  "mcp.install": { kind: "add" }, "mcp.catalog": { kind: "add" }, "mcp.import": { kind: "add", form: "import" },
};

/** One server's on/off switch, autosaved against that record's revision, and
 *  why a change was refused: the switch goes beside the name, the reason under
 *  it. The record is seeded from the list the page holds, so a row costs no read
 *  of its own; only a newer revision reads the server again. On and off are the
 *  only two values, so two writers never leave a conflict to settle. */
function McpEnabledSwitch({ server, personal, projectId, disabled, onStored, children }: {
  server: McpInstallationDto;
  personal: boolean;
  projectId?: string;
  disabled: boolean;
  onStored: (stored: McpInstallationDto) => void;
  children: (control: ReactNode, refused: string) => ReactNode;
}) {
  const record = (row: McpInstallationDto) => ({ value: { enabled: row.enabled }, revision: row.revision });
  const opened = useRef(false);
  const spec: SettingsDocumentSpec<{ enabled: boolean }> = {
    id: `harness-runtime.mcp.${personal ? "personal" : projectId ?? "space"}.${server.id}`,
    load: async () => {
      if (!opened.current) return record(server);
      const rows = await api.get<McpInstallationDto[]>(serversPath(personal, projectId));
      const row = rows.find((candidate) => candidate.id === server.id);
      if (!row) throw Object.assign(new Error("MCP server not found"), { status: 404, code: "not-found" });
      return record(row);
    },
    save: async ({ enabled }, expectedRevision) => {
      const stored = await api.patch<McpInstallationDto>(
        serversPath(personal, projectId, `/${encodeURIComponent(server.id)}`),
        { enabled, expectedRevision },
      );
      onStored(stored);
      return record(stored);
    },
  };
  const doc = useSettingsDocument(spec);
  // Once open, a read means a conflict: it must come from the server.
  opened.current = doc.phase === "ready";
  // A newer list (an edit, another device) moves the switch too.
  useEffect(() => {
    if (doc.phase === "ready") doc.applyRemote(record(server));
  }, [spec.id, doc.phase, server.revision]);
  const enabled = doc.value?.enabled ?? server.enabled;
  return children(<Switch
    className="pkg-mcp-server-switch"
    checked={enabled}
    disabled={disabled || doc.phase !== "ready"}
    label={mcpText(enabled ? "server.disable" : "server.enable", { name: server.name })}
    onChange={(next) => doc.set({ enabled: next })}
  />, doc.rejected ?? "");
}

export default function McpPage({ host }: { host?: McpCatalogHost } = {}) {
  useLocaleRefresh();
  const activeProjectId = useStore((state) => state.activeProjectId);
  const projectRegistry = useStore((state) => state.projectRegistry);
  const projects = projectRegistry.projects;
  const activeProject = projects.find((candidate) => candidate.id === activeProjectId);
  const projectSpaces = new Set(projects.map((project) => project.spaceId ?? "default"));
  const spaceId = activeProject
    ? activeProject.spaceId ?? "default"
    : projectSpaces.size === 1 ? projects[0]!.spaceId ?? "default" : undefined;
  const scopeResolved = projectRegistry.status === "ready" && (spaceId !== undefined || projects.length === 0);
  const spaceProjects = useMemo(
    () => spaceId ? rootProjects(projects).filter((project) => (project.spaceId ?? "default") === spaceId) : [],
    [projects, spaceId],
  );

  const [scope, setScope] = useState<McpScope>("project");
  const [access, setAccess] = useState<McpAccessDto | null>(null);
  const personal = scope === "person";
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(activeProjectId);
  const [servers, setServers] = useState<McpInstallationDto[]>([]);
  // Project view also reads the shared list so a project entry that replaces a
  // shared server by name can say so; the server only returns the effective set.
  const [sharedServers, setSharedServers] = useState<McpInstallationDto[]>([]);
  const serversRef = useRef(servers);
  serversRef.current = servers;
  const [view, setView] = useState<View>(LIST);
  const [serverQuery, setServerQuery] = useState("");
  const [busyRows, setBusyRows] = useState<Record<string, RowBusy>>({});
  const busyRowsRef = useRef<Record<string, RowBusy>>({});
  const [native, setNative] = useState<HarnessCapabilityStatusDto[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  // Resolve membership during render: an effect-only correction could issue a
  // request with the previous Space's project before the effect ran.
  const selectedProject = spaceProjects.find((project) => project.id === selectedProjectId)
    ?? spaceProjects.find((project) => project.id === activeProjectId)
    ?? spaceProjects[0];
  const resolvedProjectId = selectedProject?.id ?? null;
  useEffect(() => {
    setSelectedProjectId(resolvedProjectId);
  }, [resolvedProjectId]);

  const projectId = scope === "project" ? selectedProject?.id : undefined;
  const selection = JSON.stringify([projectRegistry.status, spaceId ?? null, scope, projectId ?? null]);
  // Who may write what in this Space; the server enforces it either way.
  useEffect(() => {
    if (!scopeResolved) return;
    const controller = new AbortController();
    setAccess(null);
    void api.get<McpAccessDto>("/api/mcp/access", { signal: controller.signal })
      .then((next) => { if (!controller.signal.aborted) setAccess(next); })
      .catch(() => { if (!controller.signal.aborted) setAccess(LEGACY_ACCESS); });
    return () => controller.abort();
  }, [scopeResolved, spaceId]);
  useEffect(() => {
    if (access && !access.canManagePersonal && scope === "person") setScope("space");
  }, [access, scope]);
  const visitRef = useRef({ selection, generation: 0 });
  if (visitRef.current.selection !== selection) {
    visitRef.current = { selection, generation: visitRef.current.generation + 1 };
  }
  // A -> B -> A is a new visit; matching project IDs do not revive old work.
  const selectionKey = `${visitRef.current.generation}:${selection}`;
  const selectionRef = useRef(selectionKey);
  selectionRef.current = selectionKey;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const resetTransient = useCallback(() => {
    setView(LIST);
    busyRowsRef.current = {};
    setBusyRows({});
    setServers([]);
    setSharedServers([]);
    setServerQuery("");
    setNative([]);
    setError("");
  }, []);
  useEffect(() => resetTransient(), [selectionKey, resetTransient]);

  const stillCurrent = useCallback((operationKey: string) =>
    mountedRef.current && selectionRef.current === operationKey,
  []);

  const refreshRequestRef = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const operationKey = selectionKey;
    const requestId = ++refreshRequestRef.current;
    if (!scopeResolved || (scope === "project" && !projectId)) {
      if (!signal?.aborted && stillCurrent(operationKey)) {
        setServers([]);
        setSharedServers([]);
      }
      return;
    }
    const current = () => !signal?.aborted && stillCurrent(operationKey) && refreshRequestRef.current === requestId;
    const init = signal ? { signal } : undefined;
    try {
      const [rows, sharedRows] = await Promise.all([
        api.get<McpInstallationDto[]>(serversPath(personal, projectId), init),
        // Naming what a project replaces is decoration: its failure must not block the list.
        projectId
          ? api.get<McpInstallationDto[]>("/api/mcp/servers", init).catch(() => [] as McpInstallationDto[])
          : Promise.resolve(undefined),
      ]);
      if (current()) {
        setServers(rows);
        setSharedServers(sharedRows ?? rows);
      }
    } catch (cause) {
      if (current()) setError(errorText(cause));
    }
  }, [scopeResolved, scope, personal, projectId, selectionKey, stillCurrent]);

  useEffect(() => {
    const controller = new AbortController();
    const operationKey = selectionKey;
    setLoading(true);
    setError("");
    void refresh(controller.signal).finally(() => {
      if (!controller.signal.aborted && stillCurrent(operationKey)) setLoading(false);
    });
    return () => controller.abort();
  }, [refresh, selectionKey, stillCurrent]);

  useEffect(() => {
    if (!scopeResolved || (!projectId && scope === "project")) {
      setNative([]);
      return;
    }
    const controller = new AbortController();
    const operationKey = selectionKey;
    void api.get<HarnessCapabilityStatusDto[]>(
      `/api/harnesses/capabilities${queryFor(projectId)}`,
      { signal: controller.signal },
    ).then((rows) => {
      if (stillCurrent(operationKey) && !controller.signal.aborted) setNative(rows);
    }).catch(() => {
      if (stillCurrent(operationKey) && !controller.signal.aborted) setNative([]);
    });
    return () => controller.abort();
  }, [scopeResolved, projectId, scope, selectionKey, stillCurrent]);

  const ownsSelectedScope = useCallback((server: McpInstallationDto): boolean =>
    server.scope === scope
    && (scope === "project" ? server.projectId === projectId : server.projectId === undefined),
  [scope, projectId]);
  const canManage = scopeResolved && (scope !== "project" || !!projectId);
  // Space and project servers change only for Space admins; members read them.
  const canWrite = canManage && !!access && (personal ? access.canManagePersonal : access.canManageSpace);

  // ---- changes ---------------------------------------------------------------
  /** One change of one server at a time; its failure belongs to the page. */
  const change = async (server: McpInstallationDto, action: RowBusy, run: (current: () => boolean) => Promise<void>): Promise<void> => {
    if (busyRowsRef.current[server.id]) return;
    busyRowsRef.current = { ...busyRowsRef.current, [server.id]: action };
    setBusyRows(busyRowsRef.current);
    const operationKey = selectionKey;
    const current = () => stillCurrent(operationKey);
    setError("");
    try { await run(current); }
    catch (cause) { if (current()) setError(errorText(cause)); }
    finally {
      if (current()) {
        const { [server.id]: _done, ...rest } = busyRowsRef.current;
        busyRowsRef.current = rest;
        setBusyRows(rest);
      }
    }
  };

  const probe = (server: McpInstallationDto): Promise<void> => change(server, "probe", async (current) => {
    const result = await api.post<McpInspectionDto>(serversPath(personal, projectId, `/${encodeURIComponent(server.id)}/probe`), {});
    if (!current()) return;
    setServers((rows) => rows.map((row) => row.id === server.id
      ? { ...row, inspection: result, status: !row.enabled ? "disabled" : result.ok ? "connected" : "error" }
      : row));
    await refresh();
  });
  /** Turning on, adding, editing and signing in all end with the question "does
   *  it work now?", so each is followed by a check. One at a time: a check may
   *  start a program. */
  const probeAll = async (rows: readonly McpInstallationDto[]): Promise<void> => {
    const operationKey = selectionKey;
    for (const row of rows) if (row.enabled && row.canManage !== false && stillCurrent(operationKey)) await probe(row);
  };

  const signIn = useMcpSignIn((server) => {
    // The person may have moved on to other servers while the browser was open.
    const shown = (): boolean => mountedRef.current && serversRef.current.some((row) => row.id === server.id);
    if (shown()) void refresh().then(() => { if (shown()) void probe(server); });
  });
  /** What the server stored, in the list before it is read again: a page opens on it. */
  const keep = (stored: readonly McpInstallationDto[], replaces?: string): void => setServers((rows) => [
    ...rows.map((row) => stored.find((next) => next.id === row.id || row.id === replaces) ?? row),
    ...stored.filter((next) => !replaces && !rows.some((row) => row.id === next.id)),
  ]);

  const override = (server: McpInstallationDto, enabled: boolean, edit = false): Promise<void> => {
    let created: McpInstallationDto | undefined;
    return change(server, "override", async (current) => {
      const copy = await api.post<McpInstallationDto>(
        `/api/mcp/servers/${encodeURIComponent(server.id)}/override${queryFor(projectId)}`,
        { enabled },
      );
      if (!current()) return;
      // The project's copy takes the shared server's place, also on its page.
      keep([copy], server.id);
      if (edit) show({ kind: "edit", id: copy.id });
      else setView((open) => open.kind === "server" && open.id === server.id ? { kind: "server", id: copy.id } : open);
      created = copy;
      await refresh();
    }).then(() => { if (created && enabled && !edit) void probe(created); });
  };

  /** A question over the page; while it is open, Esc answers it. */
  const [asking, setAsking] = useState(false);
  const agreed = async (...question: Parameters<typeof confirmAlert>): Promise<boolean> => {
    setAsking(true);
    try { return await confirmAlert(...question); }
    finally { if (mountedRef.current) setAsking(false); }
  };

  const remove = async (server: McpInstallationDto) => {
    const operationKey = selectionKey;
    if (!ownsSelectedScope(server) || busyRowsRef.current[server.id]) return;
    const message = scope === "project"
      ? mcpText("remove.confirmProject", { name: server.name, project: selectedProject?.name ?? projectId ?? "" })
      : mcpText(personal ? "remove.confirmPersonal" : "remove.confirmSpace", { name: server.name });
    if (!await agreed(message, { title: mcpText("remove.title"), confirmLabel: mcpText("remove.confirm") })) return;
    if (!stillCurrent(operationKey)) return;
    await change(server, "remove", async (current) => {
      await api.delete<{ ok: boolean }>(serverPath(server));
      if (!current()) return;
      setView(LIST);
      await refresh();
    });
  };

  const signOut = async (server: McpInstallationDto) => {
    const operationKey = selectionKey;
    if (!await agreed(mcpText("signOut.confirm", { name: server.name }), { title: mcpText("signOut.title"), confirmLabel: mcpText("action.signOut") })) return;
    if (!stillCurrent(operationKey)) return;
    await change(server, "signOut", async (current) => {
      await api.delete<McpInstallationDto>(serverPath(server, "/authorize"));
      if (current()) await refresh();
    });
    if (stillCurrent(operationKey)) void probe(server);
  };

  /** A saved form: show what was saved and whether it works. */
  const saved = (rows: McpInstallationDto[]): void => {
    keep(rows);
    setView(rows.length === 1 ? { kind: "server", id: rows[0]!.id } : LIST);
    void refresh().then(() => probeAll(rows));
  };

  // ---- sub-views ---------------------------------------------------------------
  // A server or a form takes the page over; Back lands on the same scroll position.
  const rootRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const listScroll = useRef<number | null>(null);
  const shownView = useRef(view);
  const pane = () => rootRef.current?.closest<HTMLElement>(".settings-pane-body") ?? null;
  const show = (next: View): void => {
    if (view.kind === "list") listScroll.current = pane()?.scrollTop ?? null;
    setView(next);
  };
  useLayoutEffect(() => {
    const left = shownView.current;
    shownView.current = view;
    if (left === view) return;
    const scroller = pane();
    if (view.kind !== "list") {
      if (scroller) scroller.scrollTop = 0;
      // What was pressed is gone; the keyboard goes on from what took its place.
      viewRef.current?.focus({ preventScroll: true });
      return;
    }
    if (scroller && listScroll.current !== null) scroller.scrollTop = listScroll.current;
    listScroll.current = null;
    if (left.kind !== "server" && left.kind !== "edit") return;
    [...rootRef.current?.querySelectorAll<HTMLElement>("[data-mcp-server]") ?? []]
      .find((row) => row.dataset.mcpServer === left.id)?.querySelector<HTMLElement>(".settings-list-hit")?.focus({ preventScroll: true });
  }, [view]);

  // Once per request: changing the scope later must not bring the form back.
  const target = useContext(SettingsTargetContext);
  const answered = useRef<typeof target>(undefined);
  useEffect(() => {
    const wanted = target?.itemId ? ADD_TARGETS[target.itemId] : undefined;
    if (!wanted || !canWrite || answered.current === target) return;
    answered.current = target;
    setView(wanted);
  }, [target, canWrite]);

  const opened = view.kind === "server" || view.kind === "edit" ? servers.find((server) => server.id === view.id) : undefined;
  const gone = (view.kind === "server" || view.kind === "edit") && !opened && !loading;
  const back = (): void => setView(view.kind === "edit" ? { kind: "server", id: view.id } : LIST);
  const subtitle = view.kind === "add" ? mcpText("add.title")
    : view.kind === "edit" && opened ? mcpText("form.edit", { name: opened.name })
      : opened?.name;
  const backLabel = view.kind === "edit" && opened ? opened.name : "MCP";
  const headerShowsIt = useSettingsSubpage(subtitle === undefined ? null : { title: subtitle, backLabel, onBack: back });
  // Esc and the phone's own Back step out of a server before they leave Settings.
  useEscape(view.kind !== "list" && !asking, back);

  const sharedRows = useMemo(() => sharedServers.filter((server) => server.scope === "space"), [sharedServers]);
  const sharedNames = useMemo(() => new Set(sharedRows.map((server) => server.name)), [sharedRows]);
  const existingNames = useMemo(() => new Set(servers.filter(ownsSelectedScope).map((server) => server.name)), [servers, ownsSelectedScope]);
  const needle = serverQuery.trim().toLowerCase();
  const visibleServers = needle
    ? servers.filter((server) => server.name.toLowerCase().includes(needle)
      || describeTransport(server.transport).toLowerCase().includes(needle))
    : servers;
  const ownRows = visibleServers.filter(ownsSelectedScope);
  const inheritedRows = scope === "project" ? visibleServers.filter((server) => server.scope === "space") : [];

  const projectName = selectedProject?.name || selectedProject?.path || "";
  const whereText = (of: McpInstallationDto["scope"]): string => of === "project"
    ? mcpText("where.project", { project: projectName }) : mcpText(of === "person" ? "where.person" : "where.space");
  /** The catalog is a window under Settings, so Settings makes way for it. */
  const openCatalog = () => {
    host?.navigation?.setOverlay?.(null);
    host?.navigation?.openWorkspacePane?.(CATALOG_SURFACE_ID);
  };
  // Ask the host instead of guessing: a disabled or absent catalog means the
  // control is not there at all, rather than a button that does nothing.
  // A host without `surfaces.has` cannot answer, so the control stays away.
  const catalogAvailable = host?.surfaces?.has?.(CATALOG_SURFACE_ID) === true;

  /** What the person may do with a server here, and its switch. */
  const rights = (server: McpInstallationDto) => {
    const inherited = scope === "project" && server.scope === "space";
    const manageable = canWrite && server.canManage !== false;
    return { inherited, editable: manageable && ownsSelectedScope(server), checkable: manageable };
  };
  const withSwitch = (server: McpInstallationDto, children: (control: ReactNode, refused: string) => ReactNode) => {
    const { inherited, editable, checkable } = rights(server);
    const disabled = !!busyRows[server.id];
    const key = `${selectionKey}:${server.id}`;
    if (editable) return <McpEnabledSwitch
      key={key}
      server={server}
      personal={personal}
      {...(projectId ? { projectId } : {})}
      disabled={disabled}
      onStored={(stored) => {
        if (!stillCurrent(selectionKey)) return;
        setServers((rows) => rows.map((row) => row.id === stored.id ? { ...row, ...stored } : row));
        void refresh().then(() => { if (stored.enabled && !server.enabled) void probe(stored); });
      }}
    >{children}</McpEnabledSwitch>;
    // Turning a shared server off or on here creates the project's own entry.
    return <Fragment key={key}>{children(inherited && checkable ? <Switch
      className="pkg-mcp-server-switch"
      checked={server.enabled}
      disabled={disabled}
      label={mcpText(server.enabled ? "server.turnOffForProject" : "server.turnOnForProject", { name: server.name })}
      onChange={(next) => void override(server, next)}
    /> : null, "")}</Fragment>;
  };

  const renderRow = (server: McpInstallationDto) => {
    const { inherited, editable, checkable } = rights(server);
    const state = serverState(server, busyRows[server.id] === "probe");
    const problem = state.tone === "ask" || state.tone === "fault";
    const step = !checkable ? null
      : state.need === "sign-in" ? { label: mcpText("action.signIn"), run: () => { show({ kind: "server", id: server.id }); signIn.begin(server); } }
        : state.need === "key" && editable ? { label: mcpText("action.addKey"), run: () => show({ kind: "edit", id: server.id, addKey: true }) }
          : state.need === "check" ? { label: mcpText("action.check"), run: () => void probe(server) } : null;
    return withSwitch(server, (control, refused) => <ItemRow
      data-mcp-server={server.id}
      data-autosave-row=""
      icon={<Icon icon={server.transport.kind === "http" ? GlobeIcon : TerminalIcon} size="md" />}
      title={server.name}
      meta={<>
        {/* The switch already says "off". */}
        {!problem && (server.enabled || !control) && <span>{state.label}</span>}
        {!inherited && scope === "project" && sharedNames.has(server.name) && <Badge>{mcpText("origin.ownCopy")}</Badge>}
      </>}
      description={shortTransport(server.transport)}
      {...(needle ? { highlight: serverQuery } : {})}
      inactive={!server.enabled}
      {...(step ? { className: "pkg-mcp-row-step" } : {})}
      {...(refused || state.tone === "fault" ? { error: refused || state.label } : state.tone === "ask" ? { notice: state.label } : {})}
      onOpen={() => show({ kind: "server", id: server.id })}
      openLabel={mcpText("server.open", { name: server.name })}
      trailing={<>
        {step && <Button size="sm" className="pkg-mcp-step" disabled={!!busyRows[server.id]} onClick={step.run}>{step.label}</Button>}
        {control}
      </>}
    />);
  };

  const nativeRows = useMemo(() => nativeMcpStatuses(native), [native]);
  const nativeGroups = useMemo(() => {
    const groups: Array<{ harnessId: string; rows: typeof nativeRows }> = [];
    for (const row of nativeRows) {
      const group = groups.find((candidate) => candidate.harnessId === row.harnessId);
      if (group) group.rows.push(row);
      else groups.push({ harnessId: row.harnessId, rows: [row] });
    }
    return groups;
  }, [nativeRows]);
  // Diagnostics while all is well; a harness that failed to take the servers
  // needs the person, so its section leaves the closed group.
  const nativeFailed = nativeRows.some((row) => nativeTone(row.status) === "danger");
  const nativeSection = <Section
    title={mcpText("native.title")}
    itemId="mcp.native"
    hint={mcpText("native.hint")}
  >
    <ul className="pkg-mcp-native-list">
      {nativeGroups.map((group) => (
        <li key={group.harnessId} className="pkg-mcp-native-row ui-meta">
          <span className="pkg-mcp-native-name">{harnessDisplayName(group.harnessId)}</span>
          <span className="pkg-mcp-native-states">
            {group.rows.map((row) => (
              <span key={row.status} className="pkg-mcp-native-state" data-status={row.status}>
                <Badge tone={nativeTone(row.status)} dot>{nativeStatusLabel(row.status)}</Badge>
                <span>
                  {mcpText("native.row", { count: row.count, label: row.label })}
                  {row.reason ? <span className="pkg-mcp-native-reason"> — {row.reason}</span> : null}
                </span>
              </span>
            ))}
          </span>
        </li>
      ))}
    </ul>
  </Section>;

  const scopes: Array<[McpScope, string]> = [
    ["project", mcpText("scope.project")],
    ["space", mcpText("scope.global")],
    ...(access?.canManagePersonal ? [["person", mcpText("scope.person")] as [McpScope, string]] : []),
  ];
  const scopeHint = access && !personal && !access.canManageSpace ? mcpText("page.readonlyHelp")
    : scope === "space" ? mcpText("page.spaceHelp") : personal ? mcpText("page.personHelp") : undefined;

  const list = <>
    <PageHead blurb={mcpText("page.blurb")} />
    <div className="pkg-mcp-bar">
      <div className="pkg-mcp-seg pkg-mcp-scope"><Seg value={scope} options={scopes} label={mcpText("page.scopeAria")} onChange={setScope} /></div>
      {scope === "project" && <ProjectPicker
        className="pkg-mcp-project"
        label={mcpText("page.projectAria")}
        ariaLabel={mcpText("page.projectAria")}
        projects={spaceProjects}
        value={resolvedProjectId}
        onPick={setSelectedProjectId}
        disabled={projectRegistry.status !== "ready"}
        placeholder={mcpText("page.selectProject")}
        emptyMessage={mcpText("page.noProjects")}
      />}
      {canWrite && <Button size="sm" variant="primary" className="pkg-mcp-add" iconStart={PlusIcon} data-settings-item="mcp.install" onClick={() => show({ kind: "add" })}>{mcpText("add.action")}</Button>}
    </div>
    {scopeHint && canManage && <p className="pkg-mcp-help" {...(access?.canManageSpace === false && !personal ? { "data-mcp-readonly": "true" } : {})}>{scopeHint}</p>}
    {error && <div className="form-error" role="alert">{error}</div>}

    {projectRegistry.status !== "ready"
      ? <EmptyState
          title={projectRegistry.status === "loading" ? mcpText("empty.loadingProjects") : mcpText("empty.projectsFailed")}
          busy={projectRegistry.status === "loading"}
          body={projectRegistry.status === "failed" ? projectRegistry.error : undefined}
        />
      : !scopeResolved
        ? <EmptyState title={mcpText("empty.selectWorkspaceTitle")} body={mcpText("empty.selectWorkspaceBody")} />
        : scope === "project" && !projectId
          ? <EmptyState title={mcpText("empty.noProjectTitle")} body={mcpText("empty.noProjectBody")} />
          : loading
            ? <EmptyState title={mcpText("empty.loadingServers")} busy />
            : servers.length === 0
              ? <EmptyState
                  icon="server"
                  title={mcpText("empty.title")}
                  body={mcpText(canWrite ? "empty.body" : "empty.readonlyBody")}
                  {...(canWrite ? { action: { label: mcpText("add.title"), onClick: () => show({ kind: "add" }) } } : {})}
                />
              : <div className="pkg-mcp-lists" data-settings-item="mcp.servers">
                  {servers.length > SERVER_FILTER_THRESHOLD && <TextInput
                    uiSize="sm"
                    type="search"
                    value={serverQuery}
                    placeholder={mcpText("filter.placeholder")}
                    aria-label={mcpText("filter.aria")}
                    onChange={(event) => setServerQuery(event.target.value)}
                  />}
                  {ownRows.length > 0 && (scope === "project" && inheritedRows.length > 0
                    ? <Section title={mcpText("section.project", { project: projectName })}><ItemList>{ownRows.map(renderRow)}</ItemList></Section>
                    : <ItemList label={mcpText("page.listAria")}>{ownRows.map(renderRow)}</ItemList>)}
                  {inheritedRows.length > 0 && <Section title={mcpText("section.shared")} hint={mcpText("section.sharedHint", { project: projectName })}>
                    <ItemList>{inheritedRows.map(renderRow)}</ItemList>
                  </Section>}
                  {needle && ownRows.length + inheritedRows.length === 0 && <p className="pkg-mcp-help">{mcpText("filter.noMatch", { query: serverQuery.trim() })}</p>}
                </div>}

    {nativeRows.length > 0 && (nativeFailed
      ? nativeSection
      : <AdvancedSettings labels={[mcpText("native.title")]} items={["mcp.native"]}>{nativeSection}</AdvancedSettings>)}
  </>;

  const form = (existing?: McpInstallationDto) => <McpServerForm
    key={`${selectionKey}:${existing?.id ?? "new"}`}
    {...(existing ? { existing } : {})}
    personal={personal}
    {...(projectId ? { projectId } : {})}
    existingNames={existingNames}
    {...(view.kind === "add" && view.form ? { initialKind: view.form } : {})}
    {...(view.kind === "edit" && view.addKey ? { addKey: true } : {})}
    onCancel={back}
    onSaved={(rows) => { if (stillCurrent(selectionKey)) saved(rows); }}
  />;

  const content = view.kind === "add" && canWrite ? <>
    <div>
      {!headerShowsIt && <h2 className="pkg-mcp-title">{mcpText("add.title")}</h2>}
      <p className="pkg-mcp-help">{whereText(scope)}</p>
    </div>
    {catalogAvailable && <ItemList label={mcpText("catalog.title")}>
      <ItemRow
        data-settings-item="mcp.catalog"
        icon={<Icon icon={AppsIcon} size="md" />}
        title={mcpText("catalog.title")}
        description={mcpText("catalog.body")}
        onOpen={openCatalog}
      />
    </ItemList>}
    {catalogAvailable ? <Section title={mcpText("add.ownTitle")}>{form()}</Section> : form()}
  </>
    : view.kind === "edit" && opened && canWrite ? <>
      {!headerShowsIt && <h2 className="pkg-mcp-title">{mcpText("form.edit", { name: opened.name })}</h2>}
      {form(opened)}
    </>
      : opened ? withSwitch(opened, (control, refused) => <McpServerView
        server={opened}
        titled={!headerShowsIt}
        where={whereText(opened.scope)}
        checking={busyRows[opened.id] === "probe"}
        busy={!!busyRows[opened.id]}
        {...rights(opened)}
        overrides={scope === "project" && opened.scope === "project" && sharedNames.has(opened.name)}
        control={control}
        {...(opened.scope === "person" ? {} : { lends: opened.scope === "project" ? mcpText("signIn.projectNote", { project: projectName }) : mcpText("signIn.sharedNote") })}
        error={refused || error}
        signIn={signIn}
        onCheck={() => void probe(opened)}
        onEdit={(options) => show({ kind: "edit", id: opened.id, ...options })}
        onRemove={() => void remove(opened)}
        onCustomize={() => void override(opened, opened.enabled, true)}
        onSignOut={() => void signOut(opened)}
      />)
        : gone ? null : <EmptyState title={mcpText("empty.loadingServers")} busy />;

  // A server removed elsewhere leaves nothing to show on its page.
  useEffect(() => { if (gone) setView(LIST); }, [gone]);

  return <div className="pkg-mcp" ref={rootRef}>
    {view.kind === "list" ? list : <div className="pkg-mcp-view" ref={viewRef} role="group" aria-label={subtitle} tabIndex={-1}>
      {!headerShowsIt && <Button size="sm" variant="ghost" className="pkg-mcp-back" iconStart={BackIcon} onClick={back}>{backLabel}</Button>}
      {content}
    </div>}
  </div>;
}
