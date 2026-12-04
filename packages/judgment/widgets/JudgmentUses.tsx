import { useId, useState } from "react";
import { Badge, Button, ChevronDownIcon, Select, Switch, Textarea, TextInput, type BadgeTone } from "@polyth/web/ui";
import { EmptyState, NumberField, ResetLink, Row, Section, Seg, SizeStepper } from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import ModelPicker from "@polyth/models/model-picker";
import type { JudgmentConfig } from "../src/types.ts";
import type { JudgmentProviderOption } from "../src/settings.ts";
import type { JudgmentUseConfig, JudgmentUseDescriptor, JudgmentUseParam, JudgmentUseValue } from "../src/uses.ts";

type Level = "global" | "project";
type ConfigEdit = (config: Partial<JudgmentConfig>) => Partial<JudgmentConfig>;

/** Rewrites one use's stored entry; an empty entry (and an empty `uses`) is removed rather than saved. */
function editUse(config: Partial<JudgmentConfig>, id: string, patch: (entry: JudgmentUseConfig) => JudgmentUseConfig): Partial<JudgmentConfig> {
  const { uses: current, ...rest } = config;
  const uses = { ...current };
  const next = patch({ ...uses[id] });
  const params = next.params && Object.keys(next.params).length ? next.params : undefined;
  const entry: JudgmentUseConfig = { ...(next.enabled !== undefined ? { enabled: next.enabled } : {}), ...(params ? { params } : {}) };
  if (Object.keys(entry).length) uses[id] = entry; else delete uses[id];
  return Object.keys(uses).length ? { ...rest, uses } : rest;
}
const setParam = (id: string, paramId: string, value: JudgmentUseValue | undefined): ConfigEdit => (config) => editUse(config, id, (entry) => {
  const { [paramId]: _old, ...others } = entry.params ?? {};
  return { ...entry, params: value === undefined ? others : { ...others, [paramId]: value } };
});
const setEnabled = (id: string, value: boolean | undefined): ConfigEdit => (config) => editUse(config, id, ({ enabled: _old, ...entry }) => ({ ...entry, ...(value === undefined ? {} : { enabled: value }) }));
const setScope = (scope: string, target: { providerId: string; modelId: string } | undefined): ConfigEdit => (config) => {
  const { scopes: current, ...rest } = config;
  const scopes = { ...current };
  if (target) scopes[scope] = target; else delete scopes[scope];
  return Object.keys(scopes).length ? { ...rest, scopes } : rest;
};

interface UsesProps {
  uses: JudgmentUseDescriptor[];
  level: Level;
  /** The settings being edited at this level. */
  config: Partial<JudgmentConfig>;
  /** All projects' settings; what a project inherits. */
  global: Partial<JudgmentConfig>;
  /** Whether Judgment itself is on for this level. */
  judgmentOn: boolean;
  routes: JudgmentProviderOption[];
  /** Name of the model the page route would use, for the "Automatic" caption. */
  automaticModel?: string;
  /** Whether the page's route runs on this server; long-evidence uses then need their own hosted model. */
  localRoute?: boolean;
  /** Change the edited level's draft; the autosave document sends it. `typing` waits for blur. */
  commit: (edit: ConfigEdit, options?: { typing?: boolean }) => void;
  /** A text or slider control took focus: a change from elsewhere waits. */
  hold: () => void;
  release: () => void;
  /** Send a typed or dragged value now. */
  flush: () => void;
}

export default function JudgmentUses({ uses, level, config, global, judgmentOn, routes, automaticModel, localRoute = false, commit, hold, release, flush }: UsesProps) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const base = useId();

  const modelChoices = routes.filter((entry) => entry.status === "available").flatMap((entry) => entry.models);
  const stored = (id: string): JudgmentUseConfig | undefined => config.uses?.[id];
  const inherited = (id: string): JudgmentUseConfig | undefined => level === "project" ? global.uses?.[id] : undefined;
  const effectiveValue = (use: JudgmentUseDescriptor, param: JudgmentUseParam): JudgmentUseValue =>
    stored(use.id)?.params?.[param.id] ?? inherited(use.id)?.params?.[param.id] ?? param.default;

  const control = (use: JudgmentUseDescriptor, param: JudgmentUseParam) => {
    const value = effectiveValue(use, param), label = `${use.title}: ${param.label}`;
    const put = (next: JudgmentUseValue, typing = false) => commit(setParam(use.id, param.id, next), { typing });
    switch (param.kind) {
      // A threshold being dragged is not a decision yet: it is sent on release.
      case "probability": return <div className="judgment-use-stepper" onPointerUp={flush} onKeyUp={flush} onClick={flush} onBlur={flush}>
        <SizeStepper label={label} unit="%" min={0} max={100} step={1} value={Math.round(Number(value) * 100)}
          onChange={(percent) => put(Math.round(percent) / 100, true)} />
      </div>;
      case "integer": return <NumberField label={label} {...(param.unit ? { unit: param.unit } : {})} min={param.min} max={param.max} value={Number(value)}
        onCommit={(next) => put(next)} />;
      case "boolean": return <Switch label={label} checked={value === true} onChange={(next) => put(next)} />;
      case "choice": return param.options.length <= 3
        ? <Seg<string> label={label} value={String(value)} options={param.options.map((option) => [option.value, option.label])} onChange={(next) => put(next)} />
        : <Select label={label} ariaLabel={label} value={String(value)} options={param.options} onChange={(next) => put(next)} />;
      case "text": {
        const common = { "aria-label": label, value: String(value), maxLength: param.maxLength, onFocus: hold, onBlur: release };
        return param.multiline
          ? <Textarea {...common} rows={Math.min(8, Math.max(3, String(value).split("\n").length))} onChange={(event) => put(event.target.value, true)} />
          : <TextInput {...common} onChange={(event) => put(event.target.value, true)} />;
      }
    }
  };

  const card = (use: JudgmentUseDescriptor) => {
    const id = `${base}-${use.id}`, panel = `${id}-panel`;
    const own = stored(use.id), inheritedOn = inherited(use.id)?.enabled;
    const on = own?.enabled ?? inheritedOn ?? use.defaultEnabled;
    const expanded = on && judgmentOn && !!open[use.id];
    const overridden = level === "project" && own?.enabled !== undefined;
    const target = config.scopes?.[use.scope] ?? (level === "project" ? global.scopes?.[use.scope] : undefined);
    const ownTarget = config.scopes?.[use.scope];
    const chosen = target ? modelChoices.find((model) => model.providerID === target.providerId && model.modelID === target.modelId) : undefined;
    // Only the two facts worth a glance get a pill: a use the local model can answer, and a use the current route cannot serve.
    const onLocal = target ? !!routes.find((entry) => entry.provider.id === target.providerId)?.local : localRoute;
    const evidence: [BadgeTone, string] | undefined = use.evidence === "short" ? ["info", tr("judgment.uses.fitsLocalModel")]
      : onLocal ? ["warning", tr("judgment.uses.needsHostedModel")] : undefined;
    const foot = judgmentOn && (on || level === "project");
    return <div key={use.id} className="judgment-use" data-on={on || undefined} data-open={expanded || undefined} data-settings-item={`judgment.use.${use.id}`}>
      <div className="judgment-use-head" data-autosave-row>
        <div className="judgment-use-text">
          <span className="judgment-use-title"><strong id={`${id}-title`}>{use.title}</strong>
            {evidence && <Badge tone={evidence[0]}>{evidence[1]}</Badge>}</span>
          <span className="judgment-use-description ui-meta">{use.description}</span>
          <span className="judgment-use-effect ui-meta"><em>{tr("judgment.uses.whatPolythDoes")}</em> {use.effect}</span>
        </div>
        <Switch labelledBy={`${id}-title`} checked={on} disabled={!judgmentOn} onChange={(value) => commit(setEnabled(use.id, value))} />
      </div>
      {foot && <div className="judgment-use-foot">
        {on && <Button size="sm" variant="ghost" className="judgment-use-toggle" iconEnd={ChevronDownIcon} aria-expanded={expanded} aria-controls={panel}
          aria-label={tr("judgment.uses.optionsFor", { title: use.title })} onClick={() => setOpen((current) => ({ ...current, [use.id]: !current[use.id] }))}>{tr("judgment.uses.options")}</Button>}
        {level === "project" && <span className="judgment-use-origin ui-meta" data-overridden={overridden || undefined}>{overridden ? tr("judgment.uses.setForProject") : tr("judgment.uses.sameAsAllProjects")}</span>}
        {overridden && <ResetLink label={tr("judgment.uses.useAllProjectsSetting")} onClick={() => commit(setEnabled(use.id, undefined))} />}
      </div>}
      {expanded && <div className="judgment-use-options" id={panel}>
        {use.params.map((param) => {
          const hasOwn = own?.params?.[param.id] !== undefined;
          return <Row key={param.id} label={param.label} layout={param.kind === "text" ? "stacked" : "inline"} {...(param.hint ? { hint: param.hint } : {})}>
            <span className="judgment-use-control">
              {control(use, param)}
              {hasOwn && <ResetLink label={level === "project" ? tr("judgment.uses.useAllProjectsValue") : tr("judgment.uses.useDefault")}
                onClick={() => commit(setParam(use.id, param.id, undefined))} />}
            </span>
          </Row>;
        })}
        <Row label={tr("judgment.uses.model")} hint={target ? tr("judgment.uses.modelAlways", { model: chosen?.name ?? target.modelId })
          : automaticModel ? tr("judgment.uses.modelFollowsNow", { model: automaticModel }) : tr("judgment.uses.modelFollows")} layout="inline">
          <span className="judgment-use-control">
            <fieldset aria-label={tr("judgment.uses.modelAria", { title: use.title })} disabled={!modelChoices.length}>
              <ModelPicker models={modelChoices} {...(target?.providerId && target.modelId ? { value: { providerID: target.providerId, modelID: target.modelId } } : {})}
                onPick={(model) => commit(setScope(use.scope, model ? { providerId: model.providerID, modelId: model.modelID } : undefined))} />
            </fieldset>
            {ownTarget && <ResetLink label={tr("judgment.uses.followModelSetting")} onClick={() => commit(setScope(use.scope, undefined))} />}
          </span>
        </Row>
      </div>}
    </div>;
  };

  return <Section itemId="judgment.uses" title={tr("judgment.uses.title")}
    hint={tr("judgment.uses.hint")}>
    {!judgmentOn && uses.length > 0 && <p className="judgment-uses-note" role="status">{tr("judgment.uses.offNote")}</p>}
    {uses.length
      ? <div className="judgment-uses" data-off={!judgmentOn || undefined}>{uses.map(card)}</div>
      : <EmptyState compact icon="circle-check" title={tr("judgment.uses.emptyTitle")} body={tr("judgment.uses.emptyBody")} />}
  </Section>;
}
