// One MCP server on a page of its own: how it is doing and what helps, the
// tools it gives agents, and how it is reached.
import { useState, type ReactNode } from "react";
import type { McpInstallationDto, McpToolDto } from "@polyth/contracts/capability-installations";
import { DisclosureRow, EmptyState, Fold, ItemList, ReadonlyRow, Row, Section } from "../../../apps/web/src/components/settings/parts.tsx";
import { Button, DeleteIcon, EditIcon, GlobeIcon, Icon, Notice, TerminalIcon, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { McpSignInPanel, type McpSignInControls } from "./McpSignIn.tsx";
import { describeTransport, filterTools, formatCheckedAt, mcpText, secretKeys, serverState, toolParameters } from "./mcpHelpers.ts";

/** Fewer tools than this are read, not searched. */
const SEARCH_FROM = 8;

function Tool({ tool }: { tool: McpToolDto }) {
  const [open, setOpen] = useState(false);
  const parameters = toolParameters(tool.inputSchema);
  return <DisclosureRow
    open={open}
    onToggle={() => setOpen((value) => !value)}
    label={<span className="pkg-mcp-tool" data-open={open ? "true" : undefined}>
      <span className="pkg-mcp-tool-name">{tool.name}</span>
      {tool.description && <span className="pkg-mcp-tool-desc">{tool.description}</span>}
    </span>}
  >
    {parameters.length > 0
      ? <dl className="pkg-mcp-params">
        {parameters.map((parameter) => <div key={parameter.name}>
          <dt><code>{parameter.name}</code><span>{[parameter.type, parameter.required ? mcpText("tools.required") : ""].filter(Boolean).join(" · ")}</span></dt>
          {parameter.description && <dd>{parameter.description}</dd>}
        </div>)}
      </dl>
      : <p className="pkg-mcp-help">{mcpText("tools.noInputs")}</p>}
    {parameters.length > 0 && <Fold title={mcpText("tools.schema")}><pre className="pkg-mcp-output">{JSON.stringify(tool.inputSchema, null, 2)}</pre></Fold>}
  </DisclosureRow>;
}

export function McpServerView({ server, titled, where, checking, busy, editable, checkable, inherited, overrides, control, lends, error, signIn, onCheck, onEdit, onRemove, onCustomize, onSignOut }: {
  server: McpInstallationDto;
  /** Show the name here; the phone's header already does. */
  titled: boolean;
  /** Who gets this server, in words. */
  where: string;
  checking: boolean;
  /** Some other change of this server is on its way. */
  busy: boolean;
  /** Kept in the scope the page shows, and the person may change it. */
  editable: boolean;
  checkable: boolean;
  /** A shared server seen from a project. */
  inherited: boolean;
  /** A project's own copy of a shared server. */
  overrides: boolean;
  /** The on/off switch. */
  control: ReactNode;
  /** Whose chats use the account once somebody signs in, unless only their own do. */
  lends?: string;
  error: string;
  signIn: McpSignInControls;
  onCheck: () => void;
  onEdit: (options?: { addKey?: boolean }) => void;
  onRemove: () => void;
  onCustomize: () => void;
  onSignOut: () => void;
}) {
  const [query, setQuery] = useState("");
  const state = serverState(server, checking);
  const { inspection, transport } = server;
  const http = transport.kind === "http";
  const attempt = signIn.attempt?.server.id === server.id ? signIn.attempt : null;
  const tools = inspection?.tools ?? [];
  const visible = filterTools(tools, query);
  const keys = secretKeys(transport);
  const checked = formatCheckedAt(inspection?.checkedAt ?? 0);
  // The server's own words, where they say more than the heading does.
  const words = inspection && (inspection.reason === "server" || inspection.reason === "address") ? inspection.message : "";
  const note = lends ? <p className="pkg-mcp-help">{lends}</p> : undefined;
  const problem = state.tone === "ask" || state.tone === "fault";
  const checkButton = (label: string) => <Button size="sm" busy={checking} disabled={busy || checking} onClick={onCheck}>{label}</Button>;

  return <div className="pkg-mcp-view" data-mcp-server={server.id}>
    <div className="pkg-mcp-head">
      <span className="settings-list-tile" aria-hidden="true"><Icon icon={http ? GlobeIcon : TerminalIcon} size="md" /></span>
      <div className="pkg-mcp-head-text">
        {titled && <h2 className="pkg-mcp-title">{server.name}</h2>}
        <p className="pkg-mcp-help">{[where, server.enabled ? "" : state.label].filter(Boolean).join(" · ")}</p>
      </div>
      {control}
    </div>

    {error && <div className="form-error" role="alert">{error}</div>}

    {attempt
      ? <McpSignInPanel controls={signIn} note={note} />
      : problem && <Notice
        className="pkg-mcp-notice"
        tone={state.tone === "fault" ? "error" : "info"}
        heading={state.label}
      >
        {state.help && <p>{state.help}</p>}
        {state.tone === "fault" && (inspection?.output ?? words) && <pre className="pkg-mcp-output">{inspection?.output ?? words}</pre>}
        {checkable && state.need === "sign-in" && note}
        {(checkable || editable) && <div className="pkg-mcp-actions">
          {checkable && state.need === "sign-in" && <Button size="sm" variant="primary" disabled={busy} onClick={() => signIn.begin(server)}>{mcpText("action.signIn")}</Button>}
          {editable && state.need === "key" && <Button size="sm" variant="primary" disabled={busy} onClick={() => onEdit({ addKey: true })}>{mcpText("action.addKey")}</Button>}
          {checkable && state.need === "check" && checkButton(mcpText("action.checkAgain"))}
        </div>}
      </Notice>}

    {server.enabled && !problem && !attempt && <Section
      title={mcpText("tools.title")}
      {...(checked && !checking ? { hint: mcpText("tools.lastCheck", { time: checked }) } : {})}
      {...(checkable && inspection?.checkedAt ? { action: checkButton(mcpText("action.checkAgain")) } : {})}
    >
      {checking
        ? <EmptyState compact busy title={mcpText("state.checking")} {...(http ? {} : { body: mcpText("tools.firstStart") })} />
        : !inspection?.checkedAt
          ? <EmptyState compact icon="server" title={mcpText("state.unchecked")} body={mcpText(http ? "tools.uncheckedBody" : "tools.uncheckedLocalBody")} {...(checkable ? { action: { label: mcpText("action.check"), onClick: onCheck } } : {})} />
          : tools.length === 0
            ? <EmptyState compact icon="server" title={mcpText("tools.emptyTitle")} body={mcpText("tools.emptyBody")} />
            : <>
              {tools.length >= SEARCH_FROM && <TextInput
                uiSize="sm"
                type="search"
                value={query}
                placeholder={mcpText("tools.searchPlaceholder", { count: tools.length })}
                aria-label={mcpText("tools.searchAria")}
                onChange={(event) => setQuery(event.target.value)}
              />}
              {visible.length > 0
                ? <ItemList label={mcpText("tools.title")} className="pkg-mcp-tools">{visible.map((tool) => <Tool key={tool.name} tool={tool} />)}</ItemList>
                : <EmptyState compact icon="server" title={mcpText("tools.noMatchTitle")} body={mcpText("tools.noMatchBody", { query: query.trim() })} />}
            </>}
    </Section>}

    <Section
      title={mcpText("view.connection")}
      {...(overrides ? { hint: mcpText("view.overrides") } : {})}
      {...(editable
        ? { action: <Button size="sm" iconStart={EditIcon} disabled={busy} onClick={() => onEdit()}>{mcpText("action.edit")}</Button> }
        : inherited && checkable
          ? { action: <Button size="sm" iconStart={EditIcon} disabled={busy} onClick={onCustomize}>{mcpText("server.customize")}</Button>, hint: mcpText("server.customizeHint") }
          : {})}
    >
      <ReadonlyRow label={mcpText(http ? "field.url" : "field.command")} mono value={describeTransport(transport)} />
      {keys.length > 0 && <ReadonlyRow label={mcpText(http ? "secrets.header" : "secrets.env")} mono value={keys.join(", ")} />}
      {server.signIn && <Row
        label={mcpText("view.account")}
        hint={server.signIn.inherited
          ? mcpText("view.signedInShared")
          : server.signIn.state === "renew" ? mcpText("state.renew") : mcpText("view.signedIn", { time: formatCheckedAt(server.signIn.signedInAt) ?? "" })}
      >{editable && !server.signIn.inherited && <Button size="sm" disabled={busy} onClick={onSignOut}>{mcpText("action.signOut")}</Button>}</Row>}
      {inspection?.ok && inspection.serverInfo && <ReadonlyRow label={mcpText("view.version")} value={`${inspection.serverInfo.name} ${inspection.serverInfo.version}`} />}
    </Section>

    {editable && <div>
      <Button size="sm" variant="danger" iconStart={DeleteIcon} disabled={busy} onClick={onRemove}>{mcpText("action.removeServer")}</Button>
    </div>}
  </div>;
}
