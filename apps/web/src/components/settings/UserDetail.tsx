import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  GUARDRAIL_DEFAULT_GRANTS,
  GUARDRAIL_GRANTABLE,
  isSpaceRole,
  type AccountGuardrailsDto,
  type AccountLimitsDto,
  type AccountPermission,
  type AccountPermissionsDto,
  type GuardrailApprovals,
  type HarnessModelRef,
  type ModelDescriptor,
  type Project,
  type SpaceRole,
} from "@polyth/contracts";
import { api, errorCodeOf, httpStatusOf } from "@polyth/session/web-api";
import ModelPicker from "@polyth/models/model-picker";
import {
  ACCOUNT_LOGIN_MAX,
  ACCOUNT_NAME_MAX,
  changeAccountLogin,
  normalizeLogin,
  validLogin,
  accountGuardrails,
  accountLimits,
  accountPermissions,
  deleteAccount,
  disableAccount,
  inviteAccount,
  pendingInvitation,
  renameAccount,
  revokeInvitation,
  resetAccountPassword,
  setAccountGuardrails,
  setAccountLimits,
  setAccountPermissions,
  setAccountStatus,
  erasePrivateData,
  privateDataBytes,
  type AccountChoice,
} from "../../accounts.ts";
import { grantSpaceMember, revokeSpaceMember, type CurrentSpaceAccess } from "../../spaceAccess.ts";
import { confirmAlert } from "../../alerts.ts";
import { invitationUrl } from "../../invitationLink.ts";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  IconButton,
  Notice,
  Select,
  TextInput,
} from "../ui/index.ts";
import { isImeComposing } from "../input/editorCore.ts";
import { BackIcon, CopiedIcon, CopyIcon, RefreshIcon } from "../ui/icons.ts";
import {
  CheckGroup,
  EmptyState,
  ErrorState,
  FormField,
  NumberField,
  ReadonlyRow,
  Row,
  Section,
  Seg,
  SettingsConflictNote,
  SettingsTabs,
  Toggle,
  useSettingsDocument,
} from "./parts.tsx";
import {
  addModel,
  buildGuardrails,
  draftFrom,
  extraGrantChoices,
  grantLabel,
  isRiskyGrant,
  makeDefaultModel,
  removeModel,
  sameModel,
  toggleExtra,
  type GuardrailDraft,
} from "./accountGuardrailsModel.ts";
import {
  accountErrorText,
  buildLimits,
  DEFAULT_CHATS_PER_DAY,
  DEFAULT_MESSAGES_PER_DAY,
  generatePassphrase,
  initials,
  limitsDraftFrom,
  limitsProblem,
  makeFirst,
  MIN_PASSWORD_LENGTH,
  roleText,
  shareableAddress,
  toggleId,
  usageLine,
  type LimitsDraft,
} from "./usersModel.ts";
import { isReauthCancelled, type WithReauth } from "./ownerReauth.tsx";
import { useSeparatedHint } from "./useSeparatedHint.ts";
import { formatNumber, getLocale, tr } from "../../i18n/index.ts";

type AccessChoice = SpaceRole | "none";
/** Who they are to the Space, what they can use, and their sign-in. */
type DetailTab = "access" | "limits" | "account";

const EXTRA_CHOICES = extraGrantChoices(GUARDRAIL_GRANTABLE, GUARDRAIL_DEFAULT_GRANTS);
const SAFE_EXTRAS = EXTRA_CHOICES.filter((capability) => !isRiskyGrant(capability));
const RISKY_EXTRAS = EXTRA_CHOICES.filter(isRiskyGrant);

interface HarnessChoice { id: string; name: string }

interface Props {
  account: AccountChoice;
  /** Display name already resolved by the list. */
  name: string;
  spaceAccess: CurrentSpaceAccess | null;
  withReauth: WithReauth;
  onBack: () => void;
  /** Re-read accounts and memberships after a change. */
  onChanged: () => Promise<void>;
  /** The account is gone from management (disabled or deleted); return to the list. */
  onRemoved: (message: string) => void;
  /** A result from the list (e.g. "created") to show until the next action. */
  welcome?: string | undefined;
}

const formatDay = (at: number): string =>
  new Date(at).toLocaleDateString(getLocale(), { day: "numeric", month: "long" });

const formatPrivateSize = (bytes: number): string => {
  const [value, unit] = bytes >= 1024 ** 3 ? [bytes / 1024 ** 3, "gigabyte"]
    : bytes >= 1024 ** 2 ? [bytes / 1024 ** 2, "megabyte"]
      : [Math.max(bytes / 1024, bytes > 0 ? 0.1 : 0), "kilobyte"];
  return formatNumber(value, { style: "unit", unit, maximumFractionDigits: 1 });
};

export default function UserDetail({ account, name, spaceAccess, withReauth, onBack, onChanged, onRemoved, welcome }: Props) {
  const [loadError, setLoadError] = useState<unknown>(null);
  const [limitsDto, setLimitsDto] = useState<AccountLimitsDto | null>(null);
  const [guardDto, setGuardDto] = useState<AccountGuardrailsDto | null>(null);
  const [permissionsDto, setPermissionsDto] = useState<AccountPermissionsDto | null>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [harnesses, setHarnesses] = useState<HarnessChoice[] | null>(null);
  const [catalog, setCatalog] = useState<ModelDescriptor[] | null>(null);

  const [privateBytes, setPrivateBytes] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    void privateDataBytes(account.id).then((bytes) => { if (live) setPrivateBytes(bytes); });
    return () => { live = false; };
  }, [account.id]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: string } | null>(
    welcome ? { tone: "success", text: welcome } : null,
  );
  const [nameDraft, setNameDraft] = useState(name);
  const [loginDraft, setLoginDraft] = useState(account.login ?? "");
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [tab, setTab] = useState<DetailTab>("access");

  useEffect(() => { setNameDraft(name); }, [name]);
  useEffect(() => { setLoginDraft(account.login ?? ""); }, [account.login]);

  // Restrictions autosave (docs/dev/ui.md §4.5): limits and guardrails are
  // two revisioned records, each with its own queue. A required re-auth that
  // the owner cancels puts the change back and says so.
  const reauthSave = async <T,>(action: () => Promise<T>): Promise<T> => {
    try {
      return await withReauth(action);
    } catch (cause) {
      if (isReauthCancelled(cause)) throw Object.assign(new Error(tr("settings.autosave.reauthCancelled")), { status: 400 });
      throw Object.assign(new Error(accountErrorText(cause)), { status: httpStatusOf(cause), code: errorCodeOf(cause) });
    }
  };
  const separatedHint = useSeparatedHint();
  const limitsDoc = useSettingsDocument<LimitsDraft>({
    id: `core.account-limits.${account.id}`,
    load: async () => {
      const dto = await accountLimits(account.id);
      return { value: limitsDraftFrom(dto.limits), revision: dto.revision };
    },
    save: async (draft, revision) => {
      const saved = await reauthSave(() => setAccountLimits(account.id, buildLimits(draft), Number(revision)));
      setLimitsDto(saved);
      void onChanged();
      return { value: limitsDraftFrom(saved.limits), revision: saved.revision };
    },
    validate: (draft) => limitsProblem(draft),
  });
  const guardDoc = useSettingsDocument<GuardrailDraft>({
    id: `core.account-guardrails.${account.id}`,
    load: async () => {
      const dto = await accountGuardrails(account.id);
      return { value: draftFrom(dto.guardrails, GUARDRAIL_GRANTABLE, GUARDRAIL_DEFAULT_GRANTS), revision: dto.revision };
    },
    save: async (draft, revision) => {
      const saved = await reauthSave(() => setAccountGuardrails(account.id, buildGuardrails(draft, GUARDRAIL_DEFAULT_GRANTS), Number(revision)));
      setGuardDto(saved);
      void onChanged();
      return { value: draftFrom(saved.guardrails, GUARDRAIL_GRANTABLE, GUARDRAIL_DEFAULT_GRANTS), revision: saved.revision };
    },
  });
  const limitsDraft = limitsDoc.value ?? null;
  const guardDraft = guardDoc.value ?? null;
  const docsRef = useRef({ limitsDoc, guardDoc });
  docsRef.current = { limitsDoc, guardDoc };

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [limits, guard, permissions] = await Promise.all([
        accountLimits(account.id),
        accountGuardrails(account.id),
        // Best-effort: without it only the assistant permission switches are hidden.
        accountPermissions(account.id).catch(() => null),
      ]);
      setLimitsDto(limits);
      setGuardDto(guard);
      setPermissionsDto(permissions);
      // A fresh read also refreshes a record kept from an earlier visit;
      // unconfirmed edits stay on top of it.
      docsRef.current.limitsDoc.applyRemote({ value: limitsDraftFrom(limits.limits), revision: limits.revision });
      docsRef.current.guardDoc.applyRemote({ value: draftFrom(guard.guardrails, GUARDRAIL_GRANTABLE, GUARDRAIL_DEFAULT_GRANTS), revision: guard.revision });
    } catch (cause) {
      setLoadError(cause);
    }
  }, [account.id]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    let live = true;
    // Choices are best-effort: a failed list keeps the saved ids editable.
    void api.listProjects().then((list) => { if (live) setProjects(list); }, () => { if (live) setProjects([]); });
    void api.harnessSnapshots().then(
      (list) => { if (live) setHarnesses(list.map((snapshot) => ({ id: snapshot.identity.id, name: snapshot.identity.name }))); },
      () => { if (live) setHarnesses([]); },
    );
    void fetch("/api/models?all=1").then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json() as unknown;
      if (live) setCatalog(Array.isArray(body) ? body as ModelDescriptor[] : []);
    }).catch(() => { if (live) setCatalog([]); });
    return () => { live = false; };
  }, []);

  const membership = spaceAccess?.members.find((member) => member.userId === account.id);
  const isDisabled = account.status === "disabled" || account.status === "offboarding";
  const isSuspended = account.status === "suspended";
  const canEditMembership = !!spaceAccess?.canManageMembers && !isDisabled
    && (spaceAccess.role === "owner" || membership?.role !== "owner");
  const accessValue: AccessChoice = membership?.role ?? "none";
  /** Someone else can be invited or deleted here; the owner and you can't. */
  const canDelete = !account.managed && !account.current && !account.instanceOwner;
  const canInvite = canDelete && !!account.login && !isDisabled && !isSuspended;

  // The account's one-time invitation link: when it stops working, and the
  // link itself only right after it was made (the server keeps just a hash).
  const [inviteUntil, setInviteUntil] = useState<number | null>(null);
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copiedTimer.current) clearTimeout(copiedTimer.current); }, []);
  useEffect(() => {
    setInviteUntil(null);
    setInviteLink(null);
    if (!canInvite) return;
    let live = true;
    void pendingInvitation(account.id).then((until) => { if (live) setInviteUntil(until); }, () => undefined);
    return () => { live = false; };
  }, [account.id, canInvite]);

  const failed = (cause: unknown) => {
    setNotice({ tone: "error", text: accountErrorText(cause) });
    // Changed somewhere else: read it again so the next try uses it.
    if (errorCodeOf(cause) === "conflict" || httpStatusOf(cause) === 409) void onChanged();
  };

  const run = async (action: () => Promise<void>, success: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await withReauth(action);
      setNotice({ tone: "success", text: success });
      await onChanged();
    } catch (cause) {
      if (!isReauthCancelled(cause)) failed(cause);
    } finally {
      setBusy(false);
    }
  };

  const changeAccess = async (next: AccessChoice) => {
    if (!spaceAccess || next === accessValue) return;
    const current = membership?.role;
    if (next === "none") {
      const ok = await confirmAlert(
        tr("settings.users.removeAccessBody", { name, space: spaceAccess.name }),
        { title: tr("settings.users.removeAccessTitle", { name, space: spaceAccess.name }), confirmLabel: tr("settings.users.removeAccess") },
      );
      if (!ok) return;
    } else if (next === "owner" || current === "owner") {
      const ok = await confirmAlert(
        tr("settings.users.changeRoleBody", {
          name,
          from: current ? roleText(current).label : tr("settings.users.noAccess"),
          to: roleText(next).label,
          space: spaceAccess.name,
        }),
        { title: tr("settings.users.changeOwnershipTitle"), confirmLabel: tr("settings.users.changeAccess") },
      );
      if (!ok) return;
    }
    await run(
      () => next === "none"
        ? revokeSpaceMember(spaceAccess.id, account.id)
        : grantSpaceMember(spaceAccess.id, account.id, next).then(() => undefined),
      next === "none"
        ? tr("settings.users.accessRemoved", { name, space: spaceAccess.name })
        : tr("settings.users.roleChanged", { name, role: roleText(next).label, space: spaceAccess.name }),
    );
  };

  const changeSignIn = async (allowed: boolean) => {
    if (!allowed) {
      const ok = await confirmAlert(
        tr("settings.users.pauseBody", { name }),
        { title: tr("settings.users.pauseTitle", { name }), confirmLabel: tr("settings.users.pauseAccount") },
      );
      if (!ok) return;
    }
    await run(
      () => setAccountStatus(account, allowed ? "active" : "suspended"),
      allowed ? tr("settings.users.signInResumed", { name }) : tr("settings.users.signInPaused", { name }),
    );
  };

  const canManageHarnesses = !!permissionsDto?.permissions.includes("harnesses.manage");
  const canAddOwnHarnesses = !!permissionsDto?.permissions.includes("harnesses.personal");
  const changePermission = async (permission: AccountPermission, allowed: boolean, success: string) => {
    if (!permissionsDto) return;
    const next = allowed
      ? [...new Set([...permissionsDto.permissions, permission])]
      : permissionsDto.permissions.filter((entry) => entry !== permission);
    await run(async () => {
      setPermissionsDto(await setAccountPermissions(account.id, next, permissionsDto.revision));
    }, success);
  };
  const changeHarnessManagement = (allowed: boolean) => changePermission("harnesses.manage", allowed, allowed
    ? tr("settings.users.harnessManageOn", { name })
    : tr("settings.users.harnessManageOff", { name }));
  const changeOwnHarnessAccounts = (allowed: boolean) => changePermission("harnesses.personal", allowed, allowed
    ? tr("settings.users.ownHarnessOn", { name })
    : tr("settings.users.ownHarnessOff", { name }));

  const rename = async () => {
    const next = nameDraft.trim();
    if (!next || next === name) return;
    await run(() => renameAccount(account, next), tr("settings.users.renamed", { name: next }));
  };

  const nextLogin = normalizeLogin(loginDraft);
  const loginChanged = !!account.login && !!nextLogin && nextLogin !== account.login;
  const loginInvalid = loginChanged && !validLogin(nextLogin);
  const changeLogin = async () => {
    if (!loginChanged || loginInvalid || busy) return;
    await run(() => changeAccountLogin(account, nextLogin), tr("settings.users.loginChanged", { name, login: nextLogin }));
  };

  const disable = async () => {
    const ok = await confirmAlert(
      tr("settings.users.disableBody", { name }),
      { title: tr("settings.users.disableTitle", { name }), confirmLabel: tr("settings.users.disableAccount") },
    );
    if (!ok) return;
    setBusy(true);
    setNotice(null);
    try {
      await withReauth(() => disableAccount(account));
      onRemoved(tr("settings.users.disabledDone", { name }));
    } catch (cause) {
      if (!isReauthCancelled(cause)) failed(cause);
      setBusy(false);
    }
  };

  const remove = async () => {
    const ok = await confirmAlert(
      tr("settings.users.deleteBody", { name }),
      { title: tr("settings.users.deleteTitle", { name }), confirmLabel: tr("settings.users.deleteAccount"), destructive: true },
    );
    if (!ok) return;
    setBusy(true);
    setNotice(null);
    try {
      await withReauth(() => deleteAccount(account.id));
      onRemoved(tr("settings.users.deletedDone", { name }));
    } catch (cause) {
      if (!isReauthCancelled(cause)) {
        const spaces = (cause as { spaces?: unknown } | null)?.spaces;
        setNotice({
          tone: "error",
          text: Array.isArray(spaces) && spaces.length > 0
            ? tr("settings.users.deleteSoleOwner", { name, spaces: spaces.join(", ") })
            : accountErrorText(cause),
        });
        // An erase that stopped half-way leaves the account disabled.
        void onChanged();
      }
      setBusy(false);
    }
  };

  const issueInvitation = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const issued = await withReauth(() => inviteAccount(account.id));
      const pageOrigin = typeof location === "undefined" ? "" : location.origin;
      setInviteLink(invitationUrl(issued.url, pageOrigin, shareableAddress) ?? issued.url);
      setInviteUntil(issued.expiresAt);
      setLinkCopied(false);
    } catch (cause) {
      if (!isReauthCancelled(cause)) failed(cause);
    } finally {
      setBusy(false);
    }
  };

  const revokeInvite = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await withReauth(() => revokeInvitation(account.id));
      setInviteUntil(null);
      setInviteLink(null);
      setNotice({ tone: "success", text: tr("settings.users.invite.revoked", { name }) });
    } catch (cause) {
      if (!isReauthCancelled(cause)) failed(cause);
    } finally {
      setBusy(false);
    }
  };

  const copyInvite = (link: string) => {
    void navigator.clipboard?.writeText(link).then(() => {
      setLinkCopied(true);
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setLinkCopied(false), 2400);
    }, () => undefined);
  };

  const erasePrivate = async () => {
    const ok = await confirmAlert(
      tr("settings.users.privateDataEraseBody", { name }),
      { title: tr("settings.users.privateDataEraseTitle", { name }), confirmLabel: tr("settings.users.privateDataErase") },
    );
    if (!ok) return;
    setBusy(true);
    setNotice(null);
    try {
      await withReauth(() => erasePrivateData(account.id));
      setNotice({ tone: "success", text: tr("settings.users.privateDataErased", { name }) });
      setPrivateBytes(await privateDataBytes(account.id));
    } catch (cause) {
      if (!isReauthCancelled(cause)) failed(cause);
    } finally {
      setBusy(false);
    }
  };

  // ------------------------------------------------------------- restrictions

  const updateLimits = (patch: Partial<LimitsDraft>) => limitsDoc.set(patch);
  const updateGuard = (patch: Partial<GuardrailDraft>) => guardDoc.set(patch);

  // Saved ids that are not projects of this Space (another Space, or removed).
  const otherProjectIds = useMemo(() => {
    if (!limitsDraft || !projects) return [];
    return limitsDraft.projects.filter((id) => !projects.some((project) => project.id === id));
  }, [limitsDraft, projects]);

  const harnessChoices = useMemo<HarnessChoice[]>(() => {
    const known = harnesses ?? [];
    const saved = (limitsDraft?.harnesses ?? []).filter((id) => !known.some((harness) => harness.id === id));
    return [...known, ...saved.map((id) => ({ id, name: id }))];
  }, [harnesses, limitsDraft]);

  const modelName = (ref: HarnessModelRef): string => {
    const found = catalog?.find((model) => model.providerID === ref.providerID && model.modelID === ref.modelID
      && (!model.harnessId || model.harnessId === ref.harnessId));
    return found ? `${found.name}${found.providerName ? ` · ${found.providerName}` : ""}` : `${ref.providerID} / ${ref.modelID}`;
  };
  const pickableModels = useMemo(() => {
    if (!catalog) return [];
    const allowedHarness = (id: string): boolean =>
      limitsDraft?.harnessScope !== "selected" || limitsDraft.harnesses.includes(id);
    return catalog.filter((model) => model.harnessId && allowedHarness(model.harnessId));
  }, [catalog, limitsDraft]);

  if (loadError) {
    return (
      <div className="user-detail">
        <DetailHeader name={name} account={account} accessValue={accessValue} onBack={onBack} />
        <ErrorState title={tr("settings.users.loadFailed")} error={loadError} onRetry={() => void load()} />
      </div>
    );
  }

  const approvalsHint: Record<GuardrailApprovals, string> = {
    none: tr("settings.users.approvalsNoneHint"),
    once: tr("settings.users.approvalsOnceHint", { name }),
  };

  return (
    <div className="user-detail">
      <DetailHeader
        name={name}
        account={account}
        accessValue={accessValue}
        onBack={onBack}
        {...(limitsDto?.limits ? { limited: true } : {})}
        {...(guardDto?.guardrails ? { guarded: true } : {})}
      />

      {notice && (
        <Notice tone={notice.tone} role={notice.tone === "error" ? "alert" : "status"}>{notice.text}</Notice>
      )}

      <SettingsTabs
        label={tr("settings.users.tabsLabel", { name })}
        value={tab}
        onChange={(id) => setTab(id as DetailTab)}
        tabs={[
          { id: "access", label: tr("settings.users.tabAccess") },
          { id: "limits", label: tr("settings.users.tabLimits") },
          { id: "account", label: tr("settings.users.tabAccount") },
        ]}
      >
        {tab === "access" && (
          <>
            <Section
              title={spaceAccess ? tr("settings.users.accessTo", { space: spaceAccess.name }) : tr("settings.users.spaceAccess")}
              hint={spaceAccess ? tr("settings.users.spaceAccessHint") : tr("settings.users.spaceUnavailable")}
            >
              {spaceAccess && (
                <Row
                  label={tr("settings.users.role")}
                  hint={accessValue === "none" ? tr("settings.users.noAccessDetail") : roleText(accessValue).detail}
                >
                  {canEditMembership ? (
                    <Select
                      label={tr("settings.users.roleFor", { name })}
                      ariaLabel={tr("settings.users.roleFor", { name })}
                      value={accessValue}
                      disabled={busy}
                      options={[
                        { value: "none", label: tr("settings.users.noAccess"), detail: tr("settings.users.noAccessDetail") },
                        ...(["viewer", "member", "admin", "owner"] as const)
                          .filter((role) => role !== "owner" || spaceAccess.role === "owner")
                          .map((role) => ({ value: role, ...roleText(role) })),
                      ]}
                      onChange={(value) => { if (value === "none" || isSpaceRole(value)) void changeAccess(value); }}
                    />
                  ) : (
                    <Badge tone={accessValue === "none" ? "neutral" : "info"}>
                      {accessValue === "none" ? tr("settings.users.noAccess") : roleText(accessValue).label}
                    </Badge>
                  )}
                </Row>
              )}
              {guardDto?.guardrails && (accessValue === "admin" || accessValue === "owner") && (
                <p className="user-detail-note ui-meta">{tr("settings.users.protectedAdminNote")}</p>
              )}
            </Section>
            {!guardDraft || !limitsDraft ? (
              <EmptyState compact busy title={tr("settings.users.loadingLimits")} />
            ) : (
              <Section title={tr("settings.users.protectedMode")} hint={tr("settings.users.protectedModeHint")}>
                <Row label={tr("settings.users.protectedMode")} hint={guardDraft.enabled ? tr("settings.users.protectedOn") : tr("settings.users.protectedOff")}>
                  <Toggle on={guardDraft.enabled} disabled={busy} label={tr("settings.users.protectedMode")} onChange={(enabled) => updateGuard({ enabled })} />
                </Row>
                {guardDraft.enabled && (
                  <>
                    <Row label={tr("settings.users.agentActions")} hint={approvalsHint[guardDraft.approvals]}>
                      <Seg
                        label={tr("settings.users.whoApproves")}
                        value={guardDraft.approvals}
                        disabled={busy}
                        options={[["none", tr("settings.users.approvalsNone")], ["once", tr("settings.users.approvalsOnce")]]}
                        onChange={(approvals) => updateGuard({ approvals })}
                      />
                    </Row>
                    <Row
                      label={tr("settings.users.models")}
                      layout="stacked"
                      hint={guardDraft.models.length === 0
                        ? tr("settings.users.modelsNoneHint")
                        : tr("settings.users.modelsHint")}
                    >
                      <div className="user-detail-choices">
                        {guardDraft.models.length > 0 && (
                          <ol className="user-choice-list">
                            {guardDraft.models.map((model, index) => (
                              <li key={`${model.harnessId}/${model.providerID}/${model.modelID}`} className="user-choice">
                                <span className="user-choice-name">{modelName(model)}</span>
                                {index === 0 && <Badge tone="accent">{tr("settings.users.default")}</Badge>}
                                {limitsDraft.harnessScope === "selected" && !limitsDraft.harnesses.includes(model.harnessId) && (
                                  <Badge tone="warning">{tr("settings.users.assistantNotAllowed")}</Badge>
                                )}
                                {index > 0 && (
                                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => updateGuard({ models: makeDefaultModel(guardDraft.models, model) })}>{tr("settings.users.makeDefault")}</Button>
                                )}
                                <Button size="sm" variant="ghost" disabled={busy} onClick={() => updateGuard({ models: removeModel(guardDraft.models, model) })}>{tr("common.remove")}</Button>
                              </li>
                            ))}
                          </ol>
                        )}
                        {catalog !== null && catalog.length === 0 ? (
                          <Notice tone="warning">{tr("settings.users.modelsLoadFailed")}</Notice>
                        ) : (
                          <fieldset className="user-model-picker" disabled={busy} aria-label={tr("settings.users.allowedModels")}>
                            <ModelPicker
                              models={pickableModels}
                              selection={guardDraft.models}
                              emptyLabel={tr("settings.users.addModel")}
                              catalogLoading={catalog === null}
                              onPick={() => updateGuard({ models: [] })}
                              onToggle={(picked) => {
                                if (!picked.harnessId) return;
                                const ref: HarnessModelRef = { harnessId: picked.harnessId, providerID: picked.providerID, modelID: picked.modelID };
                                updateGuard({
                                  models: guardDraft.models.some((entry) => sameModel(entry, ref))
                                    ? removeModel(guardDraft.models, ref)
                                    : addModel(guardDraft.models, ref),
                                });
                              }}
                            />
                          </fieldset>
                        )}
                      </div>
                    </Row>
                    <Row
                      label={tr("settings.users.alsoAllowed")}
                      layout="stacked"
                      hint={tr("settings.users.alsoAllowedHint")}
                    >
                      <div className="user-detail-choices">
                        <CheckGroup
                          label={tr("settings.users.extraPermissions")}
                          columns={2}
                          disabled={busy}
                          value={guardDraft.extra.filter((capability) => SAFE_EXTRAS.includes(capability))}
                          options={SAFE_EXTRAS.map((capability) => {
                            const text = grantLabel(capability);
                            return { id: capability, label: text.label, ...(text.detail ? { description: text.detail } : {}) };
                          })}
                          onChange={(next) => updateGuard({ extra: [...next, ...guardDraft.extra.filter(isRiskyGrant)] })}
                        />
                        {RISKY_EXTRAS.length > 0 && (
                          <details className="guardrails-advanced" open={guardDraft.extra.some(isRiskyGrant) || undefined}>
                            <summary>{tr("settings.users.advancedPermissions")}</summary>
                            {RISKY_EXTRAS.map((capability) => {
                              const text = grantLabel(capability);
                              return (
                                <Checkbox
                                  key={capability}
                                  checked={guardDraft.extra.includes(capability)}
                                  disabled={busy}
                                  label={<>{text.label} <Badge tone="warning">{tr("settings.users.risky")}</Badge></>}
                                  {...(text.detail ? { description: text.detail } : {})}
                                  onChange={(on) => updateGuard({ extra: toggleExtra(guardDraft.extra, capability, on) })}
                                />
                              );
                            })}
                          </details>
                        )}
                      </div>
                    </Row>
                  </>
                )}
              </Section>
            )}
          </>
        )}

        {tab === "limits" && (!limitsDraft || !guardDraft ? (
          <EmptyState compact busy title={tr("settings.users.loadingLimits")} />
        ) : (
          <>
            <Section
              title={tr("settings.users.projects")}
              hint={tr("settings.users.projectsHint")}
            >
              <Row label={tr("settings.users.canUse")}>
                <Seg
                  label={tr("settings.users.projectsScopeLabel")}
                  value={limitsDraft.projectScope}
                  disabled={busy}
                  options={[["all", tr("settings.users.allProjects")], ["selected", tr("settings.users.onlySelected")]]}
                  onChange={(projectScope) => updateLimits({ projectScope })}
                />
              </Row>
              <Row
                label={tr("settings.users.canCreateProjects")}
                hint={limitsDraft.projectScope === "selected"
                  ? tr("settings.users.projectsLockedNote")
                  : tr("settings.users.canCreateProjectsHint")}
              >
                <Toggle
                  on={limitsDraft.createProjects && limitsDraft.projectScope !== "selected"}
                  disabled={busy || limitsDraft.projectScope === "selected"}
                  label={tr("settings.users.canCreateProjects")}
                  onChange={(createProjects) => updateLimits({ createProjects })}
                />
              </Row>
              {limitsDraft.projectScope === "selected" && (
                projects === null ? (
                  <EmptyState compact busy title={tr("settings.users.loadingProjects")} />
                ) : projects.length === 0 && otherProjectIds.length === 0 ? (
                  <EmptyState compact icon="folder" title={tr("settings.users.noProjects")} body={tr("settings.users.noProjectsBody")} />
                ) : (
                  <div className="user-detail-choices">
                    <CheckGroup
                      label={tr("settings.users.allowedProjects")}
                      columns={2}
                      disabled={busy}
                      value={limitsDraft.projects.filter((id) => projects.some((project) => project.id === id))}
                      options={projects.map((project) => ({ id: project.id, label: project.name, description: project.path }))}
                      onChange={(next) => updateLimits({ projects: [...next, ...otherProjectIds] })}
                    />
                    {otherProjectIds.length > 0 && (
                      <p className="user-detail-note ui-meta">
                        {tr(
                          new Intl.PluralRules(getLocale()).select(otherProjectIds.length) === "one"
                            ? "settings.users.otherSpaceProjectsOne"
                            : "settings.users.otherSpaceProjectsOther",
                          { count: otherProjectIds.length },
                        )}{" "}
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => updateLimits({ projects: limitsDraft.projects.filter((id) => !otherProjectIds.includes(id)) })}>
                          {tr("common.remove")}
                        </Button>
                      </p>
                    )}
                    <p className="user-detail-note ui-meta">{tr("settings.users.projectsLockedNote")}</p>
                  </div>
                )
              )}
              <Row label={tr("settings.users.separated")} hint={separatedHint}>
                <Toggle
                  on={limitsDraft.separated}
                  disabled={busy}
                  label={tr("settings.users.separated")}
                  onChange={(separated) => updateLimits({ separated })}
                />
              </Row>
            </Section>

            <Section title={tr("settings.users.assistants")} hint={tr("settings.users.assistantsHint")}>
              {permissionsDto && (
                <Row
                  label={tr("settings.users.canManageAssistants")}
                  hint={guardDto?.guardrails
                    ? tr("settings.users.notInProtectedMode")
                    : tr("settings.users.canManageAssistantsHint")}
                >
                  <Toggle
                    on={canManageHarnesses && !guardDto?.guardrails}
                    disabled={busy || isDisabled || !!guardDto?.guardrails}
                    label={tr("settings.users.canManageAssistants")}
                    onChange={(on) => void changeHarnessManagement(on)}
                  />
                </Row>
              )}
              {permissionsDto && (
                <Row
                  label={tr("settings.users.canAddOwnHarness")}
                  hint={guardDto?.guardrails
                    ? tr("settings.users.notInProtectedMode")
                    : canManageHarnesses
                      ? tr("settings.users.includedWithManage")
                      : tr("settings.users.canAddOwnHarnessHint")}
                >
                  <Toggle
                    on={(canAddOwnHarnesses || canManageHarnesses) && !guardDto?.guardrails}
                    disabled={busy || isDisabled || !!guardDto?.guardrails || canManageHarnesses}
                    label={tr("settings.users.canAddOwnHarness")}
                    onChange={(on) => void changeOwnHarnessAccounts(on)}
                  />
                </Row>
              )}
              <Row label={tr("settings.users.canUse")}>
                <Seg
                  label={tr("settings.users.assistantsScopeLabel")}
                  value={limitsDraft.harnessScope}
                  disabled={busy}
                  options={[["all", tr("settings.users.allAssistants")], ["selected", tr("settings.users.onlySelected")]]}
                  onChange={(harnessScope) => updateLimits({ harnessScope })}
                />
              </Row>
              {limitsDraft.harnessScope === "selected" && (
                harnesses === null ? (
                  <EmptyState compact busy title={tr("settings.users.loadingAssistants")} />
                ) : harnessChoices.length === 0 ? (
                  <EmptyState compact icon="terminal" title={tr("settings.users.noAssistants")} body={tr("settings.users.noAssistantsBody")} />
                ) : (
                  <div className="user-detail-choices">
                    <ul className="user-choice-list" aria-label={tr("settings.users.allowedAssistants")}>
                      {harnessChoices.map((harness) => {
                        const index = limitsDraft.harnesses.indexOf(harness.id);
                        return (
                          <li key={harness.id} className="user-choice">
                            <Checkbox
                              checked={index >= 0}
                              disabled={busy}
                              label={harness.name}
                              onChange={(on) => updateLimits({ harnesses: toggleId(limitsDraft.harnesses, harness.id, on) })}
                            />
                            {index === 0 && <Badge tone="accent">{tr("settings.users.default")}</Badge>}
                            {index > 0 && (
                              <Button size="sm" variant="ghost" disabled={busy} onClick={() => updateLimits({ harnesses: makeFirst(limitsDraft.harnesses, harness.id) })}>
                                {tr("settings.users.makeDefault")}
                              </Button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    <p className="user-detail-note ui-meta">{tr("settings.users.assistantsDefaultNote")}</p>
                  </div>
                )
              )}
            </Section>

            <Section title={tr("settings.users.dailyLimits")} hint={tr("settings.users.dailyLimitsHint")}>
              <LimitRow
                label={tr("settings.users.messagesPerDay")}
                toggleLabel={tr("settings.users.limitMessages")}
                hint={limitsDto ? usageLine(limitsDto.usage, limitsDto.limits?.messagesPerDay ?? null, "message", "messages") : undefined}
                value={limitsDraft.messagesPerDay}
                fallback={DEFAULT_MESSAGES_PER_DAY}
                disabled={busy}
                onChange={(messagesPerDay) => updateLimits({ messagesPerDay })}
              />
              <LimitRow
                label={tr("settings.users.chatsPerDay")}
                toggleLabel={tr("settings.users.limitChats")}
                hint={limitsDto ? usageLine(limitsDto.usage, limitsDto.limits?.chatsPerDay ?? null, "chat", "chats") : undefined}
                value={limitsDraft.chatsPerDay}
                fallback={DEFAULT_CHATS_PER_DAY}
                disabled={busy}
                onChange={(chatsPerDay) => updateLimits({ chatsPerDay })}
              />
              {limitsDto && !limitsDto.limits && (
                <p className="user-detail-note ui-meta">{tr("settings.users.usageCountedNote")}</p>
              )}
            </Section>
          </>
        ))}

        {tab === "account" && (
          <>
            <Section title={tr("settings.users.profile")}>
              {account.managed ? (
                <ReadonlyRow label={tr("settings.users.name")} value={name} hint={tr("settings.users.nameManagedHint")} />
              ) : (
                <Row label={tr("settings.users.name")} hint={tr("settings.users.nameHint")}>
                  <span className="user-detail-inline">
                    <TextInput
                      uiSize="sm"
                      value={nameDraft}
                      maxLength={ACCOUNT_NAME_MAX}
                      aria-label={tr("settings.users.name")}
                      disabled={busy || isDisabled}
                      onChange={(event) => setNameDraft(event.target.value)}
                      onKeyDown={(event) => { if (isImeComposing(event)) return; if (event.key === "Enter") void rename(); }}
                    />
                    {nameDraft.trim() !== name && nameDraft.trim() && (
                      <Button size="sm" variant="quiet" disabled={busy} onClick={() => void rename()}>{tr("common.rename")}</Button>
                    )}
                  </span>
                </Row>
              )}
              {account.login && (account.managed ? (
                <ReadonlyRow label={tr("settings.users.login")} value={`@${account.login}`} mono />
              ) : (
                <Row label={tr("settings.users.login")} hint={tr(loginInvalid ? "settings.users.loginInvalid" : "settings.users.loginChangeHint")}>
                  <span className="user-detail-inline">
                    <TextInput
                      uiSize="sm"
                      value={loginDraft}
                      maxLength={ACCOUNT_LOGIN_MAX}
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      aria-label={tr("settings.users.login")}
                      aria-invalid={loginInvalid || undefined}
                      disabled={busy || isDisabled}
                      onChange={(event) => setLoginDraft(event.target.value)}
                      onKeyDown={(event) => { if (isImeComposing(event)) return; if (event.key === "Enter") void changeLogin(); }}
                    />
                    {loginChanged && (
                      <Button size="sm" variant="quiet" disabled={busy || loginInvalid} onClick={() => void changeLogin()}>{tr("common.save")}</Button>
                    )}
                  </span>
                </Row>
              ))}
              {isDisabled ? (
                <ReadonlyRow label={tr("settings.users.signIn")} value={<Badge tone="danger">{tr("settings.users.disabled")}</Badge>} hint={tr("settings.users.signInDisabledHint")} />
              ) : !account.managed ? (
                <Row
                  label={tr("settings.users.canSignIn")}
                  hint={isSuspended
                    ? tr("settings.users.signInPausedHint")
                    : tr("settings.users.signInHint")}
                >
                  <Toggle on={!isSuspended} disabled={busy} label={tr("settings.users.canSignIn")} onChange={(on) => void changeSignIn(on)} />
                </Row>
              ) : null}
            </Section>

            {canInvite && (
              <Section title={tr("settings.users.invite.section")}>
                <Row
                  label={tr("settings.users.invite.link")}
                  hint={inviteUntil !== null
                    ? tr("settings.users.invite.pendingHint", { until: formatDay(inviteUntil) })
                    : tr("settings.users.invite.hint", { name })}
                >
                  <span className="user-detail-inline">
                    {inviteUntil !== null && (
                      <Button size="sm" variant="quiet" disabled={busy} onClick={() => void revokeInvite()}>{tr("settings.users.invite.revoke")}</Button>
                    )}
                    <Button size="sm" variant="quiet" disabled={busy} onClick={() => void issueInvitation()}>
                      {tr(inviteUntil !== null ? "settings.users.invite.renew" : "settings.users.invite.create")}
                    </Button>
                  </span>
                </Row>
                {inviteLink && (
                  <Row layout="stacked" label={tr("settings.users.invite.send")} hint={tr("settings.users.invite.sendHint", { name })}>
                    <span className="user-detail-inline user-detail-link">
                      <TextInput
                        uiSize="sm"
                        readOnly
                        dir="ltr"
                        value={inviteLink}
                        aria-label={tr("settings.users.invite.link")}
                        onFocus={(event) => event.currentTarget.select()}
                      />
                      <IconButton
                        icon={linkCopied ? CopiedIcon : CopyIcon}
                        label={tr(linkCopied ? "settings.users.wizard.copied" : "settings.users.wizard.copyLink")}
                        onClick={() => copyInvite(inviteLink)}
                      />
                    </span>
                  </Row>
                )}
              </Section>
            )}

            {!account.managed && !isDisabled && account.login && (
              <Section title={tr("settings.users.password")}>
                <Row label={tr("settings.users.setNewPassword")} hint={tr("settings.users.setNewPasswordHint", { name })}>
                  <Button size="sm" variant="quiet" disabled={busy} onClick={() => setPasswordOpen(true)}>{tr("settings.users.setPasswordEllipsis")}</Button>
                </Row>
              </Section>
            )}

            {(canDelete || (!account.managed && !isDisabled) || account.status === "disabled") && (
              <Section
                title={tr(canDelete
                  ? "settings.users.removeAccount"
                  : account.status === "disabled" ? "settings.users.privateDataErase" : "settings.users.disableAccount")}
                tone="danger"
              >
                {!account.managed && !isDisabled && (
                  <Row label={tr("settings.users.disablePermanently")} hint={tr("settings.users.disablePermanentlyHint")}>
                    <Button size="sm" variant="danger" disabled={busy} onClick={() => void disable()}>{tr("settings.users.disableAccount")}</Button>
                  </Row>
                )}
                {account.status === "disabled" && (
                  <Row label={tr("settings.users.privateDataErase")} hint={tr("settings.users.privateDataHint", { name })}>
                    <Button size="sm" variant="danger" disabled={busy} onClick={() => void erasePrivate()}>{tr("settings.users.privateDataErase")}</Button>
                  </Row>
                )}
                {canDelete && (
                  <Row label={tr("settings.users.deleteForGood")} hint={tr("settings.users.deleteHint", { name })}>
                    <Button size="sm" variant="danger" disabled={busy} onClick={() => void remove()}>{tr("settings.users.deleteAccount")}</Button>
                  </Row>
                )}
              </Section>
            )}

            {privateBytes !== null && !account.current && (
              <Section title={tr("settings.users.privateData")}>
                <Row label={tr("settings.users.privateDataSize")} hint={tr("settings.users.privateDataSizeHint", { name })}>
                  <span>{formatPrivateSize(privateBytes)}</span>
                </Row>
              </Section>
            )}
          </>
        )}
      </SettingsTabs>

      {/* Restrictions span the Access and Limits tabs and save as they
          change; what still needs the owner shows here on any tab. */}
      {(limitsDoc.invalid || limitsDoc.conflicts.length > 0 || guardDoc.conflicts.length > 0) && (
        <div className="user-detail-pending">
          {limitsDoc.invalid && <Notice tone="warning">{tr("settings.autosave.invalid", { reason: limitsDoc.invalid })}</Notice>}
          <SettingsConflictNote conflicts={limitsDoc.conflicts} onResolve={limitsDoc.resolve} />
          <SettingsConflictNote conflicts={guardDoc.conflicts} onResolve={guardDoc.resolve} />
        </div>
      )}

      {passwordOpen && (
        <PasswordDialog
          name={name}
          intro={tr("settings.users.resetPasswordNotice", { name })}
          onClose={() => setPasswordOpen(false)}
          onSave={async (password) => {
            await withReauth(() => resetAccountPassword(account.id, password));
            setPasswordOpen(false);
            setNotice({ tone: "success", text: tr("settings.users.passwordChanged", { name }) });
            await onChanged();
          }}
        />
      )}
    </div>
  );
}

function DetailHeader({ name, account, accessValue, onBack, limited = false, guarded = false }: {
  name: string;
  account: AccountChoice;
  accessValue: AccessChoice;
  onBack: () => void;
  limited?: boolean;
  guarded?: boolean;
}) {
  return (
    <div className="user-detail-head">
      <Button size="sm" variant="ghost" iconStart={BackIcon} className="user-detail-back" onClick={onBack}>{tr("settings.users.allUsers")}</Button>
      <div className="user-detail-identity">
        <div className="user-avatar is-large" aria-hidden="true">{initials(name)}</div>
        <div className="user-row-copy">
          <div className="user-row-name">
            <strong>{name}</strong>
            {account.status === "suspended" && <Badge tone="warning">{tr("settings.users.paused")}</Badge>}
            {(account.status === "disabled" || account.status === "offboarding") && <Badge tone="danger">{tr("settings.users.disabled")}</Badge>}
          </div>
          <span className="user-row-meta ui-meta">
            {account.login ? `@${account.login}` : tr("settings.users.noPasswordSignIn")}
            {" · "}
            {accessValue === "none" ? tr("settings.users.noAccessToSpace") : roleText(accessValue).label}
          </span>
          {(limited || guarded) && (
            <span className="user-row-badges">
              {limited && <Badge tone="info">{tr("settings.users.limited")}</Badge>}
              {guarded && <Badge tone="info">{tr("settings.users.protected")}</Badge>}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/** One optional daily cap: off = unlimited; on = a whole number. */
function LimitRow({ label, toggleLabel, hint, value, fallback, disabled, onChange }: {
  label: string;
  /** Accessible name of the on/off switch ("Limit messages per day"). */
  toggleLabel: string;
  hint?: string | undefined;
  value: number | null;
  fallback: number;
  disabled: boolean;
  onChange: (value: number | null) => void;
}) {
  return (
    <Row label={label} {...(hint ? { hint } : {})}>
      <span className="user-detail-inline">
        {value !== null && (
          <NumberField label={label} value={value} min={0} max={100_000} width="md" disabled={disabled} onCommit={onChange} />
        )}
        <Toggle on={value !== null} disabled={disabled} label={toggleLabel} onChange={(on) => onChange(on ? fallback : null)} />
      </span>
    </Row>
  );
}

/** Owner sets a new password for someone else, with a generator for an
 *  easy-to-type passphrase. */
function PasswordDialog({ name, onClose, onSave, title, intro }: {
  name: string;
  onClose: () => void;
  onSave: (password: string) => Promise<void>;
  title?: string;
  intro?: string;
}) {
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const valid = [...password].length >= MIN_PASSWORD_LENGTH;

  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSave(password);
    } catch (cause) {
      if (!isReauthCancelled(cause)) setError(accountErrorText(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={title ?? tr("settings.users.newPasswordFor", { name })}
      size="sm"
      className="users-dialog"
      onClose={() => { if (!busy) onClose(); }}
      footer={(
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>{tr("common.cancel")}</Button>
          <Button variant="primary" busy={busy} disabled={!valid} onClick={() => void save()}>{tr("settings.users.setPassword")}</Button>
        </>
      )}
    >
      <form className="users-dialog-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <p className="users-dialog-intro">{intro ?? tr("settings.users.newPasswordIntro", { name })}</p>
        <PassphraseField
          value={password}
          visible={visible}
          copied={copied}
          disabled={busy}
          onChange={(next) => { setPassword(next); setCopied(false); }}
          onToggleVisible={() => setVisible(!visible)}
          onGenerate={() => { setPassword(generatePassphrase()); setVisible(true); setCopied(false); }}
          onCopied={() => setCopied(true)}
        />
        {error && <Notice tone="error" role="alert">{error}</Notice>}
      </form>
    </Dialog>
  );
}

/** Passphrase input with show/hide, generate and copy. Shared by Add user. */
export function PassphraseField({ value, visible, copied, disabled, label = tr("settings.users.password"), onChange, onToggleVisible, onGenerate, onCopied }: {
  value: string;
  visible: boolean;
  copied: boolean;
  disabled: boolean;
  label?: string;
  onChange: (value: string) => void;
  onToggleVisible: () => void;
  onGenerate: () => void;
  onCopied: () => void;
}) {
  const tooShort = value.length > 0 && [...value].length < MIN_PASSWORD_LENGTH;
  return (
    <FormField
      label={label}
      hint={copied ? tr("settings.users.passwordCopied") : tr("settings.users.passwordHint", { count: MIN_PASSWORD_LENGTH })}
      {...(tooShort ? { error: tr("settings.users.passwordTooShort", { count: MIN_PASSWORD_LENGTH }) } : {})}
    >
      {(field) => (
        <span className="users-passphrase">
          <TextInput
            {...field}
            type="password"
            revealed={visible}
            onRevealedChange={onToggleVisible}
            value={value}
            autoComplete="new-password"
            spellCheck={false}
            disabled={disabled}
            invalid={tooShort}
            onChange={(event) => onChange(event.target.value)}
          />
          <IconButton
            icon={CopyIcon}
            label={tr("settings.users.copyPassword")}
            disabled={disabled || !value}
            onClick={() => { void navigator.clipboard?.writeText(value).then(onCopied, () => undefined); }}
          />
          <Button size="sm" variant="quiet" iconStart={RefreshIcon} disabled={disabled} onClick={onGenerate}>{tr("settings.users.generate")}</Button>
        </span>
      )}
    </FormField>
  );
}
