import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { JoinedSpaceDto } from "@polyth/contracts";
import { ApiError, type ApiTransport, type SettingsNavigationTarget } from "@polyth/web-sdk";
import { ErrorState, Section } from "../../../apps/web/src/components/settings/parts.tsx";
import { Badge, Button, Dialog, EditIcon, IconButton, Spinner, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { confirmAlert } from "../../../apps/web/src/alerts.ts";
import type { Translate } from "./i18n.ts";
import { joinPrefill } from "./prefill.ts";

// The wire shapes of `/api/tunnel/joined` (src/joinedRoutes.ts).
interface JoinedServer {
  connectionId: string;
  label: string;
  fingerprint: string;
  online: boolean;
}
interface Overview {
  servers: JoinedServer[];
  spaces: JoinedSpaceDto[];
}
/** What a join attempt tells the person (`JoinedJoinAttempt`); the transport
 *  fills `detail`: `words` (space-separated safety words), `fingerprint`, and
 *  `invitation` ("1": a one-time invitation, nobody to compare words with). */
interface Begun {
  attemptId: string;
  /** "approve-elsewhere": the person approves on the other server (`userCode`,
   *  `verificationUrl` in `detail`) and `confirm` waits for it. */
  step?: string;
  detail?: Record<string, string>;
}

interface Preview {
  hostLabel: string;
  fingerprint?: string;
}

/** The pairing in progress: reading the link, comparing words, awaiting approval. */
interface Flow {
  stage: "reading" | "words" | "waiting" | "approve";
  preview?: Preview;
  attemptId?: string;
  words?: string[];
  invitation?: boolean;
  /** `approve`: the code to enter on the other server, and the page for it. */
  userCode?: string;
  verificationUrl?: string;
}

/** Opens only an http(s) page the other server named, never a script URL. */
const approvalPage = (url: string | undefined): string | null => {
  const parsed = url ? URL.parse(url) : null;
  return parsed && (parsed.protocol === "https:" || parsed.protocol === "http:") ? parsed.href : null;
};

const BASE = "/api/joined-servers";
/** Refusals that mean this visitor has no joined servers to manage here. */
const UNAVAILABLE = new Set([401, 403, 404]);

/** `join` deep links already acted on, so a remount does not steal focus again. */
const handledTargets = new WeakSet<SettingsNavigationTarget>();

const errorText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** The inline name form of a server and of a Space: one field, Save, Cancel. */
function RenameForm({ label, name, initial, placeholder, hint, maxLength, onSave, onClose, t }: {
  label: string;
  name: string;
  initial: string;
  /** What the name becomes when the field is left empty. */
  placeholder?: string;
  hint?: string;
  maxLength: number;
  onSave: (value: string) => Promise<void>;
  onClose: () => void;
  t: Translate;
}) {
  const id = useId();
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    setSaving(true);
    setError("");
    try {
      await onSave(draft.trim());
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="pkg-joined-servers-device-body">
      <form
        className="pkg-joined-servers-join-row pkg-joined-servers-rename"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label htmlFor={id}>{label}</label>
        <TextInput
          id={id}
          name={name}
          uiSize="sm"
          value={draft}
          maxLength={maxLength}
          placeholder={placeholder}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            // Escape ends the edit, not the settings window.
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }}
        />
        <Button size="sm" variant="primary" type="submit" busy={saving}>{t("joinedServers.save")}</Button>
        <Button size="sm" variant="ghost" onClick={onClose}>{t("joinedServers.cancel")}</Button>
      </form>
      {hint && <p className="pkg-joined-servers-meta">{hint}</p>}
      {error && <ErrorState compact error={error} />}
    </div>
  );
}

function ServerRow({ server, spaces, leaving, onRename, onRenameSpace, onLeave, t }: {
  server: JoinedServer;
  spaces: JoinedSpaceDto[];
  leaving: boolean;
  onRename: (label: string) => Promise<void>;
  onRenameSpace: (space: JoinedSpaceDto, label: string) => Promise<void>;
  onLeave: () => void;
  t: Translate;
}) {
  const [editing, setEditing] = useState(false);
  // The remote id of the Space being renamed; its own form opens under it.
  const [editingSpace, setEditingSpace] = useState<string | null>(null);
  return (
    <li className="pkg-joined-servers-device pkg-joined-servers-server">
      <div className="pkg-joined-servers-device-head">
        <div className="pkg-joined-servers-device-copy">
          <span className={`pkg-joined-servers-dot${server.online ? " is-online" : ""}`} aria-hidden="true" />
          <strong title={server.fingerprint}>{server.label}</strong>
          {spaces.length === 0 && <span className="pkg-joined-servers-server-spaces">{t("joinedServers.noSpaces")}</span>}
          {spaces.map((space) => (
            <span key={space.id} className="pkg-joined-servers-server-spaces pkg-joined-servers-server-space">
              {space.label ? `${space.label} · ${space.name}` : space.name}
              {editingSpace !== space.id && (spaces.length > 1 || space.label) && (
                <IconButton
                  size="sm"
                  icon={EditIcon}
                  label={t("joinedServers.spaceRename")}
                  onClick={() => setEditingSpace(space.id)}
                />
              )}
            </span>
          ))}
        </div>
        <div className="pkg-joined-servers-server-side">
          <Badge tone={server.online ? "success" : "neutral"}>
            {t(server.online ? "joinedServers.online" : "joinedServers.offline")}
          </Badge>
          {!editing && (
            <>
              <Button size="sm" variant="ghost" disabled={leaving} onClick={() => setEditing(true)}>
                {t("joinedServers.rename")}
              </Button>
              <Button size="sm" variant="ghost" busy={leaving} onClick={onLeave}>{t("joinedServers.leave")}</Button>
            </>
          )}
        </div>
      </div>
      {editing && (
        <RenameForm
          label={t("joinedServers.renameLabel")}
          name="server-label"
          initial={server.label}
          maxLength={80}
          onSave={async (value) => {
            await onRename(value);
            setEditing(false);
          }}
          onClose={() => setEditing(false)}
          t={t}
        />
      )}
      {spaces.map((space) => editingSpace === space.id && (
        <RenameForm
          key={space.id}
          label={t("joinedServers.spaceRenameLabel")}
          name="space-label"
          initial={space.label ?? ""}
          placeholder={spaces.length === 1 ? server.label : space.name}
          hint={t("joinedServers.spaceRenameHint")}
          maxLength={80}
          onSave={async (value) => {
            await onRenameSpace(space, value);
            setEditingSpace(null);
          }}
          onClose={() => setEditingSpace(null)}
          t={t}
        />
      ))}
    </li>
  );
}

/** The other Polyth servers this signed-in person joined, and joining one. */
export default function JoinedServers({ api, settingsTarget, t }: {
  api: ApiTransport;
  settingsTarget?: SettingsNavigationTarget;
  t: Translate;
}) {
  const inputId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  // Null while loading; "unavailable" hides the section.
  const [overview, setOverview] = useState<Overview | "unavailable" | null>(null);
  const [link, setLink] = useState("");
  const [flow, setFlow] = useState<Flow | null>(null);
  // A title says which action failed; none means the list did not load.
  const [error, setError] = useState<{ text: string; title?: string } | null>(null);
  const [joined, setJoined] = useState("");
  const [leaving, setLeaving] = useState("");
  // Bumped whenever the pairing on screen is abandoned: late answers are stale.
  const runRef = useRef(0);
  /** An attempt the person has not confirmed yet; leaving the page drops it. */
  const unconfirmedRef = useRef<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const next = await api.get<Partial<Overview>>(BASE);
      setOverview(Array.isArray(next.servers) && Array.isArray(next.spaces)
        ? { servers: next.servers, spaces: next.spaces }
        : "unavailable");
    } catch (cause) {
      if (cause instanceof ApiError && UNAVAILABLE.has(cause.status)) {
        setOverview("unavailable");
        return;
      }
      setOverview((previous) => previous ?? { servers: [], spaces: [] });
      setError({ text: errorText(cause) });
    }
  }, [api]);
  useEffect(() => { void reload(); }, [reload]);

  const cancelAttempt = useCallback(
    (attemptId: string) => api.post(`${BASE}/pair/cancel`, { attemptId }).catch(() => {}),
    [api],
  );

  useEffect(() => () => {
    runRef.current++;
    if (unconfirmedRef.current) void cancelAttempt(unconfirmedRef.current);
    unconfirmedRef.current = null;
  }, [cancelAttempt]);

  const ready = overview !== null && overview !== "unavailable";
  useEffect(() => {
    const target = settingsTarget;
    if (!ready || target?.sectionId !== "join" || handledTargets.has(target)) return;
    const input = formRef.current?.querySelector<HTMLInputElement>("input[name='pairing-link']");
    if (!input) return;
    handledTargets.add(target);
    // Read once: a person's later edits are not overwritten by a re-render.
    const prefill = joinPrefill(target.input);
    if (prefill) setLink(prefill);
    formRef.current?.closest("section")?.scrollIntoView?.({ block: "start" });
    input.focus({ preventScroll: true });
  }, [settingsTarget, ready]);

  const fail = (cause: unknown) => {
    unconfirmedRef.current = null;
    setFlow(null);
    setError({ text: errorText(cause), title: t("joinedServers.joinFailed") });
  };

  /** The host's Space switcher re-reads the list (apps/web/src/spaces.ts). */
  const spacesChanged = () => {
    if (typeof window !== "undefined" && typeof window.CustomEvent === "function") window.dispatchEvent(new window.CustomEvent("polyth:spaces-changed"));
  };

  const confirm = async (pending: Flow & { attemptId: string }) => {
    const run = runRef.current;
    const approving = pending.stage === "approve";
    // While the person approves elsewhere the attempt stays cancellable.
    if (!approving) unconfirmedRef.current = null;
    setFlow({ ...pending, stage: approving ? "approve" : "waiting" });
    try {
      const result = await api.post<{ server: JoinedServer; spaces: JoinedSpaceDto[] }>(
        `${BASE}/pair/confirm`,
        { attemptId: pending.attemptId },
      );
      // The other server may have approved just as the person gave up.
      if (run !== runRef.current) {
        await reload();
        return;
      }
      const id = result.server.connectionId;
      spacesChanged();
      setOverview((previous) => {
        const base = previous && previous !== "unavailable" ? previous : { servers: [], spaces: [] };
        return {
          servers: [...base.servers.filter((server) => server.connectionId !== id), result.server],
          spaces: [...base.spaces.filter((space) => space.connectionId !== id), ...result.spaces],
        };
      });
      setFlow(null);
      setLink("");
      setJoined(result.server.label);
    } catch (cause) {
      if (run !== runRef.current) return;
      // No decision yet: the server keeps the attempt, so ask again.
      if (approving && cause instanceof ApiError && cause.code === "authorization-pending") {
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (run === runRef.current) await confirm(pending);
        return;
      }
      fail(cause);
    }
  };

  const join = async () => {
    const input = link.trim();
    if (!input || flow) return;
    const run = ++runRef.current;
    setError(null);
    setJoined("");
    setFlow({ stage: "reading" });
    try {
      const preview = await api.post<Preview>(`${BASE}/pair/parse`, { input });
      if (run !== runRef.current) return;
      setFlow({ stage: "reading", preview });
      const begun = await api.post<Begun>(`${BASE}/pair/begin`, { input });
      if (run !== runRef.current) {
        await cancelAttempt(begun.attemptId);
        return;
      }
      if (begun.step === "approve-elsewhere") {
        const pending = {
          stage: "approve" as const,
          preview,
          attemptId: begun.attemptId,
          userCode: begun.detail?.userCode ?? "",
          ...(approvalPage(begun.detail?.verificationUrl) ? { verificationUrl: approvalPage(begun.detail?.verificationUrl)! } : {}),
        };
        unconfirmedRef.current = begun.attemptId;
        setFlow(pending);
        // Waits for the approval, and again while the server says "not yet".
        await confirm(pending);
        return;
      }
      // The transport says what the other server is (a fingerprint to compare)
      // and whether anybody is there to compare words with.
      const invitation = begun.detail?.invitation === "1";
      const words = invitation ? [] : (begun.detail?.words ?? "").split(" ").filter(Boolean);
      const fingerprint = begun.detail?.fingerprint ?? preview.fingerprint;
      const pending = {
        stage: "words" as const,
        preview: { ...preview, ...(fingerprint ? { fingerprint } : {}) },
        attemptId: begun.attemptId,
        words,
        invitation,
      };
      // Live pairing with no words has nothing to ask. An invitation always
      // gets one confirmation of the host, without words to compare.
      if (!invitation && words.length === 0) {
        await confirm(pending);
        return;
      }
      unconfirmedRef.current = begun.attemptId;
      setFlow(pending);
    } catch (cause) {
      if (run === runRef.current) fail(cause);
    }
  };

  const cancel = () => {
    runRef.current++;
    unconfirmedRef.current = null;
    if (flow?.attemptId) void cancelAttempt(flow.attemptId);
    setFlow(null);
  };

  const rename = async (connectionId: string, label: string) => {
    const { server } = await api.patch<{ server: JoinedServer }>(`${BASE}/${connectionId}`, { label });
    spacesChanged();
    setJoined("");
    setOverview((previous) => previous && previous !== "unavailable"
      ? { ...previous, servers: previous.servers.map((entry) => entry.connectionId === connectionId ? server : entry) }
      : previous);
  };

  const renameSpace = async (space: JoinedSpaceDto, label: string) => {
    const { space: saved } = await api.patch<{ space: JoinedSpaceDto }>(`${BASE}/${space.connectionId}/spaces/${space.id}`, { label });
    spacesChanged();
    setOverview((previous) => previous && previous !== "unavailable"
      ? { ...previous, spaces: previous.spaces.map((entry) => entry.id === saved.id ? saved : entry) }
      : previous);
  };

  const activeSpaceId = async (): Promise<string | null> => {
    try {
      const spaces = await api.get<{ activeSpaceId?: unknown }>("/api/spaces");
      return typeof spaces.activeSpaceId === "string" ? spaces.activeSpaceId : null;
    } catch {
      return null;
    }
  };

  const leave = async (server: JoinedServer, spaces: JoinedSpaceDto[]) => {
    if (!await confirmAlert(t("joinedServers.leaveConfirm", { server: server.label }), {
      title: t("joinedServers.leaveTitle", { server: server.label }),
      confirmLabel: t("joinedServers.leave"),
    })) return;
    setLeaving(server.connectionId);
    setError(null);
    setJoined("");
    try {
      const before = await activeSpaceId();
      await api.delete(`${BASE}/${server.connectionId}`);
      const wasThere = spaces.some((space) => space.id === before);
      const movedHome = wasThere && await activeSpaceId() !== before;
      spacesChanged();
      await reload();
      if (movedHome) {
        await confirmAlert(t("joinedServers.backBody", { server: server.label }), {
          title: t("joinedServers.backTitle"),
          confirmLabel: t("joinedServers.ok"),
          destructive: false,
        });
        // Everything on screen still belongs to the Space that is gone.
        location.reload();
      }
    } catch (cause) {
      setError({ text: errorText(cause), title: t("joinedServers.leaveFailed", { server: server.label }) });
    } finally {
      setLeaving("");
    }
  };

  if (!overview || overview === "unavailable") return null;
  const serverName = flow?.preview?.hostLabel ?? "";

  return (
    <>
      <Section title={t("joinedServers.title")} hint={t("joinedServers.hint")} itemId="joined-servers.join">
        {/* The servers joined first; joining one more below them. */}
        {overview.servers.length > 0 && (
          <ul className="pkg-joined-servers-devices">
            {overview.servers.map((server) => {
              const spaces = overview.spaces.filter((space) => space.connectionId === server.connectionId);
              return (
                <ServerRow
                  key={server.connectionId}
                  server={server}
                  spaces={spaces}
                  leaving={leaving === server.connectionId}
                  onRename={(label) => rename(server.connectionId, label)}
                  onRenameSpace={renameSpace}
                  onLeave={() => void leave(server, spaces)}
                  t={t}
                />
              );
            })}
          </ul>
        )}
        <form
          ref={formRef}
          className="pkg-joined-servers-join"
          onSubmit={(event) => {
            event.preventDefault();
            void join();
          }}
        >
          <label htmlFor={inputId}>{t("joinedServers.linkLabel")}</label>
          <div className="pkg-joined-servers-join-row">
            <TextInput
              id={inputId}
              name="pairing-link"
              value={link}
              placeholder={t("joinedServers.linkPlaceholder")}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(event) => {
                setLink(event.target.value);
                setError(null);
              }}
            />
            <Button variant="primary" type="submit" disabled={!link.trim() || flow !== null}>
              {t("joinedServers.join")}
            </Button>
          </div>
          <p className="pkg-joined-servers-meta">{t("joinedServers.linkHint")}</p>
        </form>
        {error && <ErrorState compact title={error.title} error={error.text} />}
        {joined && <p className="pkg-joined-servers-for-notice pkg-joined-servers-joined-done" role="status">{t("joinedServers.success", { server: joined })}</p>}
      </Section>

      {flow && (
        <Dialog
          title={serverName ? t("joinedServers.dialogTitle", { server: serverName }) : t("joinedServers.dialogTitleUnnamed")}
          size="sm"
          className="pkg-joined-servers-dialog"
          onClose={cancel}
          footer={(
            <>
              <Button onClick={cancel}>{t("joinedServers.cancel")}</Button>
              {flow.stage === "words" && flow.attemptId && (
                <Button variant="primary" onClick={() => void confirm({ ...flow, attemptId: flow.attemptId! })}>
                  {t(flow.invitation ? "joinedServers.join" : "joinedServers.wordsMatch")}
                </Button>
              )}
            </>
          )}
        >
          <div className="pkg-joined-servers-pair">
            {flow.words && flow.words.length > 0 && (
              <ol className="pkg-joined-servers-phrase">
                {flow.words.map((word, index) => <li key={`${index}-${word}`} dir="auto">{word}</li>)}
              </ol>
            )}
            {flow.stage === "words" && !flow.invitation && <p className="pkg-joined-servers-lead">{t("joinedServers.checkWords")}</p>}
            {flow.stage === "approve" && (
              <>
                <p className="pkg-joined-servers-lead">{t("joinedServers.approveLead", { server: serverName })}</p>
                <output className="pkg-joined-servers-user-code" dir="ltr" aria-label={t("joinedServers.userCode")}>{flow.userCode}</output>
                {flow.verificationUrl && (
                  <Button
                    variant="primary"
                    onClick={() => { window.open(flow.verificationUrl, "_blank", "noopener,noreferrer"); }}
                  >
                    {t("joinedServers.openServer", { server: serverName })}
                  </Button>
                )}
              </>
            )}
            {flow.stage !== "words" && (
              <div className="pkg-joined-servers-join-progress ui-meta" role="status">
                <Spinner />
                <span>
                  {flow.stage === "approve"
                    ? t("joinedServers.waitingForYou", { server: serverName })
                    : flow.stage === "waiting"
                    ? t("joinedServers.waiting", { server: serverName })
                    : t("joinedServers.connecting")}
                </span>
              </div>
            )}
            {flow.preview?.fingerprint && (
              <p className="pkg-joined-servers-meta pkg-joined-servers-join-fingerprint">
                {t("joinedServers.fingerprint", { fingerprint: flow.preview.fingerprint })}
              </p>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
