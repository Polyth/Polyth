import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { DEFAULT_SECURE_SAFE_APPROVAL, type SecureSafeEntryDto, type SecureSafeEntryView, type SecureSafePartition } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { isImeComposing } from "@polyth/web-sdk";
import { confirmAlert } from "../../../apps/web/src/alerts.ts";
import { announce } from "../../../apps/web/src/components/a11y/announce.ts";
import { EmptyState, ErrorState, HighlightedText, ItemList, ItemRow, PageHead, Section } from "../../../apps/web/src/components/settings/parts.tsx";
import { AddIcon, Badge, Button, Checkbox, CloseIcon, Icon, IconButton, KeyIcon, LockIcon, SearchIcon, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { formatNumber, tr } from "../../../apps/web/src/i18n/index.ts";
import CredentialForm, { approvalLabel, approvalOf, draftOf, isChanged, type CredentialDraft, type CredentialFailure } from "./CredentialForm.tsx";
import { vaultApi, type VaultAccess, type VaultPatch } from "./vaultApi.ts";

type Lists = Record<SecureSafePartition, SecureSafeEntryView[]>;

/** A shorter list is read faster than it is searched. */
const SEARCH_FROM = 8;

const NONE: ReadonlySet<string> = new Set();

/** Copy of a move, by where it goes. */
const MOVE = {
  space: {
    action: "settings.securesafepage.moveToSpace",
    count: "settings.securesafepage.moveToSpaceCount",
    title: "settings.securesafepage.moveToSpaceTitle",
    body: "settings.securesafepage.moveToSpaceBody",
    done: "settings.securesafepage.movedToSpace",
  },
  personal: {
    action: "settings.securesafepage.moveToYours",
    count: "settings.securesafepage.moveToYoursCount",
    title: "settings.securesafepage.moveToYoursTitle",
    body: "settings.securesafepage.moveToYoursBody",
    done: "settings.securesafepage.movedToYours",
  },
} as const;

const elsewhere = (partition: SecureSafePartition): SecureSafePartition => partition === "personal" ? "space" : "personal";

const update = (at: SecureSafePartition, id: string, patch: VaultPatch): Promise<SecureSafeEntryDto> =>
  at === "personal" ? vaultApi.updatePersonal(id, patch) : api.updateSecureSafe(id, patch);

/** Every word of the search has to be in the name, short name or purpose. */
const matches = (entry: SecureSafeEntryDto, query: string): boolean => {
  const text = `${entry.label}\n${entry.handle}\n${entry.purpose}`.toLocaleLowerCase();
  return query.toLocaleLowerCase().split(/\s+/).every((word) => text.includes(word));
};

// Agents find a key by its short name in this form, so two that differ only in
// case or punctuation are one name to them (the server's `secureSafeEnvRef`).
const agentName = (entry: SecureSafeEntryDto): string => entry.handle.toUpperCase().replace(/[^A-Z0-9]/g, "_");

/** What to know about an entry before using it; the one to act on comes first. */
const noticeOf = (entry: SecureSafeEntryView, standsAside: boolean) => (entry.valueTooShort || standsAside) && (
  <>
    {entry.valueTooShort && <span className="credential-vault-short">{tr("settings.securesafepage.replaceShortValue")}</span>}
    {standsAside && tr("settings.securesafepage.yoursIsUsed")}
  </>
);

const isTaken = (cause: unknown): boolean => (cause as { code?: string } | null)?.code === "conflict";

const takenText = (at: SecureSafePartition, handle: string): string =>
  tr(at === "space" ? "settings.securesafepage.handleTakenHere" : "settings.securesafepage.handleTakenByYou", { handle });

export default function CredentialVaultPage() {
  const [lists, setLists] = useState<Lists>({ personal: [], space: [] });
  const [access, setAccess] = useState<VaultAccess>({ canManageSpace: false, personal: false });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<CredentialDraft | null>(null);
  const [failure, setFailure] = useState<CredentialFailure | null>(null);
  const [valueLost, setValueLost] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The list whose entries are being picked for a move. */
  const [selecting, setSelecting] = useState<SecureSafePartition | null>(null);
  const [selected, setSelected] = useState(NONE);
  const [moveErrors, setMoveErrors] = useState<ReadonlyMap<string, string>>(new Map());
  /** Entries just saved or moved, marked where they are now. */
  const [landed, setLanded] = useState(NONE);
  /** The element that takes view and focus with the change that sets it. */
  const [focusNext, setFocusNext] = useState<{ id: string } | null>(null);
  const uid = useId();
  const panel = useRef<HTMLDivElement>(null);
  const panelTitle = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);

  const addId = `${uid}-add`;
  const rowId = (entryId: string) => `${uid}-row-${entryId}`;
  const moveId = (partition: SecureSafePartition) => `${uid}-move-${partition}`;
  const total = lists.personal.length + lists.space.length;
  // Nothing to add to when a member has no personal partition (no signed-in
  // person) and may not change the Space's.
  const canAdd = access.personal || access.canManageSpace;

  const refresh = async () => {
    setLoading(true);
    try {
      // Older servers have no access route: they only know Space entries.
      const allowed: VaultAccess = await vaultApi.access().catch(() => ({ canManageSpace: true, personal: false }));
      const [space, personal] = await Promise.all([
        api.listSecureSafe(),
        allowed.personal ? vaultApi.listPersonal() : Promise.resolve([]),
      ]);
      setAccess(allowed);
      setLists({ personal, space });
      setLoadError("");
    } catch {
      setLoadError(tr("settings.securesafepage.loadFailed"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void refresh(); }, []);

  // The form opens in the row's place: bring all of it into view and move
  // focus there.
  const opened = draft && (draft.entry?.id ?? "new");
  useLayoutEffect(() => {
    if (!opened || !panel.current || !panelTitle.current) return;
    panel.current.scrollIntoView?.({ block: "nearest" });
    // A form taller than the pane shows its start.
    panelTitle.current.scrollIntoView?.({ block: "nearest" });
    // On touch a focused field would raise the keyboard over the form.
    const touch = window.matchMedia?.("(pointer: coarse)").matches === true;
    const field = touch ? null : panel.current.querySelector("input");
    (field ?? panelTitle.current).focus({ preventScroll: true });
  }, [opened]);

  // Once the form closes or entries move, view and focus go to their row.
  useLayoutEffect(() => {
    const next = focusNext && document.getElementById(focusNext.id);
    if (!next) return;
    next.scrollIntoView?.({ block: "nearest" });
    (next.matches("button") ? next : next.querySelector<HTMLElement>("button, input"))?.focus({ preventScroll: true });
  }, [focusNext]);

  const land = (entries: SecureSafeEntryDto[]) => {
    setLanded(new Set(entries.map((entry) => entry.id)));
    setQuery((current) => entries.every((entry) => matches(entry, current)) ? current : "");
    setFocusNext({ id: rowId(entries[0]!.id) });
  };

  const endSelection = () => {
    setSelecting(null);
    setSelected(NONE);
    setMoveErrors(new Map());
  };

  const closeForm = () => {
    setDraft(null);
    setFailure(null);
    setValueLost(false);
  };

  /** Rows are large targets, so a stray click must not drop typed text. */
  const mayLeaveForm = async () => !draft || !isChanged(draft) || confirmAlert(
    tr("settings.securesafepage.discardBody"),
    { title: tr("settings.securesafepage.discardTitle"), confirmLabel: tr("common.discard") },
  );

  const open = async (entry: SecureSafeEntryView | null, partition: SecureSafePartition) => {
    if (busy || !await mayLeaveForm()) return;
    endSelection();
    closeForm();
    setDraft(draftOf(entry, partition));
  };

  const cancel = () => {
    setFocusNext({ id: draft?.entry ? rowId(draft.entry.id) : addId });
    closeForm();
  };

  const change = (patch: Partial<CredentialDraft>) => {
    setDraft((current) => current && { ...current, ...patch });
    if (patch.handle !== undefined || patch.partition) setFailure(null);
    if (patch.value) setValueLost(false);
  };

  const save = async () => {
    if (!draft) return;
    const { entry, from, partition, approval, value } = draft;
    const handle = draft.handle.trim();
    const label = draft.label.trim();
    const purpose = draft.purpose.trim();
    // The typed value leaves the page as soon as it is sent.
    change({ value: "" });
    setBusy(true);
    setFailure(null);
    try {
      const saved = entry
        ? await update(from, entry.id, {
          handle,
          label,
          purpose,
          ...(approval !== approvalOf(entry) ? { approval } : {}),
          ...(partition !== from ? { partition } : {}),
          ...(value ? { value } : {}),
        })
        : await (partition === "personal" ? vaultApi.savePersonal : api.saveSecureSafe)({
          handle,
          label,
          ...(purpose ? { purpose } : {}),
          approval,
          value,
        });
      // The row comes back with its saved text, so reload before the form closes.
      await refresh();
      if (entry && partition !== from) announce(tr(MOVE[partition].done, { count: formatNumber(1) }));
      closeForm();
      land([saved]);
    } catch (cause) {
      if (value) setValueLost(true);
      if (isTaken(cause)) {
        // For example a chat request saved it meanwhile: show that entry too.
        setFailure({ message: takenText(partition, handle), onHandle: true });
        void refresh();
      } else {
        setFailure({ message: tr("settings.securesafepage.saveFailed") });
      }
    } finally {
      setBusy(false);
    }
  };

  const remove = async (entry: SecureSafeEntryDto, partition: SecureSafePartition) => {
    if (!await confirmAlert(tr("settings.securesafepage.deleteTheSecureSafeHandleValue", { handle: entry.handle }), { title: tr("settings.securesafepage.deleteSecureSafeHandle"), confirmLabel: tr("common.delete") })) return;
    setBusy(true);
    setFailure(null);
    try {
      await (partition === "personal" ? vaultApi.deletePersonal : api.deleteSecureSafe)(entry.id);
      const at = lists[partition].findIndex((item) => item.id === entry.id);
      const neighbour = lists[partition][at + 1] ?? lists[partition][at - 1];
      setLists((current) => ({ ...current, [partition]: current[partition].filter((item) => item.id !== entry.id) }));
      setFocusNext({ id: neighbour ? rowId(neighbour.id) : addId });
      closeForm();
    } catch {
      setFailure({ message: tr("settings.securesafepage.deleteFailed") });
    } finally {
      setBusy(false);
    }
  };

  const toggleSelecting = async (partition: SecureSafePartition) => {
    if (selecting === partition) {
      endSelection();
      return;
    }
    if (busy || !await mayLeaveForm()) return;
    closeForm();
    endSelection();
    setSelecting(partition);
  };

  const cancelSelecting = () => {
    // The controls in use leave with the picking: focus returns to what began
    // it, without scrolling away from the rows.
    if (selecting) document.getElementById(moveId(selecting))?.focus({ preventScroll: true });
    endSelection();
  };

  // The first Escape undoes one step on this page, the next closes Settings. It
  // is taken on the way down: the Settings window listens below React's root.
  const onEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || isImeComposing(event)) return;
    const undo = query && event.target === search.current
      ? () => setQuery("")
      : draft
        ? () => void mayLeaveForm().then((leave) => { if (leave) cancel(); })
        : selecting && cancelSelecting;
    if (!undo) return;
    event.preventDefault();
    event.stopPropagation();
    if (!busy) undo();
  };

  const moveSelected = async (from: SecureSafePartition) => {
    const to = elsewhere(from);
    const entries = lists[from].filter((entry) => selected.has(entry.id));
    if (!await confirmAlert(tr(MOVE[to].body), { title: tr(MOVE[to].title), confirmLabel: tr("settings.securesafepage.move"), destructive: false })) return;
    setBusy(true);
    const moved: SecureSafeEntryDto[] = [];
    const errors = new Map<string, string>();
    for (const entry of entries) {
      try {
        moved.push(await update(from, entry.id, { partition: to }));
      } catch (cause) {
        errors.set(entry.id, isTaken(cause) ? takenText(to, entry.handle) : tr("settings.securesafepage.moveFailed"));
      }
    }
    await refresh();
    setBusy(false);
    if (errors.size > 0) {
      // What could not move stays picked, with the reason on its row.
      setSelected(new Set(errors.keys()));
      setMoveErrors(errors);
      setFocusNext({ id: rowId([...errors.keys()][0]!) });
    } else {
      endSelection();
    }
    if (moved.length > 0) {
      announce(tr(MOVE[to].done, { count: formatNumber(moved.length) }));
      if (errors.size === 0) land(moved);
    }
  };

  const isOpen = (entry: SecureSafeEntryDto, partition: SecureSafePartition) =>
    draft?.entry?.id === entry.id && draft.from === partition;
  // False while adding, and once the open entry was deleted elsewhere: its form
  // then stands above the lists, with everything typed into it.
  const opensInPlace = (["personal", "space"] as const).some((partition) => lists[partition].some((entry) => isOpen(entry, partition)));

  const formPanel = (Heading: "h3" | "h4") => draft && (
    <div ref={panel} className="credential-vault-panel" role="group" aria-labelledby={`${uid}-panel-title`}>
      <Heading ref={panelTitle} className="settings-section-title" id={`${uid}-panel-title`} tabIndex={-1}>
        {draft.entry ? tr("settings.securesafepage.editCredential", { label: draft.entry.label }) : tr("settings.securesafepage.addCredential")}
      </Heading>
      <CredentialForm
        draft={draft}
        canChooseScope={draft.entry ? access.canMove === true : access.personal && access.canManageSpace}
        busy={busy}
        failure={failure}
        valueLost={valueLost}
        onChange={change}
        onSubmit={() => void save()}
        onCancel={cancel}
        {...(draft.entry ? { onDelete: () => void remove(draft.entry!, draft.from) } : {})}
      />
    </div>
  );

  const yours = new Set(lists.personal.map(agentName));

  const section = (partition: SecureSafePartition) => {
    const all = lists[partition];
    // The open form and picked rows stay whatever is searched for.
    const shown = all.filter((entry) => matches(entry, query) || selected.has(entry.id) || isOpen(entry, partition));
    if (query && shown.length === 0) return null;
    const title = tr(partition === "personal"
      ? "settings.securesafepage.yourCredentials"
      : access.personal ? "settings.securesafepage.spaceCredentials" : "settings.securesafepage.savedHandles");
    const editable = partition === "personal" || access.canManageSpace;
    const picking = selecting === partition;
    const move = MOVE[elsewhere(partition)];
    return (
      <Section
        title={<>{title} <span className="credential-vault-count">{formatNumber(all.length)}</span></>}
        hint={partition === "personal"
          ? tr("settings.securesafepage.yourCredentialsHint")
          : access.personal && tr("settings.securesafepage.spaceCredentialsHint")}
        itemId={partition === "personal" ? "credential-vault.personal" : "credential-vault.entries"}
        action={access.canMove && all.length > 1 && (
          <Button id={moveId(partition)} size="sm" variant="quiet" aria-pressed={picking} disabled={busy} onClick={() => void toggleSelecting(partition)}>{tr(move.action)}</Button>
        )}
      >
        {shown.length === 0
          ? <EmptyState compact icon="key" title={tr(partition === "personal" ? "settings.securesafepage.noPersonalHandles" : "settings.securesafepage.noSavedHandles")} />
          : (
            <ItemList label={title}>
              {shown.map((entry) => isOpen(entry, partition)
                ? <div key={entry.id} className="credential-vault-open" role="listitem">{formPanel("h4")}</div>
                : (
                  <ItemRow
                    key={entry.id}
                    id={rowId(entry.id)}
                    {...(landed.has(entry.id) ? { className: "flash", onAnimationEnd: () => setLanded(NONE) } : {})}
                    icon={<Icon icon={entry.kind === "password" ? LockIcon : KeyIcon} />}
                    title={entry.label}
                    meta={<>
                      <span className="credential-vault-handle mono"><HighlightedText text={entry.handle} query={query} /></span>
                      {approvalOf(entry) !== DEFAULT_SECURE_SAFE_APPROVAL && <Badge>{approvalLabel(approvalOf(entry))}</Badge>}
                    </>}
                    description={entry.purpose}
                    highlight={query}
                    error={moveErrors.get(entry.id)}
                    notice={noticeOf(entry, partition === "space" && yours.has(agentName(entry)))}
                    {...(picking
                      ? {
                        selection: {
                          checked: selected.has(entry.id),
                          label: tr("settings.securesafepage.selectCredential", { label: entry.label }),
                          onChange: (checked: boolean) => setSelected((current) => {
                            const next = new Set(current);
                            if (checked) next.add(entry.id); else next.delete(entry.id);
                            return next;
                          }),
                        },
                      }
                      : editable
                        ? { openLabel: tr("settings.securesafepage.editCredential", { label: entry.label }), onOpen: () => void open(entry, partition) }
                        : {})}
                  />
                ))}
            </ItemList>
          )}
        {picking && (
          <div className="credential-vault-bulkbar" role="group" aria-label={tr(move.action)}>
            <Checkbox
              checked={shown.length > 0 && shown.every((entry) => selected.has(entry.id))}
              disabled={busy}
              onChange={(checked) => setSelected(checked ? new Set(shown.map((entry) => entry.id)) : NONE)}
              label={tr("settings.securesafepage.selectAll", { count: formatNumber(shown.length) })}
            />
            <div className="credential-vault-bulk-actions">
              <Button size="sm" variant="ghost" disabled={busy} onClick={cancelSelecting}>{tr("common.cancel")}</Button>
              <Button size="sm" variant="primary" busy={busy} disabled={selected.size === 0} onClick={() => void moveSelected(partition)}>
                {tr(move.count, { count: formatNumber(selected.size) })}
              </Button>
            </div>
          </div>
        )}
      </Section>
    );
  };

  const personalSection = access.personal && section("personal");
  const spaceSection = section("space");

  return (
    <div className="pkg-credential-vault" onKeyDownCapture={onEscape}>
      <PageHead
        title={tr("settings.securesafepage.secureSafe")}
        blurb={tr("settings.securesafepage.storeCredentialsBehindReusableHandlesValuesAre")}
      />
      {loading && total === 0 && <EmptyState compact busy title={tr("settings.securesafepage.loadingHandles")} />}
      {!loading && loadError && <ErrorState compact error={loadError} onRetry={() => void refresh()} />}
      {total > 0 && (canAdd || total >= SEARCH_FROM) && (
        <div className="credential-vault-bar">
          {total >= SEARCH_FROM && (
            <div className="credential-vault-search" role="search">
              <Icon icon={SearchIcon} size="sm" />
              <TextInput
                ref={search}
                uiSize="sm"
                type="search"
                aria-label={tr("settings.securesafepage.search")}
                placeholder={tr("settings.securesafepage.search")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              {query && <IconButton icon={CloseIcon} size="sm" label={tr("settings.securesafepage.clearSearch")} onClick={() => { setQuery(""); search.current?.focus(); }} />}
            </div>
          )}
          {canAdd && (
            <Button id={addId} size="sm" iconStart={AddIcon} disabled={busy || (draft !== null && !draft.entry)} onClick={() => void open(null, access.personal ? "personal" : "space")}>
              {tr("settings.securesafepage.addCredential")}
            </Button>
          )}
        </div>
      )}
      {draft && !opensInPlace && formPanel("h3")}
      {total === 0 && !loading && !loadError && !draft && (
        <EmptyState
          icon="key"
          title={tr("settings.securesafepage.noSavedHandles")}
          {...(canAdd ? {
            body: tr("settings.securesafepage.emptyBody"),
            action: { label: tr("settings.securesafepage.addCredential"), onClick: () => void open(null, access.personal ? "personal" : "space") },
          } : {})}
        />
      )}
      {total > 0 && personalSection}
      {total > 0 && spaceSection}
      {total > 0 && query && !personalSection && !spaceSection && (
        <EmptyState
          compact
          icon="search"
          title={tr("settings.securesafepage.noMatch", { query: query.trim() })}
          action={{ label: tr("settings.securesafepage.clearSearch"), onClick: () => { setQuery(""); search.current?.focus(); } }}
        />
      )}
    </div>
  );
}
