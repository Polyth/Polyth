import { useCallback, useEffect, useMemo, useState } from "react";
import type { HarnessAccountsRef } from "@polyth/contracts";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import { invalidateRuntimeCatalogs, readHarnessSnapshots } from "@polyth/models/runtime-catalog";
import { AddIcon, ArrowDownIcon, ArrowUpIcon, Badge, Button, CheckIcon, confirmAlert, DeleteIcon, Dialog, EditIcon, IconButton, KeyIcon, Menu, MoreIcon, Notice, SharedIcon, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { CheckGroup, EmptyState, Section, Seg } from "../../../apps/web/src/components/settings/parts.tsx";
import { NO_RELAY, useRelayKit, type RelayKit } from "./relaySeam.ts";
import { usePickerVisibility } from "./pickerVisibility.ts";
import { useHarnessSignIn, useSetupProjectId } from "./HarnessSignIn.tsx";
import { hostTranslate } from "./englishTranslate.ts";
import { signInExpiryNote } from "./presentation.ts";
import { accountRole, relayRowOrder } from "./relayModel.ts";
import {
  accessBody,
  accessDraftFrom,
  accessProblem,
  accessSummary,
  groupAccounts,
  nextAccountName,
  rowUsable,
  type AccessDraft,
  type AccountList,
  type AccountRow,
  type AccountsTranslate,
  type Named,
} from "./accountsModel.ts";

const api = createApiTransport();

const stateLabel = (row: AccountRow, t: AccountsTranslate) => row.status.unavailable === "broken" ? t("state.broken")
  : row.status.unavailable === "not-installed" ? t("state.notInstalled")
  : row.status.loggedIn === true ? t("state.signedIn") : row.status.loggedIn === false ? t("state.signedOut") : t("state.unverified");

/** People and Spaces an access editor can name. Best-effort: a failed list
 *  keeps saved ids editable under a neutral label. */
function useAccessChoices(enabled: boolean): { people: Named[]; spaces: Named[] } {
  const [people, setPeople] = useState<Named[]>([]);
  const [spaces, setSpaces] = useState<Named[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void api.get<{ accounts?: Array<{ id: string; name?: string; displayName?: string; status?: string }> }>("/api/auth/accounts").then((body) => {
      if (!live) return;
      setPeople((body.accounts ?? [])
        .filter((account) => account.status !== "disabled" && account.status !== "offboarding")
        .map((account) => ({ id: account.id, name: account.name ?? account.displayName ?? account.id })));
    }, () => {});
    void api.get<{ spaces?: Array<{ id: string; name: string }> }>("/api/spaces").then((body) => {
      if (live) setSpaces((body.spaces ?? []).map((space) => ({ id: space.id, name: space.name })));
    }, () => {});
    return () => { live = false; };
  }, [enabled]);
  return { people, spaces };
}

/** Every native login of one harness family in one list. Each account is its
 *  own harness (picker, harness list); sign-in runs the native CLI in a
 *  terminal, like the harness setup action. Once the person may use two or
 *  more, each row also says whether Relay rotates through it and whether the
 *  picker shows it, and a Relay card above the list sums that up. */
const useNoRelay = () => NO_RELAY;

/** Remounts when a rotating package arrives or leaves, so the list below may
 *  call that package's hook unconditionally. */
export default function HarnessAccounts(props: { host: WebPackageHost; accounts: HarnessAccountsRef; projectId?: string | null }) {
  const kit = useRelayKit();
  return <AccountList key={kit ? "relay" : "plain"} {...props} kit={kit} />;
}

function AccountList({ host, accounts, projectId, kit }: { host: WebPackageHost; accounts: HarnessAccountsRef; projectId?: string | null; kit: RelayKit | undefined }) {
  const t: AccountsTranslate = useCallback((key, values) => host.ui.locale.translate(`harnessruntime.accounts.${key}`, values), [host]);
  const [list, setList] = useState<AccountList>();
  const [busy, setBusy] = useState("");
  const [failure, setFailure] = useState("");
  const [newName, setNewName] = useState("");
  const [newPrivate, setNewPrivate] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string }>();
  const [editingAccess, setEditingAccess] = useState<AccountRow>();
  // Bumped when what the roster lists may have changed.
  const [revision, setRevision] = useState(0);
  const base = accounts.endpoint;
  const choices = useAccessChoices(Boolean(list?.accounts.some((row) => row.accessEditable)));

  const load = useCallback(async () => {
    try {
      setList(await api.get<AccountList>(base));
    } catch (cause) {
      setFailure(host.errors.friendly(t("action.load"), cause));
    }
  }, [host, base, t]);
  useEffect(() => {
    void load();
    // Returning from a sign-in terminal is the moment the status changes.
    const focus = () => { void load(); };
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [load]);

  // The Relay and every account are harnesses: refresh the catalogs (harness
  // list, picker) after a change, and the roster the picker switches send.
  const refreshCatalogs = useCallback(async () => {
    await readHarnessSnapshots({ projectId, force: true }).catch(() => {});
    invalidateRuntimeCatalogs();
    setRevision((value) => value + 1);
  }, [projectId]);
  const relay = (kit?.useRelay ?? useNoRelay)({ host, family: accounts.family, onChanged: () => { void refreshCatalogs(); } });
  const picker = usePickerVisibility({ host, projectId, enabled: relay.available, revision, label: t("action.picker") });

  const run = async (key: string, label: string, action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(key);
    setFailure("");
    try {
      await action();
      await Promise.all([load(), relay.reload()]);
      // A new, renamed or removed account is reflected everywhere.
      await refreshCatalogs();
      return true;
    } catch (cause) {
      setFailure(host.errors.friendly(label, cause));
      return false;
    } finally {
      setBusy("");
    }
  };

  const openProjectId = useSetupProjectId(host);
  const guide = useHarnessSignIn({ host, projectId: projectId ?? openProjectId });
  const signIn = (row: AccountRow) => {
    if (!row.signInCommand || !list) return;
    const label = row.name ? `${list.label} · ${row.name}` : list.label;
    guide.start({ harnessId: row.harnessId, harnessName: label, command: row.signInCommand, kind: row.status.loggedIn === true ? "sign-in-again" : "sign-in" });
  };

  if (!list) return <div className="pkg-harnesses-accounts" aria-busy="true">{failure ? <Notice tone="error" role="alert">{failure}</Notice> : <EmptyState compact busy title={t("checking")} />}</div>;

  const remove = async (row: AccountRow, label: string) => {
    if (!await confirmAlert(t("removeBody"), { title: t("removeTitle", { name: label }), confirmLabel: t("remove") })) return;
    void run(`remove:${row.id}`, t("action.remove"), () => api.delete(`${base}/${row.id}`));
  };
  const nameOf = (row: Pick<AccountRow, "name">) => row.name || t("defaultName");
  const groups = groupAccounts(list.accounts);
  // Yours and shared ones in one list; other people's private logins (the
  // server owner sees them) can't be yours to use, so they stay apart.
  const own = relayRowOrder(list.accounts.filter((row) => !row.private || row.mine), relay.rows, relay.manual && relay.available);
  const switching = relay.saving || Boolean(picker.saving) || Boolean(busy);

  const renderRow = (row: AccountRow, withUse: boolean) => {
    const label = nameOf(row);
    const usable = rowUsable(row);
    const plan = row.status.plan ? t("plan", { plan: `${row.status.plan.charAt(0).toUpperCase()}${row.status.plan.slice(1)}` }) : "";
    const scope = row.private ? t("scope.mineTag") : row.accessEditable ? "" : t("scope.sharedTag");
    // One span, so a wrapped line never starts with "·".
    const detail = [row.status.email, plan, scope].filter(Boolean).join(" · ");
    // A login within 10 days of its sign-in end says so, and its sign-in
    // button becomes the main action.
    const expiry = usable && row.status.loggedIn === true ? signInExpiryNote(row.status.expiresAt, hostTranslate(host.ui.locale.translate), host.ui.locale.get()) : undefined;
    const renew = expiry !== undefined && expiry.level !== "none";
    // An account the caller can't use keeps a neutral dot: its sign-in isn't theirs to fix.
    // A CLI that is missing or does not start: signing in cannot help.
    const unavailable = row.status.unavailable;
    const state = !usable ? "off" : unavailable === "broken" ? "offline" : unavailable ? "not-installed" : row.status.loggedIn === true ? "ready" : row.status.loggedIn === false ? "auth-required" : "unknown";
    const canEdit = row.removable && list.manageable;
    // Relay and picker switches: only once Relay has something to rotate,
    // and only for an account this person may run.
    const member = withUse && relay.available && usable ? relay.member(row.harnessId) : undefined;
    const included = member?.included === true;
    const shown = member ? picker.shown(row.harnessId) : undefined;
    const role = member && shown !== undefined ? accountRole(included, shown) : undefined;
    const movable = included && relay.manual && relay.rows.filter((candidate) => candidate.included).length > 1;
    return <li
      key={row.id}
      className="pkg-harnesses-accounts-row"
      data-testid="account-row"
      data-usable={usable ? undefined : "false"}
      data-state={row.status.loggedIn === true ? "signed-in" : row.status.loggedIn === false ? "signed-out" : "unknown"}
      data-relay={member ? (included ? "in" : "out") : undefined}
      data-role={role}
      {...(member ? relay.dropTarget(row.harnessId) : {})}
    >
      {withUse && relay.available && relay.manual && relay.lead(row.harnessId, label, switching)}
      {renaming?.id === row.id
        ? <form className="pkg-harnesses-accounts-rename" onSubmit={(event) => { event.preventDefault(); void run(`rename:${row.id}`, t("action.rename"), () => api.patch(`${base}/${row.id}`, { name: renaming.name })).then((ok) => { if (ok) setRenaming(undefined); }); }}>
            <TextInput uiSize="sm" aria-label={t("renameAria", { name: label })} value={renaming.name} maxLength={60} autoFocus onChange={(event) => setRenaming({ id: row.id, name: event.target.value })} />
            <Button size="sm" variant="ghost" onClick={() => setRenaming(undefined)}>{t("cancel")}</Button>
            <Button size="sm" type="submit" busy={busy === `rename:${row.id}`} disabled={!renaming.name.trim()}>{t("save")}</Button>
          </form>
        : <span className="pkg-harnesses-accounts-name">
            <span className="pkg-harnesses-accounts-title">
              <strong>{label}</strong>
              {member && kit && <kit.RelayBadge relay={relay} harnessId={row.harnessId} />}
              {role && <Badge className="pkg-harnesses-accounts-role">{t(`role.${role}`)}</Badge>}
            </span>
            <small>
              <span className="pkg-harnesses-status ui-meta" data-state={state}>{usable ? stateLabel(row, t) : t("state.unavailable")}</span>
              {detail && <span>{detail}</span>}
              {renew && <span className="pkg-harnesses-expiry" data-level={expiry.level} title={expiry.date}>{expiry.text}</span>}
            </small>
            {row.accessEditable && <small className="pkg-harnesses-accounts-access">{t("accessLine", { summary: accessSummary(row, choices.people, choices.spaces, t) })}</small>}
            {member && kit && <kit.RelayReading relay={relay} harnessId={row.harnessId} locale={host.ui.locale.get()} />}
          </span>}
      {renaming?.id !== row.id && <span className="pkg-harnesses-accounts-actions">
        {member && <span className="pkg-harnesses-accounts-use" role="group" aria-label={t("useGroup", { name: label })}>
          <Button
            size="sm"
            className="pkg-harnesses-use-chip"
            data-testid="relay-switch"
            aria-pressed={included}
            aria-label={t("relayAria", { name: label })}
            iconStart={included ? CheckIcon : AddIcon}
            busy={relay.pending === row.harnessId}
            // Not `disabled`: every pressed chip would flash gray on each save.
            aria-disabled={switching || undefined}
            onClick={() => { if (!switching) relay.include(row.harnessId, !included); }}
          >{t("relayChip")}</Button>
          {picker.editable && shown !== undefined && <Button
            size="sm"
            className="pkg-harnesses-use-chip"
            data-testid="picker-switch"
            aria-pressed={shown}
            aria-label={t("pickerAria", { name: label })}
            iconStart={shown ? CheckIcon : AddIcon}
            busy={picker.saving === row.harnessId}
            aria-disabled={switching || undefined}
            onClick={() => { if (!switching) picker.set(row.harnessId, !shown); }}
          >{t("picker")}</Button>}
        </span>}
        {row.signInCommand && usable && !unavailable && <Button size="sm" variant={row.status.loggedIn === true && !renew ? "ghost" : "primary"} iconStart={KeyIcon} disabled={Boolean(busy) || !list.manageable} onClick={() => signIn(row)}>{row.status.loggedIn === true ? t("signInAgain") : t("signIn")}</Button>}
        {row.accessEditable && <Button size="sm" variant="ghost" iconStart={SharedIcon} disabled={Boolean(busy)} aria-label={t("accessAria", { name: label })} onClick={() => { setFailure(""); setEditingAccess(row); }}>{t("access")}</Button>}
        {(canEdit || movable) && <Menu label={t("menuLabel", { name: label })} align="end" entries={[
          // Drag needs a mouse; the menu moves a member on touch too.
          ...(movable ? [
            { id: "up", label: t("moveUp"), icon: ArrowUpIcon, disabled: switching || !relay.canMove(row.harnessId, -1), onSelect: () => relay.move(row.harnessId, -1) },
            { id: "down", label: t("moveDown"), icon: ArrowDownIcon, disabled: switching || !relay.canMove(row.harnessId, 1), onSelect: () => relay.move(row.harnessId, 1) },
            ...(canEdit ? ["separator" as const] : []),
          ] : []),
          ...(canEdit ? [
            { id: "rename", label: t("rename"), icon: EditIcon, disabled: Boolean(busy), onSelect: () => setRenaming({ id: row.id, name: row.name }) },
            { id: "remove", label: t("remove"), icon: DeleteIcon, danger: true, disabled: Boolean(busy), onSelect: () => void remove(row, label) },
          ] : []),
        ]}>
          {(trigger) => <IconButton {...trigger} icon={MoreIcon} size="sm" busy={busy === `remove:${row.id}`} label={t("moreActions", { name: label })} />}
        </Menu>}
      </span>}
    </li>;
  };
  const addsPrivate = !list.canAddShared || newPrivate;
  const accountName = (harnessId: string) => {
    const row = list.accounts.find((candidate) => candidate.harnessId === harnessId);
    return row ? nameOf(row) : relay.member(harnessId)?.name ?? harnessId;
  };

  return <div className="pkg-harnesses-accounts">
    <Section title={t("title")} hint={t("hint", { label: list.label })}>
      {failure && !editingAccess && <Notice tone="error" role="alert">{failure}</Notice>}
      {list.unsupported && <Notice>{list.unsupported}</Notice>}
      {kit && <kit.RelayCard host={host} relay={relay} accountName={accountName} />}
      {picker.failure && <Notice tone="error" role="alert">{picker.failure}</Notice>}
      <div className="pkg-harnesses-accounts-group">
        {own.length > 0
          ? <ul className="pkg-harnesses-accounts-list" aria-label={t("listLabel", { label: list.label })} data-manual={relay.available && relay.manual ? "true" : undefined}>{own.map((row) => renderRow(row, true))}</ul>
          : <p className="pkg-harnesses-accounts-empty ui-meta">{t("empty")}</p>}
        {relay.available && <p className="pkg-harnesses-accounts-help ui-meta">{picker.editable ? t("useHint", { relay: relay.name }) : t("useHintRelay", { relay: relay.name })}</p>}
      </div>
      {groups.others.length > 0 && <section className="pkg-harnesses-accounts-group" aria-labelledby="pkg-harnesses-accounts-others">
        <header className="pkg-harnesses-accounts-group-head">
          <h4 id="pkg-harnesses-accounts-others">{t("group.others")}</h4>
          <p className="pkg-harnesses-accounts-help ui-meta">{t("group.othersHint")}</p>
        </header>
        <ul className="pkg-harnesses-accounts-list">{groups.others.map((row) => renderRow(row, false))}</ul>
      </section>}
      {list.manageable
        ? <form className="pkg-harnesses-accounts-add" onSubmit={(event) => {
            event.preventDefault();
            // The name is optional: the row's sign-in details (email, plan)
            // tell accounts apart, and it can be renamed later.
            const name = newName.trim() || nextAccountName(list.accounts, t);
            void run("add", t("action.add"), () => api.post(base, { name, ...(list.canAddShared && newPrivate ? { private: true } : {}) })).then((ok) => { if (ok) setNewName(""); });
          }}>
            <div className="pkg-harnesses-accounts-add-fields">
              <TextInput uiSize="sm" aria-label={t("nameAria")} placeholder={t("namePlaceholder")} value={newName} maxLength={60} onChange={(event) => setNewName(event.target.value)} />
              {list.canAddShared && <Seg label={t("whoGroup")} value={newPrivate ? "private" : "shared"} disabled={Boolean(busy)} options={[["shared", t("scope.shared")], ["private", t("scope.private")]]} onChange={(value) => setNewPrivate(value === "private")} />}
              <Button size="sm" type="submit" iconStart={AddIcon} busy={busy === "add"} disabled={Boolean(busy)}>{t("add")}</Button>
            </div>
            <p className="pkg-harnesses-accounts-help ui-meta">
              {addsPrivate ? t("addPrivateHint") : t("addSharedHint")}
              {relay.view && !relay.available && <> {t("addForRelay")}</>}
            </p>
          </form>
        : !list.unsupported && <p className="pkg-harnesses-accounts-help ui-meta">{t("cannotAdd")}</p>}
    </Section>
    {editingAccess && <AccessDialog
      row={editingAccess}
      title={editingAccess.name || t("defaultTitle", { label: list.label })}
      people={choices.people}
      spaces={choices.spaces}
      onClose={() => setEditingAccess(undefined)}
      onSave={async (draft) => {
        const ok = await run(`access:${editingAccess.id}`, t("action.access"), () => api.put(`${base}/${editingAccess.id}/access`, accessBody(draft)));
        if (ok) setEditingAccess(undefined);
      }}
      busy={busy === `access:${editingAccess.id}`}
      t={t}
      failure={failure}
    />}
    {guide.dialog}
  </div>;
}

/** Choose who may use one shared account: everyone (default) or some people,
 *  in every Space or some. Ids the lists no longer show stay selected. */
function AccessDialog({ row, title, people, spaces, busy, failure, t, onClose, onSave }: {
  row: AccountRow;
  title: string;
  people: Named[];
  spaces: Named[];
  busy: boolean;
  failure: string;
  t: AccountsTranslate;
  onClose: () => void;
  onSave: (draft: AccessDraft) => Promise<void>;
}) {
  const [draft, setDraft] = useState<AccessDraft>(() => accessDraftFrom(row));
  const problem = accessProblem(draft, t);
  const withUnknown = (known: Named[], saved: string[], label: string): Named[] =>
    [...known, ...saved.filter((id) => !known.some((entry) => entry.id === id)).map((id) => ({ id, name: label }))];
  const personOptions = useMemo(() => withUnknown(people, draft.userIds, t("dialog.personGone")), [people, draft.userIds, t]);
  const spaceOptions = useMemo(() => withUnknown(spaces, draft.spaceIds, t("dialog.spaceGone")), [spaces, draft.spaceIds, t]);
  return <Dialog
    title={t("dialog.title", { name: title })}
    size="sm"
    className="pkg-harnesses-access-dialog"
    onClose={() => { if (!busy) onClose(); }}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={onClose}>{t("cancel")}</Button>
      <Button variant="primary" busy={busy} disabled={Boolean(problem)} onClick={() => void onSave(draft)}>{t("save")}</Button>
    </>}
  >
    <div className="pkg-harnesses-access">
      <fieldset className="pkg-harnesses-access-field" disabled={busy}>
        <legend>{t("dialog.people")}</legend>
        <Seg label={t("dialog.peopleGroup")} value={draft.people} options={[["everyone", t("access.everyone")], ["selected", t("dialog.onlySelected")]]} onChange={(value) => setDraft({ ...draft, people: value })} />
        {draft.people === "selected" && (personOptions.length > 0
          ? <CheckGroup label={t("dialog.allowedPeople")} columns={2} value={draft.userIds} options={personOptions.map((person) => ({ id: person.id, label: person.name }))} onChange={(userIds) => setDraft({ ...draft, userIds })} />
          : <p className="pkg-harnesses-accounts-help ui-meta">{t("dialog.peopleLoadFailed")}</p>)}
      </fieldset>
      <fieldset className="pkg-harnesses-access-field" disabled={busy}>
        <legend>{t("dialog.spaces")}</legend>
        <Seg label={t("dialog.spacesGroup")} value={draft.spaces} options={[["everyone", t("dialog.everySpace")], ["selected", t("dialog.onlySelected")]]} onChange={(value) => setDraft({ ...draft, spaces: value })} />
        {draft.spaces === "selected" && (spaceOptions.length > 0
          ? <CheckGroup label={t("dialog.allowedSpaces")} columns={2} value={draft.spaceIds} options={spaceOptions.map((space) => ({ id: space.id, label: space.name }))} onChange={(spaceIds) => setDraft({ ...draft, spaceIds })} />
          : <p className="pkg-harnesses-accounts-help ui-meta">{t("dialog.spacesLoadFailed")}</p>)}
      </fieldset>
      <p className="pkg-harnesses-accounts-help ui-meta">{t("dialog.appliesToYou")}</p>
      {problem && <Notice tone="warning">{problem}</Notice>}
      {failure && <Notice tone="error" role="alert">{failure}</Notice>}
    </div>
  </Dialog>;
}
