// What an option of a question looks like: the agent's own Markdown, drawn by
// the renderer of its answers. It is not part of the conversation, so package
// blocks that act there stay plain code here.
import { withoutSessionLinks, type QuestionOption } from "@polyth/contracts";
import { MarkdownDoc } from "../markdown/render.tsx";
import { previewMarkdown } from "../questionSerializers.ts";
import { tr } from "../i18n/index.ts";

export type QuestionResourceContext = { projectId: string; sessionId: string | null; repositoryId?: string };

export default function QuestionPreview({ option, id, active = false, resourceContext }: {
  option: QuestionOption & { preview: string };
  id: string;
  /** The one shown beside the options where there is room for one. */
  active?: boolean;
  resourceContext?: QuestionResourceContext;
}) {
  // Plain words, as on the option itself.
  const label = withoutSessionLinks(option.label);
  return (
    <div
      id={id}
      className="question-preview"
      role="group"
      aria-label={tr("questioncards.previewOf", { option: label })}
      data-for={option.value}
      {...(active ? { "data-active": "" } : {})}
    >
      <div className="question-preview-name ui-meta" aria-hidden="true" dir="auto">{label}</div>
      <div className="question-preview-body" dir="auto">
        <MarkdownDoc text={previewMarkdown(option.preview)} keyBase={id} {...(resourceContext ? { resourceContext } : {})} />
      </div>
    </div>
  );
}
