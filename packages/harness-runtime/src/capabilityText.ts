import { join } from "node:path";
import type { HarnessProvisioningPlan } from "@polyth/contracts";

/** The server-owned agent tool (`polyth.skill-read`) that reads a prompt-delivered skill by name. */
const SKILLS_TOOL_NAME = "polyth_read_skill";

/** Render the canonical, already-scoped plan without discovering native files.
 * Keep the controller's ordering and trust decisions. Prompt projection delivers
 * skill instructions, not a claim of native skill installation or isolation. */
export function renderCapabilityText(plan: HarnessProvisioningPlan): string | undefined {
  const sections: string[] = [];
  // Skills read on demand share one compact catalog, one line each, placed
  // where the first of them comes in the plan: every prompt pays for each
  // line, so the "how to load it" sentence is said once, not per skill.
  const catalog: string[] = [];
  let catalogAt = -1;
  // The pointer is only honest when this same plan hands the model the reader.
  const readsSkills = plan.items.some((item) =>
    item.mode !== "unsupported" && item.capability.kind === "tool" && item.capability.name === SKILLS_TOOL_NAME);
  let readerUsed = false;
  let filesUsed = false;
  for (const item of plan.items) {
    if (item.mode === "unsupported") continue;
    const capability = item.capability;
    switch (capability.kind) {
      case "instruction":
        if (capability.text.trim()) sections.push(capability.text);
        break;
      case "skill": {
        if (item.mode !== "prompt") continue;
        // A skill stored with its files is read on demand, as a native harness
        // would: a long catalog skill must not weigh on every prompt.
        const summary = oneLine(capability.description);
        const label = capability.title && capability.title !== capability.name
          ? `\`${capability.name}\` (${oneLine(capability.title)})` : `\`${capability.name}\``;
        if (capability.bundleDir) {
          filesUsed = true;
        } else if (readsSkills) {
          readerUsed = true;
        } else {
          sections.push([`## Skill: ${capability.title}`, capability.description, capability.instructions]
            .filter((part) => part.trim()).join("\n\n"));
          break;
        }
        if (catalogAt < 0) catalogAt = sections.push("") - 1;
        catalog.push(capability.bundleDir
          ? `- ${label}${summary ? `: ${summary}` : ""} (read \`${join(capability.bundleDir, "SKILL.md")}\`)`
          : `- ${label}${summary ? `: ${summary}` : ""}`);
        break;
      }
      case "context":
        if (item.mode !== "prompt") continue;
        sections.push(`## Context: ${capability.title}\n\n${capability.text}`);
        break;
    }
  }
  if (catalogAt >= 0) {
    const how = [
      readerUsed ? `load a listed skill's instructions with the \`${SKILLS_TOOL_NAME}\` tool (its name in backticks)` : "",
      filesUsed ? "read the SKILL.md named on its line (paths in it are relative to its folder)" : "",
    ].filter(Boolean).join(", or ");
    sections[catalogAt] = `## Skills\n\nBefore using a skill, ${how}, and follow it.\n\n${catalog.join("\n")}`;
  }
  return sections.length ? sections.join("\n\n") : undefined;
}

const oneLine = (text: string | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();
