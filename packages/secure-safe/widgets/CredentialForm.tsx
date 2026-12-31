// The one form behind adding and editing a credential. The page owns the draft,
// so typed text survives when the form changes place.
import { useEffect, useRef, type FormEvent } from "react";
import { DEFAULT_SECURE_SAFE_APPROVAL, type SecureSafeApproval, type SecureSafeEntryDto, type SecureSafeEntryView, type SecureSafePartition } from "@polyth/contracts";
import { FormField, Seg } from "../../../apps/web/src/components/settings/parts.tsx";
import { Button, Select, Textarea, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";

// Mirrors the server's handle rule so the form can explain it before submit;
// the fields' maxLength mirrors its limits.
const HANDLE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/;

// Approval level of agent runs that use the key, strictest wins across a
// command. Absent means `full` (entries saved before levels existed).
const APPROVAL_LEVELS = [
  { value: "safe", label: "settings.securesafepage.approvalLevelSafe", detail: "settings.securesafepage.approvalLevelSafeDetail" },
  { value: "auto", label: "settings.securesafepage.approvalLevelAuto", detail: "settings.securesafepage.approvalLevelAutoDetail" },
  { value: "full", label: "settings.securesafepage.approvalLevelFull", detail: "settings.securesafepage.approvalLevelFullDetail" },
  { value: "always", label: "settings.securesafepage.approvalLevelAlways", detail: "settings.securesafepage.approvalLevelAlwaysDetail" },
] as const satisfies readonly { value: SecureSafeApproval; label: string; detail: string }[];

const approvalLevel = (level: SecureSafeApproval) => APPROVAL_LEVELS.find((option) => option.value === level)!;

export const approvalOf = (entry: Pick<SecureSafeEntryDto, "approval">): SecureSafeApproval => entry.approval ?? DEFAULT_SECURE_SAFE_APPROVAL;

export const approvalLabel = (level: SecureSafeApproval): string => tr(approvalLevel(level).label);

export interface CredentialDraft {
  /** The entry being edited; null while adding one. */
  entry: SecureSafeEntryView | null;
  /** Where the entry is now (for a new one, where it goes unless changed). */
  from: SecureSafePartition;
  partition: SecureSafePartition;
  label: string;
  handle: string;
  purpose: string;
  approval: SecureSafeApproval;
  /** Kept only until it is submitted; the server never sends one back. */
  value: string;
}

export const draftOf = (entry: SecureSafeEntryView | null, from: SecureSafePartition): CredentialDraft => ({
  entry,
  from,
  partition: from,
  label: entry?.label ?? "",
  handle: entry?.handle ?? "",
  purpose: entry?.purpose ?? "",
  approval: entry ? approvalOf(entry) : DEFAULT_SECURE_SAFE_APPROVAL,
  value: "",
});

export const isChanged = (draft: CredentialDraft): boolean =>
  JSON.stringify(draft) !== JSON.stringify(draftOf(draft.entry, draft.from));

const handleInvalid = (draft: CredentialDraft): boolean =>
  draft.handle.trim() !== "" && !HANDLE_PATTERN.test(draft.handle.trim());

export const canSave = (draft: CredentialDraft): boolean =>
  draft.label.trim() !== "" && draft.handle.trim() !== "" && !handleInvalid(draft)
  && (draft.entry !== null || draft.value.trim() !== "");

/** What the choice means, and what a change of it costs. */
const scopeHint = ({ entry, from, partition }: CredentialDraft): string => {
  if (entry && partition !== from) return tr(partition === "space" ? "settings.securesafepage.toSpaceHint" : "settings.securesafepage.toMeHint");
  return tr(partition === "space" ? "settings.securesafepage.everyoneHereHint" : "settings.securesafepage.onlyMeHint");
};

export interface CredentialFailure {
  message: string;
  /** The short name is the problem, so the message belongs to its field. */
  onHandle?: boolean;
}

export default function CredentialForm({ draft, canChooseScope, busy, failure, valueLost, onChange, onSubmit, onCancel, onDelete }: {
  draft: CredentialDraft;
  /** Whether the person may put this entry in either place. */
  canChooseScope: boolean;
  busy: boolean;
  failure: CredentialFailure | null;
  /** A failed save cleared the typed value, so it has to be entered again. */
  valueLost: boolean;
  onChange: (patch: Partial<CredentialDraft>) => void;
  onSubmit: () => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const handleError = handleInvalid(draft) ? tr("settings.securesafepage.handleInvalid") : failure?.onHandle ? failure.message : "";
  // Advice about the saved value; next to a typed one it would read as an error.
  const replaceShortValue = draft.entry?.valueTooShort && !draft.value && !valueLost;
  const form = useRef<HTMLFormElement>(null);
  // The button that began it was disabled meanwhile and lost the focus. It goes
  // to the field at fault, or back to Save.
  useEffect(() => {
    if (failure) form.current?.querySelector<HTMLElement>("[aria-invalid=true], [type=submit]")?.focus();
  }, [failure]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!busy && canSave(draft)) onSubmit();
  };
  return (
    <form ref={form} className="credential-vault-form" onSubmit={submit}>
      {canChooseScope && (
        <div className="settings-field">
          <span className="settings-field-label" aria-hidden="true">{tr("settings.securesafepage.whoCanUse")}</span>
          <Seg<SecureSafePartition>
            label={tr("settings.securesafepage.whoCanUse")}
            value={draft.partition}
            options={[
              ["personal", tr("settings.securesafepage.onlyMe")],
              ["space", tr("settings.securesafepage.everyoneHere")],
            ]}
            onChange={(partition) => onChange({ partition })}
          />
          <span className="settings-field-hint ui-meta" role="status">{scopeHint(draft)}</span>
        </div>
      )}
      <div className="credential-vault-form-row">
        <FormField label={tr("settings.securesafepage.label")} hint={tr("settings.securesafepage.labelHint")}>
          {(field) => (
            <TextInput {...field} value={draft.label} required maxLength={128} autoComplete="off" placeholder={tr("settings.securesafepage.deploymentToken")} onChange={(event) => onChange({ label: event.target.value })} />
          )}
        </FormField>
        <FormField
          label={tr("settings.securesafepage.handle")}
          hint={tr("settings.securesafepage.handleHint")}
          {...(handleError ? { error: handleError } : {})}
        >
          {(field) => (
            <TextInput
              {...field}
              className="mono"
              value={draft.handle}
              required
              maxLength={64}
              placeholder={tr("settings.securesafepage.deployToken")}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(event) => onChange({ handle: event.target.value })}
            />
          )}
        </FormField>
      </div>
      <FormField label={tr("settings.securesafepage.purpose")} hint={tr("settings.securesafepage.purposeHint")} optional>
        {(field) => (
          <Textarea
            {...field}
            autoGrow
            minRows={1}
            maxRows={8}
            maxLength={500}
            value={draft.purpose}
            placeholder={tr("settings.securesafepage.usedForProductionDeployments")}
            onChange={(event) => onChange({ purpose: event.target.value })}
          />
        )}
      </FormField>
      <div className="credential-vault-form-row">
        <div className="settings-field">
          <span className="settings-field-label" aria-hidden="true">{tr("settings.securesafepage.approval")}</span>
          <Select
            label={tr("settings.securesafepage.approval")}
            ariaLabel={tr("settings.securesafepage.approval")}
            value={draft.approval}
            searchable={false}
            options={APPROVAL_LEVELS.map((option) => ({
              value: option.value,
              label: tr(option.label),
              detail: tr(option.detail),
            }))}
            onChange={(next) => onChange({ approval: next === "safe" || next === "auto" || next === "always" ? next : "full" })}
          />
          <span className="settings-field-hint ui-meta">{tr(approvalLevel(draft.approval).detail)}</span>
        </div>
        <FormField
          label={tr("settings.securesafepage.credentialValue")}
          hint={<>
            {replaceShortValue && <span className="credential-vault-short">{tr("settings.securesafepage.replaceShortValue")}</span>}
            {draft.entry ? tr("settings.securesafepage.leaveBlankToKeepCurrentValue") : tr("settings.securesafepage.theValueIsClearedAsSoonAs")}
          </>}
          {...(valueLost && !draft.value ? { error: tr("settings.securesafepage.valueCleared") } : {})}
        >
          {(field) => (
            // `off` would let a browser fill in the saved password of this site,
            // and a shown value is ordinary text that a spelling service may read.
            <TextInput
              {...field}
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={draft.value}
              required={!draft.entry}
              onChange={(event) => onChange({ value: event.target.value })}
            />
          )}
        </FormField>
      </div>
      {failure && !failure.onHandle && <div className="credential-vault-status" role="alert">{failure.message}</div>}
      <div className="credential-vault-form-actions">
        {onDelete && <Button size="sm" variant="ghost" className="credential-vault-delete" disabled={busy} onClick={onDelete}>{tr("common.delete")}</Button>}
        <Button size="sm" variant="ghost" onClick={onCancel}>{tr("common.cancel")}</Button>
        <Button size="sm" variant="primary" type="submit" busy={busy} disabled={busy || !canSave(draft)}>
          {draft.entry ? tr("common.save") : tr("settings.securesafepage.addToSecureSafe")}
        </Button>
      </div>
    </form>
  );
}
