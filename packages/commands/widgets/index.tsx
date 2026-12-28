import "./commands-settings.css";
import "./skill-catalog.css";
import { defineWebPackage, type FileActionsContext } from "@polyth/web-sdk";
import CommandsPage from "./CommandsPage.tsx";
import { renderSkillOfFile } from "./SkillFileControl.tsx";
import SkillsPage from "./SkillsPage.tsx";
export default defineWebPackage((host) => () => {
  const t = host.ui.locale.translate;
  const commands = host.settings.registerPage({
    id: "commands",
    packageId: "commands",
    label: t("settings.commandsindex.commandsLabel"),
    group: "Agents",
    icon: "command",
    order: 50,
    partOf: "tools",
    component: CommandsPage,
    settingsItems: [
      { id: "commands.catalog", pageId: "commands", label: t("settings.commandspage.slashCommands"), description: t("settings.commandsindex.slashDescription"), keywords: ["slash", "action", "prompt", "custom", "built-in"], focusTarget: "commands.catalog" },
      { id: "commands.snippets", pageId: "commands", label: t("settings.commandspage.snippets"), description: t("settings.commandsindex.snippetsDescription"), keywords: ["snippet", "alias", "composer", "text"], focusTarget: "commands.snippets" },
    ],
  });
  const skills = host.settings.registerPage({
    id: "skills",
    packageId: "commands",
    label: t("settings.commandsindex.skillsLabel"),
    group: "Agents",
    icon: "knowledge",
    order: 40,
    partOf: "tools",
    component: SkillsPage,
    settingsItems: [
      { id: "skills.catalog", pageId: "skills", label: t("settings.commandsindex.agentSkillsLabel"), description: t("settings.commandsindex.skillsDescription"), keywords: ["skill", "slash", "action", "instruction", "project", "space", "agent"], focusTarget: "skills.catalog" },
      { id: "skills.browse", pageId: "skills", label: t("settings.commandsindex.skillCatalogLabel"), description: t("settings.commandsindex.skillCatalogDescription"), keywords: ["catalog", "marketplace", "install", "browse", "repository", "github", "source", "harness"], focusTarget: "skills.browse" },
    ],
  });
  const skillOfFile = host.slots.register({
    slot: "files.file.actions",
    id: "commands.skill",
    order: 10,
    render: (context) => renderSkillOfFile(host, context as unknown as FileActionsContext),
  });
  return () => { skillOfFile(); skills(); commands(); };
});
