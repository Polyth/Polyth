import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { SettingsNavigationTarget, WebPackageHost } from "@polyth/web-sdk";
import { Button, Notice, Skeleton, confirmAlert } from "../../../apps/web/src/components/ui/index.ts";
import {
  defineSettingsDocument, DisclosureRow, ErrorState, ItemList, PageHead, Section, Seg, SettingsConflictNote, SettingsTabs,
  useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { BUILTIN_ROLE_IDS, isBuiltinRole, isCustomRole, type OrchestrationState, type RoutingPolicy, type RoutingRole } from "../src/contracts.ts";
import {
  forgetModels, getPolicy, getState, previewPolicy, recommendPolicy, resetPolicy, savePolicy, subagentRuleEnabled,
} from "./client.ts";
import { policiesEqual, policyOf } from "./helpers.ts";
import NowTab from "./NowTab.tsx";
import RolesTab from "./RolesTab.tsx";
import SafeguardsTab from "./SafeguardsTab.tsx";

type TabId = "now" | "roles" | "safeguards";
const REFOCUS_MS = 30_000;
const PREVIEW_MS = 400;

// The policy autosaves; the rest of the answer (statuses, shortlist, agent
// text) is read-only and follows the newest answer the server gave.
let latest: OrchestrationState | null = null;
/** Harness names from the quick policy read, until the live facts arrive. */
let policyHarnesses: OrchestrationState["harnesses"] = [];
/** Moves when a write starts or ends, so a slower read cannot undo it. */
let writes = 0;
const latestListeners = new Set<() => void>();
const subscribeLatest = (listener: () => void) => {
  latestListeners.add(listener);
  return () => { latestListeners.delete(listener); };
};
const readLatest = () => latest;

function adopt(next: OrchestrationState) {
  latest = next;
  for (const listener of [...latestListeners]) listener();
  return { value: policyOf(next.policy), revision: next.policy.revision };
}

async function write(request: () => Promise<OrchestrationState>) {
  writes += 1;
  try {
    return adopt(await request());
  } finally {
    writes += 1;
  }
}

/** A custom role reaches agents only with a name and a "when to use it". */
const isIncompleteRole = (role: RoutingRole): boolean =>
  isCustomRole(role.id) && (!role.label?.trim() || !role.when?.trim());

const incompleteRoleMessage = (): string =>
  `${tr("orchestration.roles.customDefault")}: ${tr("orchestration.roles.name")}, ${tr("orchestration.roles.when")}`;

// Agents read the role rules, so typed text is sent when the person leaves the
// field. The document loads from the quick policy read, so the page opens at
// once; the page reads the live facts (use, quota, statuses) beside it.
export const routingPolicySpec = defineSettingsDocument<RoutingPolicy>({
  id: "orchestration.routing-policy",
  load: async () => {
    const { policy, harnesses } = await getPolicy();
    policyHarnesses = harnesses;
    return { value: policyOf(policy), revision: policy.revision };
  },
  save: (policy, expectedRevision) => write(() => savePolicy(policy, String(expectedRevision))),
  validate: (policy) => policy.roles.some(isIncompleteRole) ? incompleteRoleMessage() : null,
  longText: ["roles"],
  textCommit: "blur",
  labels: () => ({
    mode: tr("orchestration.mode.title"),
    roles: tr("orchestration.tabs.roles"),
    quotaCeiling: tr("orchestration.safe.quota"),
    overPaceCeiling: tr("orchestration.safe.overPace"),
    whenExhausted: tr("orchestration.safe.exhausted"),
    maxChildren: tr("orchestration.safe.parallel"),
    excluded: tr("orchestration.safe.excluded"),
  }),
});

const tabForItem = (itemId?: string): TabId | null => {
  if (!itemId) return null;
  if (itemId.startsWith("orchestration.role")) return "roles";
  if (/quota|over-pace|exhausted|max-children|excluded/.test(itemId)) return "safeguards";
  if (itemId.includes("agent-text")) return "now";
  return null;
};

function HowItWorks({ mode }: { mode: "auto" | "roles" }) {
  const [open, setOpen] = useState(false);
  const steps = mode === "roles"
    ? [tr("orchestration.how.roles1"), tr("orchestration.how.roles2"), tr("orchestration.how.roles3")]
    : [tr("orchestration.how.auto1"), tr("orchestration.how.auto2"), tr("orchestration.how.auto3")];
  return (
    <ItemList>
      <DisclosureRow label={tr("orchestration.how.title")} open={open} onToggle={() => setOpen((v) => !v)} rowId="orchestration.how">
        <ol className="orch-steps">
          {steps.map((text, i) => (
            <li key={i}><span className="orch-step-n" aria-hidden="true">{i + 1}</span><span>{text}</span></li>
          ))}
        </ol>
      </DisclosureRow>
    </ItemList>
  );
}

export default function OrchestrationSettingsPage({ host, settingsTarget }: { host: WebPackageHost; settingsTarget?: SettingsNavigationTarget | undefined }) {
  const doc = useSettingsDocument(routingPolicySpec);
  const saved = useSyncExternalStore(subscribeLatest, readLatest, readLatest);
  const draft = doc.value ?? null;
  const [preview, setPreview] = useState<OrchestrationState | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  /** The last facts read failed; shown only while there is no answer at all. */
  const [factsError, setFactsError] = useState<{ cause: unknown } | null>(null);
  const [tab, setTab] = useState<TabId>(() => tabForItem(settingsTarget?.itemId) ?? "now");
  const [tabChosen, setTabChosen] = useState(() => tabForItem(settingsTarget?.itemId) !== null);
  const [ruleOn, setRuleOn] = useState(true);
  const [openRequest, setOpenRequest] = useState<{ id: string; n: number } | null>(null);
  const [filling, setFilling] = useState(false);
  const [fillError, setFillError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const docRef = useRef(doc);
  docRef.current = doc;
  const lastLoad = useRef(0);

  const dirty = !!doc.saved && !!draft && !policiesEqual(draft, doc.saved);

  /** Read the live facts; the document merges the policy in them with unconfirmed edits. */
  const load = useCallback(async (background = false) => {
    if (background) setRefreshing(true);
    // A retry shows the loading rows again, not the old error.
    setFactsError(null);
    lastLoad.current = Date.now();
    const before = writes;
    try {
      const next = await getState();
      if (writes === before) docRef.current.applyRemote(adopt(next));
      // A write's own answer replaces this one; until then it beats nothing.
      else if (!latest) adopt(next);
    } catch (cause) {
      // The last answer stays on screen; Refresh tries again.
      setFactsError({ cause });
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    // The document reads the policy at once; the facts load beside it.
    void load();
    void subagentRuleEnabled().then(setRuleOn);
  }, [load]);

  const mode = draft?.mode;
  useEffect(() => {
    if (mode && !tabChosen) setTab(mode === "roles" ? "roles" : "now");
  }, [mode === undefined]);

  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState === "hidden") return;
      if (Date.now() - lastLoad.current >= REFOCUS_MS) void load(true);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [load]);

  // Resolve the unconfirmed draft on the server so statuses and picks stay live.
  const seq = useRef(0);
  useEffect(() => {
    const mine = ++seq.current;
    if (!draft || !dirty) { setPreview(null); setPreviewing(false); return; }
    setPreviewing(true);
    const timer = setTimeout(() => {
      previewPolicy(draft).then((result) => {
        if (seq.current === mine) { setPreview(result); setPreviewing(false); }
      }, () => { if (seq.current === mine) setPreviewing(false); });
    }, PREVIEW_MS);
    return () => clearTimeout(timer);
  }, [draft, dirty]);

  const edit = (next: RoutingPolicy, opts?: { typing?: boolean }) => {
    setResetError(null);
    doc.set(() => next, opts);
  };

  const reset = async () => {
    if (!await confirmAlert(tr("orchestration.safe.resetConfirm"), {
      title: tr("orchestration.safe.resetTitle"),
      confirmLabel: tr("orchestration.safe.reset"),
      destructive: true,
    })) return;
    setResetting(true);
    setResetError(null);
    try {
      const next = await write(resetPolicy);
      // Reset also drops a draft the server never accepted.
      docRef.current.applyRemote(next);
      docRef.current.resolve("roles", "theirs");
      docRef.current.set(() => next.value);
    } catch (cause) {
      setResetError(host.errors.friendly(tr("orchestration.save.error"), cause));
    } finally {
      setResetting(false);
    }
  };
  const refresh = () => {
    forgetModels();
    void load(true);
    void subagentRuleEnabled().then(setRuleOn);
  };
  const fill = async () => {
    if (!draft) return;
    setFilling(true);
    setFillError(null);
    try {
      const suggestion = await recommendPolicy();
      const builtin = suggestion.roles.filter((role) => isBuiltinRole(role.id))
        .sort((a, b) => BUILTIN_ROLE_IDS.indexOf(a.id as never) - BUILTIN_ROLE_IDS.indexOf(b.id as never));
      docRef.current.set((current) => ({ ...current, mode: "roles", roles: [...builtin, ...current.roles.filter((role) => isCustomRole(role.id))] }));
    } catch (cause) {
      setFillError(host.errors.friendly(tr("orchestration.roles.fillError"), cause));
    } finally {
      setFilling(false);
    }
  };

  const view = preview ?? saved;
  const now = Date.now();
  const tabs = useMemo(() => [
    { id: "now", label: tr("orchestration.tabs.now") },
    { id: "roles", label: tr("orchestration.tabs.roles") },
    { id: "safeguards", label: tr("orchestration.tabs.safeguards") },
  ], [saved === null]);

  if (doc.phase === "error") {
    return (
      <div className="orch-page">
        <PageHead blurb={tr("orchestration.page.blurb")} />
        <ErrorState title={tr("orchestration.load.error")} error={doc.loadFailure} onRetry={doc.reload} />
      </div>
    );
  }
  if (!draft) {
    return (
      <div className="orch-page" aria-busy="true">
        <PageHead blurb={tr("orchestration.page.blurb")} />
        <div className="orch-skeleton" aria-hidden="true">
          {[0, 1, 2].map((n) => <Skeleton key={n} shape="block" height={52} />)}
        </div>
      </div>
    );
  }

  const inactiveNote = draft.mode === "auto" && tab === "safeguards";
  return (
    <div className="orch-page">
      <PageHead blurb={tr("orchestration.page.blurb")} />
      <div className="orch-notices">
        {!ruleOn && (
          <Notice tone="warning" actions={<Button size="sm" onClick={() => host.navigation.openSettingsPage("behavior")}>{tr("orchestration.notice.openBehavior")}</Button>}>
            {tr("orchestration.notice.behaviorOff")}
          </Notice>
        )}
        {saved && !saved.routingAvailable && <Notice tone="info">{tr("orchestration.notice.usageOff")}</Notice>}
        {doc.invalid && <Notice tone="warning" role="alert">{doc.invalid}</Notice>}
        {resetError && <Notice tone="error" role="alert">{resetError}</Notice>}
        <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      </div>
      <Section title={tr("orchestration.mode.title")} itemId="orchestration.mode">
        <div className="orch-seg">
          <Seg
            label={tr("orchestration.mode.title")}
            value={draft.mode}
            options={[["auto", tr("orchestration.mode.auto")], ["roles", tr("orchestration.mode.roles")]]}
            onChange={(mode) => edit({ ...draft, mode })}
          />
        </div>
        <p className="orch-hint">{draft.mode === "roles" ? tr("orchestration.mode.rolesHint") : tr("orchestration.mode.autoHint")}</p>
        <HowItWorks mode={draft.mode} />
      </Section>
      <SettingsTabs
        tabs={tabs}
        value={tab}
        onChange={(id) => { setTab(id as TabId); setTabChosen(true); }}
        label={tr("orchestration.tabs.label")}
        idBase="orchestration-tabs"
      >
        {tab === "now" && !view && factsError && (
          <ErrorState title={tr("orchestration.now.loadError")} error={factsError.cause} onRetry={() => void load()} />
        )}
        {tab === "now" && (view || !factsError) && (
          <NowTab
            state={view}
            draft={draft}
            setDraft={edit}
            loading={!view}
            refreshing={refreshing}
            ceiling={draft.quotaCeiling}
            overPaceCeiling={draft.mode === "roles" ? draft.overPaceCeiling : null}
            now={now}
            onRefresh={refresh}
            onOpenRole={(id) => { setTab("roles"); setTabChosen(true); setOpenRequest({ id, n: Date.now() }); }}
          />
        )}
        {tab === "roles" && (
          <RolesTab
            draft={draft}
            setDraft={edit}
            resolvedRoles={view?.roles ?? []}
            pending={previewing || (!view && factsError === null)}
            ceiling={draft.quotaCeiling}
            now={now}
            openRequest={openRequest}
            onFill={() => void fill()}
            filling={filling}
            fillError={fillError}
            onTextFocus={() => doc.hold("roles")}
            onTextBlur={() => doc.release("roles")}
            onSwitchMode={() => edit({ ...draft, mode: "roles" })}
          />
        )}
        {tab === "safeguards" && (
          <SafeguardsTab
            draft={draft}
            setDraft={edit}
            harnesses={view?.harnesses ?? policyHarnesses}
            onReset={() => void reset()}
            busy={resetting || (doc.unsaved && !doc.invalid)}
            rolesOnlyNote={inactiveNote ? (
              <p className="orch-inline-note ui-meta">
                {tr("orchestration.roles.inactive")}{" "}
                <button type="button" className="orch-link" onClick={() => edit({ ...draft, mode: "roles" })}>{tr("orchestration.roles.switch")}</button>
              </p>
            ) : null}
          />
        )}
      </SettingsTabs>
    </div>
  );
}
