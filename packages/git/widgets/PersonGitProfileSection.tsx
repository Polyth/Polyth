import { useEffect, useState } from "react";
import type { PersonGitProfileDto } from "@polyth/contracts/source-control";
import { sessionFetch } from "@polyth/session/web-api";
import { Button, Notice, TextInput } from "../../../apps/web/src/components/ui/index.ts";
import {
  defineSettingsDocument, ErrorState, FormField, Section, SettingsConflictNote, useSettingsDocument, type SettingsDocumentSpec,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { confirmAlert } from "../../../apps/web/src/alerts.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  PERSON_GIT_PROFILE_PATH,
  setPersonGitProfile,
  usePersonGitProfile,
} from "./personGitProfile.ts";
import { PERSON_PROFILE_ITEM } from "./gitRefusal.ts";

type Field = "name" | "email";
type Identity = Record<Field, string>;

const TEXT = /^[^\0-\x1f\x7f<>]+$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** The server's rule (`normalizeGitIdentity`), applied before anything leaves
 *  the device: a refused save would put the typed text back. */
export function personIdentityProblem(value: Identity): { field: Field; message: string } | null {
  const name = value.name.trim();
  const email = value.email.trim();
  if (!name || name.length > 256 || !TEXT.test(name)) return { field: "name", message: "Enter the name your commits should carry." };
  if (email.length > 256 || !TEXT.test(email) || !EMAIL.test(email)) return { field: "email", message: "Enter a valid email address." };
  return null;
}

/** Also hands the answer to every other surface that shows the profile. */
const adopt = (dto: PersonGitProfileDto) => ({
  value: { name: dto.profile?.name ?? "", email: dto.profile?.email ?? "" },
  revision: dto.revision ?? null,
});

// Name and email are one record, sent when the person leaves a field (or
// presses Enter) and only while both are valid.
export const personGitProfileSpec: SettingsDocumentSpec<Identity> = defineSettingsDocument<Identity>({
  id: "git.person-profile",
  load: async () => {
    const dto = await sessionFetch<PersonGitProfileDto>(PERSON_GIT_PROFILE_PATH);
    setPersonGitProfile(dto);
    return adopt(dto);
  },
  save: async (value, expectedRevision) => {
    const dto = await sessionFetch<PersonGitProfileDto>(PERSON_GIT_PROFILE_PATH, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: value.name.trim(),
        email: value.email.trim(),
        ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
      }),
    });
    setPersonGitProfile(dto);
    return adopt(dto);
  },
  validate: (value) => personIdentityProblem(value)?.message ?? null,
  labels: () => ({ name: tr("gitsettings.personName"), email: tr("gitsettings.personEmail") }),
  textCommit: "blur",
});

/** The signed-in person's own commit identity (Spaces §14.4): every commit
 *  Polyth makes for them carries it, in every Space. Stored with the person,
 *  never in a checkout's Git config. */
export default function PersonGitProfileSection() {
  const state = usePersonGitProfile({ refresh: true });
  const dto = state.status === "ready" ? state.dto : null;
  const doc = useSettingsDocument(personGitProfileSpec);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string>();
  // The field being typed in shows no complaint until it is left.
  const [typing, setTyping] = useState<Field>();

  // A profile read elsewhere (this page's refresh, another surface).
  useEffect(() => {
    if (dto) doc.applyRemote(adopt(dto));
  }, [dto, doc.phase]);

  const remove = async () => {
    const consequence = dto?.usesInstallationFallback ? tr("gitsettings.personRemoveFallback") : tr("gitsettings.personRemoveRefused");
    const confirmed = await confirmAlert(tr("gitsettings.personRemoveConfirm", { consequence }), {
      title: tr("gitsettings.personRemoveTitle"),
      confirmLabel: tr("gitsettings.personRemove"),
      destructive: true,
    });
    if (!confirmed) return;
    setRemoving(true);
    setRemoveError(undefined);
    try {
      const next = await sessionFetch<PersonGitProfileDto>(PERSON_GIT_PROFILE_PATH, { method: "DELETE" });
      setPersonGitProfile(next);
      doc.applyRemote(adopt(next));
      // Unsent edits go with the identity: they must not bring it back.
      doc.set({ name: "", email: "" });
    } catch (cause) {
      setRemoveError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRemoving(false);
    }
  };

  const bind = (field: Field) => {
    const text = doc.text(field);
    return {
      ...text,
      onChange: (event: Parameters<typeof text.onChange>[0]) => { setTyping(field); setRemoveError(undefined); text.onChange(event); },
      onBlur: () => { setTyping(undefined); text.onBlur(); },
    };
  };
  const problem = doc.invalid && doc.value ? personIdentityProblem(doc.value) : null;
  const errorOf = (field: Field) => problem?.field === field && typing !== field ? problem.message : undefined;
  const disabled = doc.phase !== "ready" || removing;

  const hint = dto?.profile ? tr("gitsettings.personHintSet")
    : dto?.usesInstallationFallback ? tr("gitsettings.personHintFallback")
      : tr("gitsettings.personHintMissing");

  return (
    <Section
      title={tr("gitsettings.personTitle")}
      hint={hint}
      itemId={PERSON_PROFILE_ITEM}
      {...(dto?.profile ? {
        action: <Button type="button" size="sm" variant="ghost" busy={removing} disabled={removing} onClick={() => void remove()}>{tr("gitsettings.personRemove")}</Button>,
      } : {})}
    >
      {doc.phase === "error" && <ErrorState compact error={doc.loadFailure} onRetry={doc.reload} />}
      {dto && !dto.profile && !dto.usesInstallationFallback && (
        <Notice tone="warning" className="git-person-profile-notice">{tr("gitsettings.personRefused")}</Notice>
      )}
      <form
        className="source-control-person-profile"
        aria-busy={doc.phase === "loading" || undefined}
        onSubmit={(event) => { event.preventDefault(); setTyping(undefined); doc.flush(); }}
      >
        <div className="source-control-person-profile-fields">
          <FormField label={tr("gitsettings.personName")} error={errorOf("name")}>
            {(field) => <TextInput {...field} {...bind("name")} autoComplete="name" placeholder="Ada Lovelace" disabled={disabled} />}
          </FormField>
          <FormField label={tr("gitsettings.personEmail")} error={errorOf("email")}>
            {(field) => <TextInput {...field} {...bind("email")} type="email" inputMode="email" autoComplete="email" spellCheck={false} autoCapitalize="off" placeholder="ada@example.com" disabled={disabled} />}
          </FormField>
        </div>
        {/* Enter in either field sends what is typed. */}
        <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
      </form>
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      {(removeError ?? doc.rejected) && <Notice tone="error" role="alert">{removeError ?? doc.rejected}</Notice>}
    </Section>
  );
}
