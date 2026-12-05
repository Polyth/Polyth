// The autosave documents behind Settings → Google: one per own account (on or
// off in this Space) and one for the policy that lets agents use the Space's
// service accounts. The OAuth client is credential entry and stays a form.
import { useEffect, useRef } from "react";
import type { createApiTransport } from "@polyth/web-sdk";
import { useSettingsDocument, type SettingsDocumentSpec, type SettingsSnapshot } from "../../../apps/web/src/components/settings/parts.tsx";
import type { GoogleAccountDto } from "../src/accounts.ts";
import type { Translate } from "./i18n.ts";

type Api = ReturnType<typeof createApiTransport>;
interface Envelope<T> { ok: boolean; data: T }
interface Listed { accounts: GoogleAccountDto[]; policy: PolicyRecord }

export interface PolicyRecord { agentsMayUseService: boolean; revision?: number }

export const accountRecord = (account: GoogleAccountDto): SettingsSnapshot<{ enabled: boolean }> =>
  ({ value: { enabled: account.enabled === true }, revision: account.revision ?? 0 });

export const policyRecord = (policy: PolicyRecord): SettingsSnapshot<{ agentsMayUseService: boolean }> =>
  ({ value: { agentsMayUseService: policy.agentsMayUseService }, revision: policy.revision ?? 0 });

export function accountSpec(api: Api, t: Translate, accountId: string): SettingsDocumentSpec<{ enabled: boolean }> {
  return {
    id: `google.account.${accountId}`,
    load: async () => {
      const account = (await api.get<Envelope<Listed>>("/api/google")).data.accounts.find((item) => item.id === accountId);
      if (!account) throw Object.assign(new Error(t("google.error.unavailable")), { status: 404, code: "not-found" });
      return accountRecord(account);
    },
    save: async (value, expectedRevision) => accountRecord((await api.put<Envelope<GoogleAccountDto>>(
      `/api/google/accounts/${encodeURIComponent(accountId)}`, { enabled: value.enabled, expectedRevision })).data),
    labels: () => ({ enabled: t("google.accounts.useInSpace") }),
  };
}

export function policySpec(api: Api, t: Translate): SettingsDocumentSpec<{ agentsMayUseService: boolean }> {
  return {
    id: "google.policy",
    load: async () => policyRecord((await api.get<Envelope<Listed>>("/api/google")).data.policy),
    save: async (value, expectedRevision) => policyRecord((await api.put<Envelope<PolicyRecord>>(
      "/api/google/policy", { agentsMayUseService: value.agentsMayUseService, expectedRevision })).data),
    labels: () => ({ agentsMayUseService: t("google.service.agentsMayUse") }),
  };
}

/** A document whose first read is the record the page already listed, so a
 *  row never reads on its own. A later read (a conflict) asks the server. */
export function useListedDocument<T extends object>(spec: SettingsDocumentSpec<T>, listed: SettingsSnapshot<T>) {
  const held = useRef<SettingsSnapshot<T> | undefined>(listed);
  const doc = useSettingsDocument<T>({ ...spec, load: () => {
    const first = held.current;
    held.current = undefined;
    return first ? Promise.resolve(first) : spec.load();
  } });
  // Runs after the document opened: one that was already open never reads it.
  useEffect(() => { held.current = undefined; }, []);
  // The page read the list again (a sign-in, a disconnect).
  useEffect(() => { doc.applyRemote(listed); }, [listed.revision, doc.phase]);
  return doc;
}
