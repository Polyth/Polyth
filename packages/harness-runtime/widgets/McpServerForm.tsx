// Add or edit one MCP server, or paste a JSON block of several.
import { useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from "react";
import type { McpTransport } from "@polyth/contracts";
import type { McpInstallationDto } from "@polyth/contracts/capability-installations";
import { Seg } from "../../../apps/web/src/components/settings/parts.tsx";
import { Button, DeleteIcon, GlobeIcon, Icon, IconButton, PlusIcon, TerminalIcon, Textarea, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { api, errorText, queryFor, serverPath, serversPath } from "./mcpApi.ts";
import {
  formatCommandLine, mcpText, parseCommandLine, parseMcpServersJson, pastedKind, sanitizeImportPreview, secretKeys,
  suggestMcpName, toImportRequestBody, validateHttpUrl, validateImportBatch, validateMcpName, validateStdioCommand,
} from "./mcpHelpers.ts";

export type McpFormKind = "http" | "stdio" | "import";
interface SecretRow { key: string; value: string }

/** One field: its visible name, the control, and a hint or what is wrong. */
function Field({ label, hint, error, children }: { label: string; hint?: ReactNode; error?: string | undefined; children: ReactNode }) {
  return <label className="pkg-mcp-field">
    <span className="pkg-mcp-field-label">{label}</span>
    {children}
    {(error ?? hint) && <span className={error ? "pkg-mcp-field-error" : "pkg-mcp-help"}>{error ?? hint}</span>}
  </label>;
}

const PLAIN_INPUT = { autoCapitalize: "off", autoCorrect: "off", spellCheck: false, autoComplete: "off" } as const;

function SecretFields({ kind, kept, rows, onChange }: {
  kind: "stdio" | "http";
  /** Names whose stored value stays unless a new one is typed. */
  kept: ReadonlySet<string>;
  rows: readonly SecretRow[];
  onChange: (rows: SecretRow[]) => void;
}) {
  const http = kind === "http";
  const change = (index: number, patch: Partial<SecretRow>) =>
    onChange(rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  // A bare key is the usual reason a right key is refused.
  const bare = http && rows.some((row) => row.key.trim().toLowerCase() === "authorization" && row.value.trim() && !/\s/.test(row.value.trim()));
  return <div className="pkg-mcp-field" role="group" aria-label={mcpText(http ? "secrets.header" : "secrets.env")}>
    {rows.length > 0 && <span className="pkg-mcp-field-label">{mcpText(http ? "secrets.header" : "secrets.env")}</span>}
    {rows.map((row, index) => <div key={index} className="pkg-mcp-secret-row">
      <TextInput
        uiSize="sm"
        {...PLAIN_INPUT}
        className="mono"
        value={row.key}
        placeholder={http ? "Authorization" : "API_KEY"}
        aria-label={mcpText(http ? "secrets.headerNameAria" : "secrets.envKeyAria")}
        onChange={(event) => change(index, { key: event.target.value })}
      />
      <TextInput
        uiSize="sm"
        type="password"
        autoComplete="new-password"
        value={row.value}
        placeholder={kept.has(row.key) ? mcpText("secrets.keepPlaceholder") : http && row.key.trim().toLowerCase() === "authorization" ? "Bearer …" : mcpText("secrets.valuePlaceholder")}
        aria-label={mcpText("secrets.valueAria")}
        onChange={(event) => change(index, { value: event.target.value })}
      />
      <IconButton icon={DeleteIcon} size="sm" variant="ghost" label={mcpText("secrets.remove")} onClick={() => onChange(rows.filter((_, i) => i !== index))} />
    </div>)}
    {rows.length > 0 && <span className="pkg-mcp-help">{mcpText(bare ? "secrets.bearerHint" : "secrets.note")}</span>}
    <Button
      size="sm"
      variant="ghost"
      className="pkg-mcp-secret-add"
      iconStart={PlusIcon}
      onClick={() => onChange([...rows, { key: http && rows.length === 0 ? "Authorization" : "", value: "" }])}
    >{mcpText(http ? "secrets.addHeader" : "secrets.addEnv")}</Button>
  </div>;
}

export function McpServerForm({ existing, personal, projectId, existingNames, initialKind, addKey = false, onCancel, onSaved }: {
  /** The server being edited; absent adds a new one. */
  existing?: McpInstallationDto;
  personal: boolean;
  projectId?: string;
  existingNames: ReadonlySet<string>;
  initialKind?: McpFormKind;
  /** The server asked for an access key: its field is ready. */
  addKey?: boolean;
  onCancel: () => void;
  /** What the server stored. The caller decides whether anybody still waits for it. */
  onSaved: (servers: McpInstallationDto[]) => void;
}) {
  const transport = existing?.transport;
  const [kind, setKind] = useState<McpFormKind>(transport?.kind ?? initialKind ?? "http");
  const [url, setUrl] = useState(transport?.kind === "http" ? transport.url : "");
  const [command, setCommand] = useState(transport?.kind === "stdio" ? formatCommandLine([transport.command, ...transport.args]) : "");
  const [importText, setImportText] = useState("");
  /** Undefined while the suggested name stands. */
  const [typedName, setTypedName] = useState<string | undefined>(existing?.name);
  /** A header is no variable: each way to connect keeps its own. */
  const [secrets, setSecrets] = useState<Record<McpTransport["kind"], SecretRow[]>>(() => {
    const names = transport ? [...secretKeys(transport)] : [];
    if (addKey && !names.some((key) => key.toLowerCase() === "authorization")) names.push("Authorization");
    return { http: [], stdio: [], [transport?.kind ?? "http"]: names.map((key) => ({ key, value: "" })) };
  });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  const line = useMemo(() => parseCommandLine(command), [command]);
  const suggested = kind === "http" ? suggestMcpName({ url }, existingNames) : suggestMcpName({ words: line.words }, existingNames);
  const name = typedName ?? suggested;
  const parsed = useMemo(() => importText.trim() ? parseMcpServersJson(importText) : null, [importText]);
  const importErrors = parsed ? [...parsed.errors, ...validateImportBatch(parsed.entries, existingNames)] : [];
  const kept = new Set(transport && transport.kind === kind ? secretKeys(transport) : []);

  const choose = (next: McpFormKind) => { setKind(next); setError(""); };
  // People paste what the service's page shows them, whichever field is open.
  const onPaste = (event: ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const text = event.clipboardData.getData("text");
    const pasted = pastedKind(text);
    if (!pasted || pasted === kind || (pasted === "import" && (personal || existing))) return;
    event.preventDefault();
    choose(pasted);
    (pasted === "http" ? setUrl : pasted === "stdio" ? setCommand : setImportText)(text.trim());
  };

  const readTransport = (of: McpTransport["kind"]): McpTransport => {
    const keys = secrets[of].map((row) => row.key.trim()).filter(Boolean);
    if (new Set(keys).size !== keys.length) throw new Error(mcpText("error.secretKeysUnique"));
    if (of === "http") {
      const problem = validateHttpUrl(url);
      if (problem) throw new Error(problem);
      return { kind: "http", url: url.trim(), headersSecretRefs: keys };
    }
    const [program = "", ...args] = line.words;
    const problem = line.error ?? validateStdioCommand(program);
    if (problem) throw new Error(problem);
    return { kind: "stdio", command: program, args, envKeys: keys };
  };

  const submit = async () => {
    if (sending.current) return;
    setError("");
    try {
      let send: () => Promise<McpInstallationDto[]>;
      if (kind === "import") {
        if (!parsed?.entries.length || importErrors.length) return;
        send = () => api.post<McpInstallationDto[]>(`/api/mcp/servers/import${queryFor(projectId)}`, toImportRequestBody(parsed.entries));
      } else {
        const nameProblem = validateMcpName(name);
        if (nameProblem) throw new Error(nameProblem);
        if (name.trim() !== existing?.name && existingNames.has(name.trim())) throw new Error(mcpText("error.nameExists", { name: name.trim() }));
        const values = Object.fromEntries(secrets[kind].flatMap((row) => row.key.trim() && row.value ? [[row.key.trim(), row.value]] : []));
        const body = { name: name.trim(), transport: readTransport(kind), ...(Object.keys(values).length ? { secrets: values } : {}) };
        send = async () => [existing
          ? await api.patch<McpInstallationDto>(serverPath(existing), { ...body, expectedRevision: existing.revision })
          : await api.post<McpInstallationDto>(serversPath(personal, projectId), body)];
      }
      sending.current = true;
      setBusy(true);
      onSaved(await send());
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const kinds: Array<[McpFormKind, string]> = [
    ["http", mcpText("transport.http")],
    ["stdio", mcpText("transport.stdio")],
    ...(personal || existing ? [] : [["import", mcpText("transport.import")] as [McpFormKind, string]]),
  ];
  const ready = kind === "import" ? !!parsed?.entries.length && importErrors.length === 0
    : !!name.trim() && (kind === "http" ? !!url.trim() : line.words.length > 0);

  return <form
    className="pkg-mcp-form"
    aria-label={existing ? mcpText("form.edit", { name: existing.name }) : mcpText("add.title")}
    onSubmit={(event) => { event.preventDefault(); if (ready) void submit(); }}
  >
    <div className="pkg-mcp-seg"><Seg value={kind} options={kinds} label={mcpText("field.transport")} onChange={choose} /></div>

    {kind === "http" && <Field label={mcpText("field.url")} hint={mcpText("field.urlHint")}>
      <TextInput uiSize="sm" {...PLAIN_INPUT} inputMode="url" value={url} placeholder="https://mcp.example.com/mcp" aria-label={mcpText("field.urlAria")} onPaste={onPaste} onChange={(event) => setUrl(event.target.value)} />
    </Field>}
    {kind === "stdio" && <Field label={mcpText("field.command")} hint={mcpText("field.commandHint")} error={command.trim() ? line.error : undefined}>
      <Textarea {...PLAIN_INPUT} className="mono" rows={2} value={command} placeholder="npx -y @scope/server" aria-label={mcpText("field.command")} onPaste={onPaste} onChange={(event) => setCommand(event.target.value)} />
    </Field>}

    {kind === "import" ? <div data-settings-item="mcp.import">
      <Field label={mcpText("field.json")} hint={mcpText("import.help")}>
        <Textarea {...PLAIN_INPUT} className="mono" rows={7} value={importText} placeholder={'{\n  "mcpServers": {\n    "docs": { "url": "https://…" }\n  }\n}'} aria-label={mcpText("import.jsonAria")} onPaste={onPaste} onChange={(event) => { setImportText(event.target.value); setError(""); }} />
      </Field>
      {parsed && <ul className="pkg-mcp-preview" aria-live="polite" aria-label={mcpText("import.previewAria")}>
        {parsed.entries.map((entry) => sanitizeImportPreview(entry, existingNames)).map((entry, index) => <li key={`${entry.name}-${index}`}>
          <Icon icon={entry.kind === "http" ? GlobeIcon : TerminalIcon} size="sm" />
          <span>
            <strong>{entry.name}</strong>
            <span className="pkg-mcp-help">{entry.summary}</span>
            {entry.secretKeys.length > 0 && <span className="pkg-mcp-help">{mcpText("import.secrets", { keys: entry.secretKeys.join(", ") })}</span>}
            {!entry.enabled && <span className="pkg-mcp-help">{mcpText("import.disabled")}</span>}
          </span>
        </li>)}
        {importErrors.map((message) => <li key={message} className="pkg-mcp-field-error">{message}</li>)}
      </ul>}
    </div> : <>
      <Field label={mcpText("field.name")} hint={mcpText("field.nameHint")}>
        <TextInput uiSize="sm" {...PLAIN_INPUT} value={name} aria-label={mcpText("field.nameAria")} onChange={(event) => setTypedName(event.target.value)} />
      </Field>
      <SecretFields kind={kind} kept={kept} rows={secrets[kind]} onChange={(rows) => setSecrets((all) => ({ ...all, [kind]: rows }))} />
    </>}

    {error && <div className="form-error" role="alert">{error}</div>}
    <div className="pkg-mcp-actions">
      <Button size="sm" variant="primary" type="submit" busy={busy} disabled={!ready}>
        {existing ? mcpText("action.saveChanges") : kind === "import" && parsed?.entries.length ? mcpText("action.import", { count: parsed.entries.length }) : mcpText("action.addServer")}
      </Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>{mcpText("action.cancel")}</Button>
    </div>
  </form>;
}
