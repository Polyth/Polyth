import { useEffect, useMemo, useState } from "react";
import type { HarnessRosterItem, Project } from "@polyth/contracts";
import type { ContextSourceReport, ContextSourceState } from "@polyth/plugins";
import { createApiTransport, type WebPackageHost } from "@polyth/web-sdk";
import {
  defineSettingsDocument,
  DisclosureRow,
  EmptyState,
  ErrorState,
  ItemList,
  PageHead,
  Row,
  Section,
  Seg,
  SettingsConflictNote,
  Toggle,
  useSettingsDocument,
} from "../../../apps/web/src/components/settings/parts.tsx";
import {
  approxTokens,
  CONTEXT_POLICY_PATH,
  CONTEXT_REPORT_PATH,
  FULL_PROFILE_ID,
  MAX_PROFILES,
  profileFor,
  type ContextPolicyDoc,
  type ContextPolicySnapshot,
  type ContextReport,
} from "../src/types.ts";
import {
  addProfile,
  groupByOwner,
  removeProfile,
  replaceProfile,
  totalCost,
  withAssignment,
  withOwnerRule,
  withSourceRule,
  type OwnerGroup,
} from "./model.ts";
import ClaudeConnectorsRow from "./ClaudeConnectorsRow.tsx";
import { compactCount, contextStrings, fill, ownerName, type ContextStrings } from "./strings.ts";

/** The policy plus the read-only fact whether this person may change it. */
type PolicyRecord = Pick<ContextPolicyDoc, "profiles" | "assignments"> & { shortSubagents: boolean; canManage: boolean };

const api = createApiTransport();

const record = (answer: ContextPolicySnapshot) => ({
  value: {
    profiles: answer.policy.profiles,
    assignments: answer.policy.assignments,
    shortSubagents: answer.policy.subagentStart !== "full",
    canManage: answer.canManage,
  },
  revision: answer.policy.revision,
});

let currentLocale: () => string = () => "en";

const policySpec = defineSettingsDocument<PolicyRecord>({
  id: "context.policy",
  load: async () => record(await api.get<ContextPolicySnapshot>(CONTEXT_POLICY_PATH)),
  save: async ({ profiles, assignments, shortSubagents }, expectedRevision) => record(await api.put<ContextPolicySnapshot>(CONTEXT_POLICY_PATH, {
    policy: { profiles, assignments, ...(shortSubagents ? {} : { subagentStart: "full" as const }) },
    expectedRevision,
  })),
  labels: () => {
    const t = contextStrings(currentLocale());
    return { profiles: t.sectionProfile, assignments: t.sectionScope, shortSubagents: t.sectionSubagents };
  },
});

const KIND_LABEL: Record<ContextSourceReport["kind"], keyof ContextStrings> = {
  behavior: "kindBehavior",
  instruction: "kindInstruction",
  skill: "kindSkill",
  tool: "kindTool",
  context: "kindContext",
  extension: "kindExtension",
  "mcp-server": "kindMcp",
};


const tokens = (t: ContextStrings, chars: number): string => fill(t.tokens, { count: compactCount(approxTokens(chars)) });

export default function ContextSettingsPage({ host }: { host: WebPackageHost }) {
  const t = contextStrings(host.ui.locale.get());
  currentLocale = () => host.ui.locale.get();
  const doc = useSettingsDocument(policySpec);
  const { Button, Select, TextInput } = host.ui.components;

  const [projects, setProjects] = useState<Project[]>([]);
  const [harnesses, setHarnesses] = useState<HarnessRosterItem[]>([]);
  const [projectId, setProjectId] = useState("");
  const [harnessId, setHarnessId] = useState("");
  const [report, setReport] = useState<ContextReport | null>(null);
  const [reportError, setReportError] = useState<unknown>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    void api.get<Project[]>("/api/projects").then(setProjects).catch(() => {});
    void api.get<HarnessRosterItem[]>("/api/harnesses/roster").then(setHarnesses).catch(() => {});
  }, []);

  // Sizes depend on the scope (a harness decides how skills are delivered),
  // not on the profile: the page works states out itself from the draft.
  useEffect(() => {
    let live = true;
    const query = new URLSearchParams();
    if (projectId) query.set("projectId", projectId);
    if (harnessId) query.set("harnessId", harnessId);
    setReportError(null);
    void api.get<ContextReport>(`${CONTEXT_REPORT_PATH}?${query}`)
      .then((answer) => { if (live) setReport(answer); })
      .catch((error: unknown) => { if (live) setReportError(error); });
    return () => { live = false; };
  }, [projectId, harnessId]);

  const draft = doc.value;
  const policy = useMemo<ContextPolicyDoc | null>(
    () => draft ? { revision: 0, profiles: draft.profiles, assignments: draft.assignments } : null,
    [draft],
  );

  if (doc.phase === "error" || reportError) {
    return (
      <section className="context-settings">
        <PageHead blurb={t.pageBlurb} />
        <ErrorState title={t.unavailable} error={doc.loadFailure ?? reportError} onRetry={doc.reload} />
      </section>
    );
  }
  if (!draft || !policy || !report) {
    return (
      <section className="context-settings">
        <PageHead blurb={t.pageBlurb} />
        <EmptyState title={t.loading} busy />
      </section>
    );
  }

  const canManage = draft.canManage;
  const scope = { ...(projectId ? { projectId } : {}), ...(harnessId ? { harnessId } : {}) };
  const effective = profileFor(policy, scope);
  // The profile being edited follows the scope until the person picks one.
  const edited = editId === FULL_PROFILE_ID
    ? undefined
    : policy.profiles.find((profile) => profile.id === editId) ?? (editId === null ? effective : undefined);
  const groups = groupByOwner(report.sources, edited);
  const total = totalCost(groups);
  const whole = Math.max(1, total.chars + total.deferredChars + total.savedChars);

  const save = (next: ContextPolicyDoc): void => doc.set({ profiles: next.profiles, assignments: next.assignments });
  const profileOptions = [
    { value: FULL_PROFILE_ID, label: t.full },
    ...policy.profiles.map((profile) => ({ value: profile.id, label: profile.name })),
  ];
  const inheritOptions = [{ value: "", label: t.inherit }, ...profileOptions];
  const profileName = (id: string | undefined): string =>
    policy.profiles.find((profile) => profile.id === id)?.name ?? t.full;

  const create = (): void => {
    const added = addProfile(policy, t.newProfileName, edited);
    if (!added) return;
    save(added.policy);
    setEditId(added.id);
  };

  const stateOptions = (lazy: boolean): Array<[ContextSourceState, string]> => lazy
    ? [["on", t.stateOn], ["lazy", t.stateLazy], ["off", t.stateOff]]
    : [["on", t.stateOn], ["off", t.stateOff]];
  const stateLabel = (state: OwnerGroup["state"]): string =>
    state === "mixed" ? t.stateMixed : state === "lazy" ? t.stateLazy : state === "off" ? t.stateOff : t.stateOn;
  const toggle = (owner: string): void => setOpen((current) => {
    const next = new Set(current);
    if (!next.delete(owner)) next.add(owner);
    return next;
  });

  return (
    <section className="context-settings">
      <PageHead blurb={t.pageBlurb} />
      {!canManage ? <p className="context-settings__note ui-meta" role="note">{t.readOnly}</p> : null}

      <Section title={t.sectionScope} hint={t.scopeHint} itemId="prompt-context.profiles">
        <Row label={t.spaceProfile}>
          <div className="context-settings__actions">
            <Select
              label={t.spaceProfile}
              value={policy.assignments.space}
              disabled={!canManage}
              onChange={(space: string) => save({ ...policy, assignments: { ...policy.assignments, space } })}
              options={profileOptions}
            />
          </div>
        </Row>
        <Row label={t.project}>
          <div className="context-settings__actions">
            <Select
              label={t.project}
              searchable
              value={projectId}
              onChange={(value: string) => { setProjectId(value); setEditId(null); }}
              options={[{ value: "", label: t.anyProject }, ...projects.map((project) => ({ value: project.id, label: project.name }))]}
            />
            {projectId ? (
              <Select
                label={t.projectProfile}
                value={policy.assignments.projects[projectId] ?? ""}
                disabled={!canManage}
                onChange={(value: string) => save(withAssignment(policy, "projects", projectId, value))}
                options={inheritOptions}
              />
            ) : null}
          </div>
        </Row>
        <Row label={t.harness}>
          <div className="context-settings__actions">
            <Select
              label={t.harness}
              value={harnessId}
              onChange={(value: string) => { setHarnessId(value); setEditId(null); }}
              options={[{ value: "", label: t.anyHarness }, ...harnesses.map((row) => ({ value: row.identity.id, label: row.identity.name }))]}
            />
            {harnessId ? (
              <Select
                label={t.harnessProfile}
                value={policy.assignments.harnesses[harnessId] ?? ""}
                disabled={!canManage}
                onChange={(value: string) => save(withAssignment(policy, "harnesses", harnessId, value))}
                options={inheritOptions}
              />
            ) : null}
          </div>
        </Row>
        <p className="context-settings__note ui-meta">{fill(t.effective, { profile: profileName(effective?.id) })}</p>
      </Section>

      <Section title={t.sectionSubagents} itemId="prompt-context.subagents">
        <Row label={t.shortSubagents} hint={t.shortSubagentsHint}>
          <Toggle
            label={t.shortSubagents}
            on={draft.shortSubagents}
            disabled={!canManage}
            onChange={(shortSubagents) => doc.set({ shortSubagents })}
          />
        </Row>
      </Section>

      <Section title={t.sectionProfile}>
        <Row label={t.editing}>
          <div className="context-settings__actions">
            <Select
              label={t.editing}
              value={edited?.id ?? FULL_PROFILE_ID}
              onChange={setEditId}
              options={profileOptions}
            />
            <Button size="sm" disabled={!canManage || policy.profiles.length >= MAX_PROFILES} onClick={create}>
              {t.newProfile}
            </Button>
            {edited ? (
              <Button
                size="sm"
                disabled={!canManage}
                onClick={() => { save(removeProfile(policy, edited.id)); setEditId(null); }}
              >
                {t.deleteProfile}
              </Button>
            ) : null}
          </div>
        </Row>
        {edited ? (
          <Row label={t.name}>
            <TextInput
              uiSize="sm"
              aria-label={t.name}
              value={edited.name}
              maxLength={60}
              disabled={!canManage}
              onChange={(event: { target: { value: string } }) =>
                doc.set({ profiles: replaceProfile(policy, { ...edited, name: event.target.value }).profiles }, { typing: true })}
              onBlur={() => doc.flush()}
            />
          </Row>
        ) : (
          <p className="context-settings__note ui-meta">
            {policy.profiles.length >= MAX_PROFILES ? fill(t.profileLimit, { max: MAX_PROFILES }) : t.fullNote}
          </p>
        )}
        <SettingsConflictNote conflicts={doc.conflicts} onResolve={doc.resolve} />
      </Section>

      <Section title={t.sectionSize} hint={t.sizeHint}>
        <div className="context-settings__bar" aria-hidden="true">
          <span data-part="prompt" style={{ flexGrow: total.chars / whole }} />
          <span data-part="demand" style={{ flexGrow: total.deferredChars / whole }} />
          <span data-part="out" style={{ flexGrow: total.savedChars / whole }} />
        </div>
        <ul className="context-settings__legend ui-meta">
          <li><span className="context-settings__swatch" data-part="prompt" aria-hidden="true" />{t.inPrompt}<strong>{tokens(t, total.chars)}</strong></li>
          <li><span className="context-settings__swatch" data-part="demand" aria-hidden="true" />{t.onDemand}<strong>{tokens(t, total.deferredChars)}</strong></li>
          <li><span className="context-settings__swatch" data-part="out" aria-hidden="true" />{t.keptOut}<strong>{tokens(t, total.savedChars)}</strong></li>
        </ul>
        <ClaudeConnectorsRow host={host} />
      </Section>

      <Section title={t.sectionSources} hint={t.sourcesHint} itemId="prompt-context.sources">
        <ItemList label={t.sectionSources}>
          {groups.map((group) => {
            const name = ownerName(group.owner, t);
            const changeable = canManage && edited !== undefined && !group.locked;
            return (
              <DisclosureRow
                key={group.owner}
                rowId={`context.owner.${group.owner}`}
                label={name}
                value={(
                  <span className="context-settings__group-value">
                    {tokens(t, group.chars)} · {group.locked ? t.locked : stateLabel(group.state)}
                  </span>
                )}
                open={open.has(group.owner)}
                onToggle={() => toggle(group.owner)}
              >
                {!group.locked && group.views.length > 1 ? (
                  <Row label={fill(t.allOf, { owner: name })} hint={fill(t.sourceCount, { count: group.views.length })}>
                    <Seg
                      label={fill(t.allOf, { owner: name })}
                      value={group.state === "mixed" ? "on" : group.state}
                      disabled={!changeable}
                      options={stateOptions(group.lazy)}
                      onChange={(state) => edited && save(replaceProfile(policy, withOwnerRule(edited, group.owner, report.sources, state)))}
                    />
                  </Row>
                ) : null}
                {group.views.map(({ source, state, cost }) => {
                  const size = [
                    t[KIND_LABEL[source.kind]],
                    tokens(t, state === "off" ? cost.savedChars : cost.chars),
                    ...(cost.deferredChars ? [`${t.onDemand.toLowerCase()} ${tokens(t, cost.deferredChars)}`] : []),
                    ...(source.locked ? [source.kind === "mcp-server" ? t.mcpHint : t.lockedHint] : []),
                  ].join(" · ");
                  return (
                    <Row key={source.id} label={source.title} hint={size} disabled={state === "off"}>
                      {source.locked ? (
                        <span className="ui-meta">{t.locked}</span>
                      ) : (
                        <Seg
                          label={source.title}
                          value={state}
                          disabled={!changeable}
                          options={stateOptions(source.lazy)}
                          onChange={(next) => edited && save(replaceProfile(policy, withSourceRule(edited, source, next)))}
                        />
                      )}
                    </Row>
                  );
                })}
              </DisclosureRow>
            );
          })}
        </ItemList>
      </Section>
    </section>
  );
}
