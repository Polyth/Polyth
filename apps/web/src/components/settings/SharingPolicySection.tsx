// The current Space's sharing policy (Spaces §14.3). Space admins edit it;
// everyone else sees the rules that apply to them. It is one settings
// document (§4.5): each change autosaves against the policy revision, and a
// change another admin saved first merges by field instead of being lost.
import { useSyncExternalStore } from "react";
import { SESSION_ACCESS_LEVELS, type SessionAccessLevel, type SpaceSharingPolicy, type SpaceSharingPolicyDto } from "@polyth/contracts";
import { httpStatusOf } from "@polyth/session/web-api";
import { tr } from "../../i18n/index.ts";
import { defineSettingsDocument, type SettingsSnapshot } from "../../settings/autosave.ts";
import { accessLabel, loadSharingPolicy, saveSharingPolicy } from "../../sessionSharing.ts";
import { Select } from "../ui/index.ts";
import { SettingsConflictNote, useSettingsDocument } from "./autosaveUi.tsx";
import {
  EmptyState, ErrorState, ReadonlyRow, Row, Section, Seg, Toggle,
} from "./parts.tsx";

const audienceLabel = (value: SpaceSharingPolicy["defaultVisibility"]): string =>
  value === "space" ? tr("sharing.policySpace") : tr("sharing.policyPrivate");
const yesNo = (value: boolean): string => value ? tr("sharing.allowed") : tr("sharing.notAllowed");

// Whether the reader is a Space admin: a fact of the last record the server
// returned, not part of what is edited.
let canEdit = false;
const editListeners = new Set<() => void>();
const subscribeEdit = (listener: () => void) => {
  editListeners.add(listener);
  return () => { editListeners.delete(listener); };
};
const readEdit = () => canEdit;

const record = (dto: SpaceSharingPolicyDto): SettingsSnapshot<SpaceSharingPolicy> => {
  if (canEdit !== dto.canEdit) {
    canEdit = dto.canEdit;
    for (const listener of editListeners) listener();
  }
  return {
    value: {
      defaultVisibility: dto.defaultVisibility,
      allowSpaceVisibility: dto.allowSpaceVisibility,
      membersMayShare: dto.membersMayShare,
      maxMemberAccess: dto.maxMemberAccess,
    },
    revision: dto.revision,
  };
};

const sharingPolicyDocument = defineSettingsDocument<SpaceSharingPolicy>({
  id: "host.sharing-policy",
  load: async () => record(await loadSharingPolicy()),
  save: async (value, expectedRevision) => record(await saveSharingPolicy({
    ...value,
    ...(typeof expectedRevision === "number" ? { expectedRevision } : {}),
  })),
  // Who may see chats: never shown stale after another admin changed it.
  rereadOnOpen: true,
  labels: () => ({
    defaultVisibility: tr("sharing.policyDefault"),
    allowSpaceVisibility: tr("sharing.policyAllowSpace"),
    membersMayShare: tr("sharing.policyMembersShare"),
    maxMemberAccess: tr("sharing.policyMaxAccess"),
  }),
});

export default function SharingPolicySection() {
  const doc = useSettingsDocument(sharingPolicyDocument);
  const editable = useSyncExternalStore(subscribeEdit, readEdit, readEdit);
  const policy = doc.value;

  // No sharing route: a legacy install without canonical identity.
  if (!policy && doc.phase === "error" && httpStatusOf(doc.loadFailure) === 404) return null;

  const title = tr("sharing.policyTitle");
  const hint = policy && !editable ? tr("sharing.policyReadOnly") : tr("sharing.policyHint");

  if (!policy) {
    return (
      <Section title={title} hint={tr("sharing.policyHint")} itemId="users.sharing">
        {doc.phase === "error"
          ? <ErrorState compact title={tr("sharing.policyUnavailable")} error={doc.loadFailure} onRetry={doc.reload} />
          : <EmptyState compact busy title={tr("common.loading")} />}
      </Section>
    );
  }

  const update = (patch: Partial<SpaceSharingPolicy>) => doc.set(patch);

  if (!editable) {
    return (
      <Section title={title} hint={hint} itemId="users.sharing">
        <ReadonlyRow label={tr("sharing.policyDefault")} value={audienceLabel(policy.defaultVisibility)} />
        <ReadonlyRow label={tr("sharing.policyAllowSpace")} value={yesNo(policy.allowSpaceVisibility)} />
        <ReadonlyRow label={tr("sharing.policyMembersShare")} value={yesNo(policy.membersMayShare)} />
        {policy.membersMayShare && (
          <ReadonlyRow label={tr("sharing.policyMaxAccess")} value={accessLabel(policy.maxMemberAccess)} />
        )}
      </Section>
    );
  }

  return (
    <Section title={title} hint={hint} itemId="users.sharing">
      <Row label={tr("sharing.policyDefault")} hint={tr("sharing.policyDefaultHint")}>
        <Seg
          label={tr("sharing.policyDefault")}
          value={policy.defaultVisibility}
          options={[
            ["private", tr("sharing.policyPrivate")],
            // The server refuses a Space-wide default while Space sharing is off.
            ...(policy.allowSpaceVisibility ? [["space", tr("sharing.policySpace")] as ["space", string]] : []),
          ]}
          onChange={(value) => update({ defaultVisibility: value })}
        />
      </Row>
      <Row label={tr("sharing.policyAllowSpace")} hint={tr("sharing.policyAllowSpaceHint")}>
        <Toggle
          label={tr("sharing.policyAllowSpace")}
          on={policy.allowSpaceVisibility}
          onChange={(on) => update(on
            ? { allowSpaceVisibility: true }
            : { allowSpaceVisibility: false, ...(policy.defaultVisibility === "space" ? { defaultVisibility: "private" as const } : {}) })}
        />
      </Row>
      <Row label={tr("sharing.policyMembersShare")} hint={tr("sharing.policyMembersShareHint")}>
        <Toggle
          label={tr("sharing.policyMembersShare")}
          on={policy.membersMayShare}
          onChange={(on) => update({ membersMayShare: on })}
        />
      </Row>
      <Row label={tr("sharing.policyMaxAccess")} hint={tr("sharing.policyMaxAccessHint")} disabled={!policy.membersMayShare}>
        <Select
          label={tr("sharing.policyMaxAccess")}
          value={policy.maxMemberAccess}
          disabled={!policy.membersMayShare}
          options={SESSION_ACCESS_LEVELS.map((level) => ({ value: level, label: accessLabel(level) }))}
          onChange={(value) => update({ maxMemberAccess: value as SessionAccessLevel })}
        />
      </Row>
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
    </Section>
  );
}
