// The Add menu's Tools and Skills rows: what this chat's agent gets, switched
// per chat. The host draws the rows and the submenu frame; this file draws
// the summaries, the submenu content and the trigger's mark.
import { useEffect, useId, useState, type ReactNode } from "react";
import type { ComposerAddMenuPanelProps, ComposerAddMenuScope, WebPackageHost } from "@polyth/web-sdk";
import { CONTEXT_PACKAGE_ID, type ChatSourcesView } from "../src/types.ts";
import { refreshChatSources, saveChatSources, useChatSources } from "./chatSources.ts";
import { contextStrings, fill, ownerName, type ContextStrings } from "./strings.ts";

export type ChatSourcesKind = "tools" | "skills";

/** Answers younger than this are reused when the menu opens again. */
const FRESH_MS = 5_000;
/** The trigger's mark is checked once per chat and after every change. */
const MARK_MS = 60_000;

interface Row {
  id: string;
  name: string;
  detail: string;
  on: boolean;
  held: boolean;
  /** What Use now puts in the draft. */
  invoke?: string;
}

const rowsOf = (view: ChatSourcesView, kind: ChatSourcesKind, t: ContextStrings): Row[] => kind === "tools"
  ? view.tools.map((group) => ({
    id: group.owner,
    name: ownerName(group.owner, t),
    detail: group.tools.join(", "),
    on: group.on,
    held: group.heldBySpace,
  }))
  : view.skills.map((skill) => ({
    id: skill.id,
    name: skill.title,
    detail: skill.description ?? "",
    on: skill.on,
    held: skill.heldBySpace,
    // `/name` runs a managed skill; a package's skill is asked for by name.
    invoke: skill.slash ? `/${skill.name} ` : fill(t.chatUseSkillText, { name: skill.name }),
  }));

const offCount = (view: ChatSourcesView, kind: ChatSourcesKind): number =>
  (kind === "tools" ? view.tools : view.skills).filter((row) => !row.on && !row.heldBySpace).length;

const withRow = (view: ChatSourcesView, kind: ChatSourcesKind, id: string, on: boolean): ChatSourcesView => kind === "tools"
  ? { ...view, tools: view.tools.map((group) => group.owner === id ? { ...group, on } : group) }
  : { ...view, skills: view.skills.map((skill) => skill.id === id ? { ...skill, on } : skill) };

const allOn = (view: ChatSourcesView, kind: ChatSourcesKind): ChatSourcesView => kind === "tools"
  ? { ...view, tools: view.tools.map((group) => group.heldBySpace ? group : { ...group, on: true }) }
  : { ...view, skills: view.skills.map((skill) => skill.heldBySpace ? skill : { ...skill, on: true }) };

/** "2 off" while this chat keeps something out, else how many there are. */
export function ChatSourcesSummary({ host, kind, sessionId }: ComposerAddMenuScope & { host: WebPackageHost; kind: ChatSourcesKind }) {
  const t = contextStrings(host.ui.locale.get());
  const entry = useChatSources(sessionId);
  useEffect(() => {
    if (sessionId) void refreshChatSources(sessionId, FRESH_MS);
  }, [sessionId]);
  const view = entry?.view;
  if (!view) return null;
  const off = offCount(view, kind);
  if (off > 0) return <span className="pc-chat-off">{fill(t.chatOff, { count: off })}</span>;
  return <>{(kind === "tools" ? view.tools : view.skills).length}</>;
}

/** Marks the Add trigger while this chat keeps any tool or skill out. */
export function ChatSourcesMarker({ sessionId }: ComposerAddMenuScope) {
  const entry = useChatSources(sessionId);
  useEffect(() => {
    if (sessionId) void refreshChatSources(sessionId, MARK_MS);
  }, [sessionId]);
  const view = entry?.view;
  return view?.perChat && (offCount(view, "tools") > 0 || offCount(view, "skills") > 0) ? <span data-mark="chat-sources-off" /> : null;
}

export function ChatSourcesPanel({ host, kind, context, closeMenu }: ComposerAddMenuPanelProps & { host: WebPackageHost; kind: ChatSourcesKind }) {
  const t = contextStrings(host.ui.locale.get());
  const sessionId = context.sessionId;
  const entry = useChatSources(sessionId);
  const [query, setQuery] = useState("");
  const searchId = useId();
  const { Switch } = host.ui.components;
  useEffect(() => {
    if (sessionId) void refreshChatSources(sessionId, FRESH_MS);
  }, [sessionId]);

  const view = entry?.view;
  // A shared runtime would ignore a chat's switch: say so instead of pretending.
  const canEdit = (view?.canEdit ?? false) && (view?.perChat ?? false);
  const rows = view ? rowsOf(view, kind, t) : [];
  const needle = query.trim().toLocaleLowerCase();
  const shown = needle
    ? rows.filter((row) => `${row.name} ${row.detail}`.toLocaleLowerCase().includes(needle))
    : rows;

  const save = (next: ChatSourcesView) => {
    if (!sessionId) return;
    saveChatSources(sessionId, next).catch(() => context.error(t.chatSaveFailed));
  };
  const useNow = (text: string) => {
    context.insertText(text);
    closeMenu();
  };

  let body: ReactNode;
  if (!view) {
    body = <p className="pc-chat-note">{entry?.failed ? t.chatLoadFailed : t.chatLoading}</p>;
  } else if (rows.length === 0) {
    body = <p className="pc-chat-note">{kind === "tools" ? t.chatNoTools : t.chatNoSkills}</p>;
  } else if (shown.length === 0) {
    body = <p className="pc-chat-note">{t.chatNoMatch}</p>;
  } else {
    body = (
      <ul className="pc-chat-list">
        {shown.map((row) => (
          <li key={row.id} className="pc-chat-row" data-off={row.on ? undefined : "true"}>
            <span className="pc-chat-text">
              <span className="pc-chat-name">{row.name}</span>
              {(row.held || row.detail) && (
                <span className="pc-chat-detail" title={row.held ? undefined : row.detail}>
                  {row.held ? t.chatHeld : row.detail}
                </span>
              )}
            </span>
            {row.invoke && row.on && (
              <button
                type="button"
                className="pc-chat-use"
                aria-label={fill(t.chatUseNamed, { name: row.name })}
                onClick={() => useNow(row.invoke!)}
              >
                {t.chatUseNow}
              </button>
            )}
            {Switch ? (
              <Switch
                checked={row.on}
                disabled={!canEdit || row.held}
                label={row.name}
                onChange={(on) => save(withRow(view, kind, row.id, on))}
              />
            ) : (
              <input
                type="checkbox"
                role="switch"
                checked={row.on}
                disabled={!canEdit || row.held}
                aria-label={row.name}
                onChange={(event) => save(withRow(view, kind, row.id, event.currentTarget.checked))}
              />
            )}
          </li>
        ))}
      </ul>
    );
  }

  const someOff = view ? offCount(view, kind) > 0 : false;
  return (
    <div className="pc-chat">
      {view && !view.perChat && <p className="pc-chat-note pc-chat-shared">{t.chatShared}</p>}
      {rows.length > 6 && (
        <>
          <label htmlFor={searchId} className="pc-chat-visually-hidden">
            {kind === "tools" ? t.chatSearchTools : t.chatSearchSkills}
          </label>
          <input
            id={searchId}
            type="search"
            className="pc-chat-search"
            placeholder={kind === "tools" ? t.chatSearchTools : t.chatSearchSkills}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </>
      )}
      {body}
      <div className="pc-chat-foot">
        <span className="pc-chat-scope">{view && !view.canEdit ? t.chatReadOnly : t.chatOnlyHere}</span>
        {someOff && canEdit && view && (
          <button type="button" className="pc-chat-link" onClick={() => save(allOn(view, kind))}>{t.chatAllOn}</button>
        )}
        <button
          type="button"
          className="pc-chat-link"
          onClick={() => {
            closeMenu();
            host.navigation.openSettingsPage(kind === "tools" ? CONTEXT_PACKAGE_ID : "skills");
          }}
        >
          {t.chatManage}
        </button>
      </div>
    </div>
  );
}
