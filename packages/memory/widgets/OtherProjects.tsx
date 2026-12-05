// The projects a "only the ones I choose" cross-project setting allows: one
// checkbox per project the person can open, read from their own Space view.
import { useEffect, useState } from "react";
import { memoryApi } from "../src/client.ts";
import type { MemoryOtherProjectDto } from "../src/contracts.ts";
import type { Translate } from "./i18n.ts";
import { Check } from "./ui.tsx";

export default function OtherProjects({ projectId, chosen, disabled, translate: t, onChange }: {
  projectId: string;
  chosen: readonly string[];
  disabled?: boolean;
  translate: Translate;
  onChange(next: string[]): void;
}) {
  const [projects, setProjects] = useState<MemoryOtherProjectDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    memoryApi.otherProjects(projectId, controller.signal).then(
      (result) => setProjects(result.projects),
      () => { if (!controller.signal.aborted) setFailed(true); },
    );
    return () => controller.abort();
  }, [projectId]);

  const picked = new Set(chosen);
  // An id this person cannot see (another member's private project) is kept:
  // it is theirs to choose, and it grants nothing to anyone who can't open it.
  const toggle = (id: string, on: boolean) => onChange(on ? [...chosen.filter((entry) => entry !== id), id] : chosen.filter((entry) => entry !== id));

  return (
    <div className="memory-other-projects" role="group" aria-label={t("memory.policy.crossChosen")}>
      {failed ? <p className="memory-help" role="alert">{t("memory.policy.crossProjectsFailed")}</p>
        : !projects ? <p className="memory-help" role="status">{t("memory.loading")}</p>
          : !projects.length ? <p className="memory-help">{t("memory.policy.crossNone")}</p>
            : (
              <>
                <ul className="memory-other-projects-list">
                  {projects.map((project) => (
                    <li key={project.id}>
                      <Check checked={picked.has(project.id)} onChange={(on) => toggle(project.id, on)} disabled={disabled} label={project.name} />
                    </li>
                  ))}
                </ul>
                {!projects.some((project) => picked.has(project.id)) && <p className="memory-help memory-other-projects-empty">{t("memory.policy.crossNoneChosen")}</p>}
              </>
            )}
    </div>
  );
}
