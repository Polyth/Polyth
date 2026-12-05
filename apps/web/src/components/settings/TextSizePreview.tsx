// Appearance → Text: a small window drawn with the sizes the window uses right
// now, so every text size is seen where it lands instead of guessed from its
// name. Each sample reads the same published size variable as the surface it
// stands for (uiPrefs.ts / settings.ts), so it can never disagree with them.
// The row a person points at or focuses lights its sample (`lit`); pointing
// at a sample lights it too (`onLight`), and clicking it opens that size's
// own row (`onPick`).
import type { PointerEvent, MouseEvent } from "react";
import { Icon } from "../../icons.tsx";
import { tr } from "../../i18n/index.ts";
import { useStore } from "../../store.ts";
import "./TextSizePreview.css";

/** The sample under an event target (text nodes and the gaps between
 *  samples have none). */
function partAt(target: EventTarget | null): string | null {
  const element = target as Partial<Element> | null;
  const sample = element?.closest?.("[data-text-part]") as HTMLElement | null | undefined;
  return sample?.dataset.textPart ?? null;
}

/** `parts` maps each sample's settings item id to its row's name, shown as
 *  the sample's tooltip. */
export function TextSizePreview({ lit, parts, onLight, onPick }: {
  lit: string | null;
  parts: Readonly<Record<string, string>>;
  onLight: (item: string | null) => void;
  onPick: (item: string) => void;
}) {
  // The person's own project names, the thing they came here to resize.
  const projectNames = useStore((state) => {
    const projects = state.projectRegistry.projects;
    const active = projects.find((candidate) => candidate.id === state.activeProjectId) ?? projects[0];
    const other = projects.find((candidate) => candidate !== active);
    return `${active?.name || "Polyth"}\n${other?.name || ""}`;
  });
  const [projectName, otherProjectName] = projectNames.split("\n");
  const sample = (item: string, className: string) => ({
    className: `${className}${lit === item ? " is-lit" : ""}`,
    "data-text-part": item,
    title: parts[item],
  });
  return (
    // The rows carry the names, values and keyboard access; the picture is a
    // pointer shortcut and is hidden from assistive technology.
    <div className="settings-text-preview" aria-hidden="true" data-lit={lit ? "true" : undefined}>
      <div
        className="settings-text-preview-window"
        onPointerOver={(event: PointerEvent) => onLight(partAt(event.target))}
        onPointerLeave={() => onLight(null)}
        onClick={(event: MouseEvent) => {
          const item = partAt(event.target);
          if (item) onPick(item);
        }}
      >
        <div className="settings-text-preview-nav">
          <div {...sample("appearance.subheaderFontSize", "settings-text-preview-project")}>
            <Icon.files />
            <span data-private="">{projectName}</span>
          </div>
          <div {...sample("appearance.fontSize", "settings-text-preview-chat is-current")}>
            {tr("settings.pages.textPreviewChatOne")}
          </div>
          <div {...sample("appearance.fontSize", "settings-text-preview-chat")}>
            {tr("settings.pages.textPreviewChatTwo")}
          </div>
          <div {...sample("appearance.subheaderFontSize", "settings-text-preview-project")}>
            <Icon.files />
            <span data-private="">{otherProjectName || tr("settings.pages.textPreviewProjectTwo")}</span>
          </div>
        </div>
        <div className="settings-text-preview-main">
          <div {...sample("appearance.headerFontSize", "settings-text-preview-title")}>
            {tr("settings.pages.textPreviewTitle")}
          </div>
          <div {...sample("appearance.chatFontSize", "settings-text-preview-message")}>
            {tr("settings.pages.textPreviewMessage")}
          </div>
          <div {...sample("appearance.editorFontSize", "settings-text-preview-code")}>
            <span className="settings-text-preview-keyword">const</span> size = 16;
          </div>
          <div {...sample("appearance.terminalFontSize", "settings-text-preview-terminal")}>
            $ npm test
          </div>
        </div>
      </div>
    </div>
  );
}
