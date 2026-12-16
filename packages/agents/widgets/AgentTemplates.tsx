import { tr } from "../../../apps/web/src/i18n/index.ts";
import { BotIcon, ChevronRightIcon, Icon } from "../../../apps/web/src/components/ui/index.ts";
import { AGENT_ICONS } from "./AgentGlyph.tsx";
import type { AgentIconId } from "../src/agentPrompt.ts";
import { AGENT_TEMPLATES, type AgentTemplate } from "./agentModel.ts";

type OnTemplate = (template: AgentTemplate) => void;

/** Ready-made agents to start from: a name, a job and a schedule. Everyday
 *  ones first; the ones that work on a code repository fold away. */
export function TemplateGrid({ onTemplate }: { onTemplate: OnTemplate }) {
  return (
    <>
      <Templates templates={AGENT_TEMPLATES.everyday} onTemplate={onTemplate} />
      <details className="agents-templates-more">
        <summary>
          <Icon icon={ChevronRightIcon} size="sm" />
          {tr("agents.templatesForDevelopers")}
        </summary>
        <Templates templates={AGENT_TEMPLATES.developer} onTemplate={onTemplate} />
      </details>
    </>
  );
}

function Templates({ templates, onTemplate }: { templates: readonly AgentTemplate[]; onTemplate: OnTemplate }) {
  return (
    <div className="agents-templates">
      {templates.map((template) => (
        <button
          type="button"
          key={template.id}
          className="agents-template"
          aria-label={tr("agents.useTemplateValue", { name: template.name() })}
          onClick={() => onTemplate(template)}
        >
          <span className="agents-template-glyph" data-color={template.color ?? "neutral"} aria-hidden="true">
            <Icon icon={AGENT_ICONS[template.icon as AgentIconId] ?? BotIcon} size="md" />
          </span>
          <span className="agents-template-copy">
            <strong>{template.name()}</strong>
            <span>{template.description()}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
