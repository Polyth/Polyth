// Space admins: whether agents may fall back to the Space's shared (service)
// hosting accounts (Spaces §14.4). Members never see this: their own accounts
// apply to them automatically. Which account a project is bound to lives on
// the This project tab (`SourceControlAccountSetting`).
import { useEffect, useState } from "react";
import { api, sessionFetch } from "@polyth/session/web-api";
import {
  defineSettingsDocument, ErrorState, Row, Section, SettingsConflictNote, Toggle, useSettingsDocument,
  type SettingsSnapshot,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";

export const SERVICE_POLICY_PATH = "/api/git/service-policy";
export const SERVICE_POLICY_ITEM = "git.servicePolicy";

/** Whether the signed-in person administers the active Space. Best effort:
 *  unknown reads as no, and the server still checks every write. */
export function useSpaceAdmin(): boolean {
  const [admin, setAdmin] = useState(false);
  useEffect(() => {
    let live = true;
    void api.spaces().then((state) => {
      const active = state.spaces.find((space) => space.id === state.activeSpaceId);
      if (live) setAdmin(active?.role === "owner" || active?.role === "admin");
    }).catch(() => { if (live) setAdmin(false); });
    return () => { live = false; };
  }, []);
  return admin;
}

interface ServicePolicy {
  agentsMayUseService: boolean;
}

const policyRecord = (raw: { agentsMayUseService?: unknown; revision?: unknown }): SettingsSnapshot<ServicePolicy> => ({
  value: { agentsMayUseService: raw.agentsMayUseService === true },
  revision: Number.isSafeInteger(raw.revision) ? Number(raw.revision) : null,
});

/** Whether agents may use the Space's shared accounts: one record, saved
 *  whole against its revision and re-read on each visit (it hands agents
 *  access, so it must never show stale). */
const servicePolicyDocument = defineSettingsDocument<ServicePolicy>({
  id: "git.service-policy",
  load: async () => policyRecord(await sessionFetch<{ agentsMayUseService?: unknown; revision?: unknown }>(SERVICE_POLICY_PATH)),
  save: async (value, expectedRevision) => policyRecord(await sessionFetch<{ agentsMayUseService?: unknown; revision?: unknown }>(SERVICE_POLICY_PATH, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...value, ...(typeof expectedRevision === "number" ? { expectedRevision } : {}) }),
  })),
  rereadOnOpen: true,
  labels: () => ({ agentsMayUseService: tr("gitsettings.agentsMayUse") }),
});

export default function SpaceServiceAccounts() {
  const doc = useSettingsDocument(servicePolicyDocument);
  const policy = doc.value;
  return (
    <Section
      title={tr("gitsettings.spacePolicyTitle")}
      hint={tr("gitsettings.spacePolicyHint")}
      itemId={SERVICE_POLICY_ITEM}
    >
      {doc.phase === "error" && !policy
        ? <ErrorState compact error={doc.loadFailure} onRetry={doc.reload} />
        : (
          <Row label={tr("gitsettings.agentsMayUse")} hint={tr("gitsettings.agentsMayUseHint")}>
            <Toggle
              on={policy?.agentsMayUseService ?? false}
              disabled={!policy}
              label={tr("gitsettings.agentsMayUse")}
              onChange={(on) => doc.set({ agentsMayUseService: on })}
            />
          </Row>
        )}
      <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
    </Section>
  );
}
