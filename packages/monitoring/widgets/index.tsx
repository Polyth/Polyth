import { defineWebPackage, type WebPackageHost } from "@polyth/web-sdk";
import { MonitoringView } from "./MonitoringView.tsx";
import { monitoringSettingsWords, monitoringWords } from "./strings.ts";
import "./styles.css";
import "./widget.css";
import { MonitoringWidget } from "./MonitoringWidget.tsx";
import { MonitoringWidgetSettings } from "./WidgetSettings.tsx";
import { hiddenIn, loadProjectScope, subscribeProjectScope } from "./projectScope.ts";

/** Read how Monitoring sits in each project the person opens. */
function followActiveProject(host: WebPackageHost): () => void {
  let seen: string | null = null;
  const check = () => {
    const projectId = host.store.getSnapshot().activeProjectId;
    if (projectId === seen) return;
    seen = projectId;
    // Unreadable (an older server, no access): Monitoring stays as it was.
    if (projectId) loadProjectScope(projectId).catch(() => undefined);
  };
  check();
  return host.store.subscribe(check);
}

export default defineWebPackage((host) => () => {
  const t = monitoringWords(host.ui.locale.get());
  const title = t("Monitoring", "Моніторинг");
  const off = [
    host.widgets.registerPlugin({
      id: "monitoring",
      name: title,
      widgets: [{
        id: "monitoring.machine",
        title: t("Monitoring", "Моніторинг"),
        description: t("Is the machine OK at a glance: a summary, scales, charts or the rhythm of the week",
          "Чи все гаразд із машиною з першого погляду: підсумок, шкали, графіки або ритм тижня"),
        kind: "widget",
        defaultSlot: "workspace.main",
        supportedSlots: ["workspace.main", "workspace.left", "workspace.right", "workspace.bottom"],
        category: title,
        capabilities: ["monitoring"],
        defaultSize: { w: 6, h: 6 },
        recommendedSize: { w: 6, h: 6 },
        minSize: { w: 2, h: 3 },
        maxSize: { w: 12, h: 14 },
        audience: "standard",
        scope: "workspace",
        resizable: true,
        duplicatable: true,
        defaultVisible: false,
        panelSizes: ["compact", "standard", "wide", "large"],
        panelDefaultSize: "standard",
        render: (context) => <MonitoringWidget {...context} host={host} />,
        settingsRender: (context) => <MonitoringWidgetSettings {...context} host={host} />,
      }],
    }),
    host.surfaces.register({
      id: "monitoring", title, description: t("Is the machine OK, and if not, why", "Чи все гаразд із комп’ютером, а якщо ні, то чому"),
      capabilityId: "monitoring", order: 56,
      component: (props) => <MonitoringView {...props} host={host} />,
      presentation: { kind: "workspace", defaultRatio: 0.6, minWidth: 320, preferredMaxWidth: 1100, keepAlive: false, escape: "close" },
    }),
    host.settings.registerPage({
      id: "monitoring", label: title, group: "Code", icon: "activity", order: 50, words: monitoringSettingsWords,
      component: () => <MonitoringView host={host} presentation="settings" />,
      settingsItems: [{ id: "monitoring.access", pageId: "monitoring", label: t("What agents can read", "Що можуть читати агенти"),
        focusTarget: "monitoring.access", keywords: ["monitoring", "sysadmin", "hosts", "logs", "permissions", "моніторинг", "дозволи"] }],
    }),
    host.workbench.profiles.register({
      id: "sysadmin", label: t("System administration", "Адміністрування"), order: 35,
      description: t("Diagnose hosts with an agent and explicit access policy", "Діагностика хостів з агентом і явними дозволами"),
      sessionPurpose: "sysadmin",
      defaultLayout: { surfaces: [{ surface: "session", region: "primary", active: true }, { surface: "monitoring", region: "end", active: true }] },
      presentation: { text: "code" },
    }),
    host.capabilities.register({
      id: "monitoring", label: title, plainDescription: t("Inspect host resources, services and logs", "Перевіряйте ресурси хостів, служби й журнали"),
      keywords: ["monitoring", "sysadmin", "hosts", "ssh", "logs", "tail", "моніторинг"], standardTier: "technical", standardRank: 35,
      defaultRails: { operations: "right" },
      open: () => host.navigation.openWorkspacePane("monitoring"),
      // Hidden in a project where the person turned it off; everywhere else as before.
      available: () => !hiddenIn(host.store.getSnapshot().activeProjectId),
    }),
    subscribeProjectScope(() => host.capabilities.notify()),
    followActiveProject(host),
  ];
  return () => off.toReversed().forEach((dispose) => dispose());
});
