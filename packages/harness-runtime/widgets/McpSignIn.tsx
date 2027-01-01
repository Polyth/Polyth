// Signing in to a service from Settings → MCP: open its page in the browser,
// notice when the person is done there, and help when the browser cannot find
// its way back.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { McpInstallationDto, McpSignInFlowDto, McpSignInStartDto } from "@polyth/contracts/capability-installations";
import { Fold } from "../../../apps/web/src/components/settings/parts.tsx";
import { Button, CopyIcon, ExternalLinkIcon, Icon, IconButton, Notice, Spinner, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { openExternalPageLater } from "../../../apps/web/src/externalPage.ts";
import { getLocale } from "../../../apps/web/src/i18n/index.ts";
import { copyText } from "../../../apps/web/src/utils.ts";
import { api, errorText, serverPath } from "./mcpApi.ts";
import { mcpText } from "./mcpHelpers.ts";

const POLL_MS = 1_500;

export type McpSignInAttempt = { server: McpInstallationDto; message?: string } & (
  | { step: "opening" }
  | { step: "failed" }
  | { step: "waiting"; flowId: string; url: string; service: string; finishing?: boolean }
  | { step: "client"; service: string; redirectUri: string }
);

export interface McpSignInControls {
  attempt: McpSignInAttempt | null;
  begin(server: McpInstallationDto, client?: { id: string; secret?: string }): void;
  finish(address: string): void;
  cancel(): void;
}

export function useMcpSignIn(onDone: (server: McpInstallationDto) => void): McpSignInControls {
  const [attempt, setAttempt] = useState<McpSignInAttempt | null>(null);
  // A newer attempt, a cancel or leaving the page ends the one before it.
  const turn = useRef(0);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => () => { turn.current += 1; }, []);

  const settle = useCallback((server: McpInstallationDto, flow: McpSignInFlowDto) => {
    if (flow.state === "waiting") return;
    turn.current += 1;
    if (flow.state === "done") {
      setAttempt(null);
      done.current(server);
    } else {
      setAttempt({ server, step: "failed", message: flow.state === "expired" ? mcpText("signIn.expired") : flow.message ?? mcpText("signIn.failed") });
    }
  }, []);

  const begin = useCallback((server: McpInstallationDto, client?: { id: string; secret?: string }) => {
    const own = ++turn.current;
    const page = openExternalPageLater();
    setAttempt({ server, step: "opening" });
    void api.post<McpSignInStartDto>(serverPath(server, "/authorize"), { locale: getLocale(), ...(client ? { client } : {}) }).then((start) => {
      if (turn.current !== own || start.state !== "open") page.close();
      if (turn.current !== own) return;
      if (start.state === "client-needed") {
        setAttempt({ server, step: "client", service: start.service, redirectUri: start.redirectUri, ...(client && start.message ? { message: start.message } : {}) });
        return;
      }
      setAttempt({ server, step: "waiting", flowId: start.flowId, url: start.url, service: start.service });
      page.go(start.url);
    }, (cause: unknown) => {
      page.close();
      if (turn.current === own) setAttempt({ server, step: "failed", message: errorText(cause) });
    });
  }, []);

  const flowId = attempt?.step === "waiting" ? attempt.flowId : undefined;
  const server = attempt?.server;
  useEffect(() => {
    if (!flowId || !server) return;
    const own = turn.current;
    let asking = false;
    const look = (): void => {
      if (asking) return;
      asking = true;
      void api.get<McpSignInFlowDto>(`/api/mcp/sign-ins/${flowId}`).then((flow) => {
        if (turn.current === own) settle(server, flow);
      }, (cause: unknown) => {
        // Gone with a restart; anything else may be the network for a moment.
        if (turn.current === own && (cause as { status?: number } | null)?.status === 404) settle(server, { flowId, state: "expired" });
      }).finally(() => { asking = false; });
    };
    const timer = setInterval(look, POLL_MS);
    window.addEventListener("focus", look);
    return () => { clearInterval(timer); window.removeEventListener("focus", look); };
  }, [flowId, server, settle]);

  const finish = useCallback((address: string) => {
    if (attempt?.step !== "waiting" || attempt.finishing || !address.trim()) return;
    const own = turn.current;
    const { message: _message, ...waiting } = attempt;
    setAttempt({ ...waiting, finishing: true });
    void api.post<McpSignInFlowDto>(`/api/mcp/sign-ins/${attempt.flowId}`, { address: address.trim() }).then((flow) => {
      if (turn.current === own) settle(attempt.server, flow);
    }, (cause: unknown) => {
      if (turn.current === own) setAttempt({ ...waiting, message: errorText(cause) });
    });
  }, [attempt, settle]);

  const cancel = useCallback(() => {
    turn.current += 1;
    if (flowId) void api.delete(`/api/mcp/sign-ins/${flowId}`).catch(() => undefined);
    setAttempt(null);
  }, [flowId]);

  return { attempt, begin, finish, cancel };
}

function ClientForm({ attempt, controls, note }: {
  attempt: Extract<McpSignInAttempt, { step: "client" }>; controls: McpSignInControls; note: ReactNode;
}) {
  const [id, setId] = useState("");
  const [secret, setSecret] = useState("");
  return <Notice className="pkg-mcp-notice" heading={mcpText("signIn.clientTitle", { service: attempt.service })}>
    <p>{mcpText("signIn.clientBody")}</p>
    <form className="pkg-mcp-stack" onSubmit={(event) => {
      event.preventDefault();
      if (id.trim()) controls.begin(attempt.server, { id: id.trim(), ...(secret.trim() ? { secret: secret.trim() } : {}) });
    }}>
      <div className="pkg-mcp-field">
        <span className="pkg-mcp-field-label">{mcpText("signIn.returnAddress")}</span>
        <div className="pkg-mcp-copy">
          <code>{attempt.redirectUri}</code>
          <IconButton size="sm" icon={CopyIcon} label={mcpText("signIn.copyAddress")} onClick={() => void copyText(attempt.redirectUri)} />
        </div>
      </div>
      <label className="pkg-mcp-field">
        <span className="pkg-mcp-field-label">{mcpText("signIn.clientId")}</span>
        <TextInput uiSize="sm" value={id} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" onChange={(event) => setId(event.target.value)} />
      </label>
      <label className="pkg-mcp-field">
        <span className="pkg-mcp-field-label">{mcpText("signIn.clientSecret")}</span>
        <TextInput uiSize="sm" type="password" value={secret} autoComplete="new-password" onChange={(event) => setSecret(event.target.value)} />
      </label>
      {attempt.message && <p className="form-error" role="alert">{attempt.message}</p>}
      {note}
      <div className="pkg-mcp-actions">
        <Button size="sm" variant="primary" type="submit" disabled={!id.trim()}>{mcpText("signIn.continue")}</Button>
        <Button size="sm" variant="ghost" onClick={controls.cancel}>{mcpText("action.cancel")}</Button>
      </div>
    </form>
  </Notice>;
}

/** What the person does next, in place of the server's "needs a sign-in". */
export function McpSignInPanel({ controls, note }: { controls: McpSignInControls; note?: ReactNode }) {
  const [address, setAddress] = useState("");
  const { attempt } = controls;
  if (!attempt) return null;
  if (attempt.step === "client") return <ClientForm attempt={attempt} controls={controls} note={note} />;
  if (attempt.step === "failed") {
    return <Notice
      className="pkg-mcp-notice"
      tone="error"
      role="alert"
      heading={mcpText("signIn.failed")}
    >
      <p>{attempt.message}</p>
      <div className="pkg-mcp-actions">
        <Button size="sm" variant="primary" onClick={() => controls.begin(attempt.server)}>{mcpText("action.tryAgain")}</Button>
        <Button size="sm" variant="ghost" onClick={controls.cancel}>{mcpText("action.close")}</Button>
      </div>
    </Notice>;
  }
  const waiting = { className: "pkg-mcp-notice", role: "status", icon: <Spinner size="sm" /> };
  if (attempt.step === "opening") return <Notice {...waiting}>{mcpText("signIn.opening")}</Notice>;
  return <Notice {...waiting} heading={mcpText("signIn.waitingTitle")}>
    <p>{mcpText("signIn.waitingBody", { service: attempt.service })}</p>
    {note}
    <div className="pkg-mcp-actions">
      <a className="ui-btn ui-btn--quiet ui-btn--sm" href={attempt.url} target="_blank" rel="noopener noreferrer">
        {mcpText("signIn.openAgain")}<Icon icon={ExternalLinkIcon} size="sm" />
      </a>
      <Button size="sm" variant="ghost" onClick={controls.cancel}>{mcpText("action.cancel")}</Button>
    </div>
    <Fold title={mcpText("signIn.pasteTitle")}>
      <form className="pkg-mcp-stack" onSubmit={(event) => { event.preventDefault(); controls.finish(address); }}>
        <p className="pkg-mcp-help">{mcpText("signIn.pasteBody")}</p>
        <TextInput
          uiSize="sm"
          value={address}
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
          placeholder="http://127.0.0.1…?code=…"
          aria-label={mcpText("signIn.pasteLabel")}
          onChange={(event) => setAddress(event.target.value)}
        />
        {attempt.message && <p className="form-error" role="alert">{attempt.message}</p>}
        <div className="pkg-mcp-actions">
          <Button size="sm" type="submit" busy={attempt.finishing ?? false} disabled={!address.trim()}>{mcpText("signIn.finish")}</Button>
        </div>
      </form>
    </Fold>
  </Notice>;
}
