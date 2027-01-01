import type {
  ComposerMode,
  ComposerSessionCreatedHook,
  ComposerSessionStartExtension,
  OnboardingBadge,
  PackageOnboardingSpotlightStep,
  ShellIntroStepContribution,
  Unregister,
  WebNotificationHandle,
  WebNotificationInput,
  WebNotificationPatch,
  WebPackageHost,
} from "@polyth/web-sdk";
import { listRegisteredCapabilities } from "../capabilities.ts";
import { registerProjectContext } from "./projectContext.ts";

function noopUnregister(): void {}

type HostNotifications = NonNullable<WebPackageHost["notifications"]>;

/**
 * A package's view of the shared notification stack. Its ids live in its own
 * namespace (`<package>:<id>`), so it can replace, update or dismiss only what
 * it showed — never the host's or another package's — and everything it left
 * on screen goes when the package is disposed. Handles report the package's
 * own id back.
 */
function scopeNotifications(
  ownerPackageId: string,
  notifications: HostNotifications,
  isDisposed: () => boolean,
): { api: HostNotifications; dispose(): void } {
  const live = new Set<string>();
  let anonymous = 0;
  const full = (id: string) => `${ownerPackageId}:${id}`;
  const forget = (id: string) => { live.delete(id); };
  const refused = (id: string): WebNotificationHandle => ({ id, update: () => {}, dismiss: () => {} });
  const update = (id: string, patch: WebNotificationPatch): boolean => {
    if (isDisposed() || !live.has(id)) return false;
    return notifications.update(full(id), patch);
  };
  const dismiss = (id: string): void => {
    if (!live.has(id)) return;
    forget(id);
    notifications.dismiss(full(id));
  };
  const api: HostNotifications = {
    show(input: WebNotificationInput): WebNotificationHandle {
      const id = input.id ?? `n${++anonymous}`;
      if (isDisposed()) {
        console.warn(`[polyth] package "${ownerPackageId}" attempted notifications.show after disposal`);
        return refused(id);
      }
      live.add(id);
      const onDismiss = input.onDismiss;
      notifications.show({
        ...input,
        id: full(id),
        onDismiss: (reason) => {
          forget(id);
          onDismiss?.(reason);
        },
      });
      return { id, update: (patch) => { update(id, patch); }, dismiss: () => dismiss(id) };
    },
    update,
    dismiss,
  };
  return {
    api,
    dispose() {
      for (const id of [...live]) dismiss(id);
    },
  };
}

/**
 * One activation-scoped host for a single owner package. Every registration
 * made through this host is tracked and disposed with the activation.
 * After dispose, later register attempts are ignored and do not mutate live
 * registries.
 */
export function createPackageActivation(
  ownerPackageId: string,
  host: WebPackageHost,
): {
  host: WebPackageHost;
  dispose(): void;
} {
  const unregisters = new Set<Unregister>();
  let disposed = false;

  const track = (unregister: Unregister): Unregister => {
    if (disposed) {
      unregister();
      return noopUnregister;
    }
    let live = true;
    const wrapped: Unregister = () => {
      if (!live) return;
      live = false;
      unregisters.delete(wrapped);
      unregister();
    };
    unregisters.add(wrapped);
    return wrapped;
  };

  const reject = (api: string): Unregister => {
    console.warn(`[polyth] package "${ownerPackageId}" attempted ${api} after disposal`);
    return noopUnregister;
  };

  const ownsCapability = (id: string): boolean =>
    listRegisteredCapabilities().some((capability) => capability.id === id && capability.ownerPackageId === ownerPackageId);

  const markdown = host.markdown;
  const pages = host.pages;
  const projectTemplates = host.projectTemplates;
  const notifications = host.notifications
    ? scopeNotifications(ownerPackageId, host.notifications, () => disposed)
    : null;
  const scoped: WebPackageHost = {
    ...host,
    ...(notifications ? { notifications: notifications.api } : {}),
    slots: {
      list: host.slots.list,
      ...(host.slots.subscribe ? { subscribe: host.slots.subscribe } : {}),
      register: (registration) => {
        if (disposed) return reject("slots.register");
        return track(host.slots.register({
          ...registration,
          ownerPackageId,
          ...(registration.projectAffinity
            ? { meta: { ...(registration.meta ?? {}), projectAffinity: registration.projectAffinity } }
            : {}),
        }));
      },
    },
    widgets: {
      register: (pluginId, definition) => {
        if (disposed) return reject("widgets.register");
        return track(host.widgets.register(pluginId, { ...definition, ownerPackageId }));
      },
      registerPlugin: (plugin) => {
        if (disposed) return reject("widgets.registerPlugin");
        return track(host.widgets.registerPlugin({
          ...plugin,
          ownerPackageId,
          widgets: plugin.widgets?.map((widget) => ({ ...widget, ownerPackageId })),
        }));
      },
    },
    surfaces: {
      register: (definition) => {
        if (disposed) return reject("surfaces.register");
        return track(host.surfaces.register({ ...definition, ownerPackageId }));
      },
      // A read, not a grant: a package offering a way into another package's
      // window has to know whether that window exists.
      ...(host.surfaces.has ? { has: (surfaceId: string) => host.surfaces.has!(surfaceId) } : {}),
    },
    ...(pages
      ? {
          pages: {
            register: (definition) => {
              if (disposed) return reject("pages.register");
              return track(pages.register({ ...definition, ownerPackageId }));
            },
            // A read, not a grant: a package that offers a way into another
            // package's page has to know whether that page exists yet.
            ...(pages.has ? { has: (pageId: string) => pages.has!(pageId) } : {}),
          },
        }
      : {}),
    ...(projectTemplates
      ? {
          projectTemplates: {
            register: (definition) => {
              if (disposed) return reject("projectTemplates.register");
              return track(projectTemplates.register({ ...definition, ownerPackageId }));
            },
            // A read, not a grant.
            ...(projectTemplates.of ? { of: (projectId: string) => projectTemplates.of!(projectId) } : {}),
          },
        }
      : {}),
    capabilities: {
      register: (definition) => {
        if (disposed) return reject("capabilities.register");
        return track(host.capabilities.register({ ...definition, ownerPackageId }));
      },
      notify: () => host.capabilities.notify(),
      // A package places only the capabilities it registered itself.
      placement: (id) => ownsCapability(id) ? host.capabilities.placement?.(id) ?? null : null,
      place: (id, tier) => {
        if (!disposed && ownsCapability(id)) host.capabilities.place?.(id, tier);
      },
      subscribePlacement: (listener) => track(host.capabilities.subscribePlacement?.(listener) ?? (() => {})),
    },
    settings: {
      registerPage: (definition) => {
        if (disposed) return reject("settings.registerPage");
        return track(host.settings.registerPage({ ...definition, packageId: ownerPackageId }));
      },
      registerItems: (items) => {
        if (disposed) return reject("settings.registerItems");
        return track(host.settings.registerItems(
          items.map((item) => ({ ...item, ownerPackageId })),
        ));
      },
    },
    ...(markdown
      ? {
          markdown: {
            registerFence: (registration) => {
              if (disposed) return reject("markdown.registerFence");
              return track(markdown.registerFence({ ...registration, ownerPackageId }));
            },
            ...(markdown.registerFenceAction
              ? {
                  registerFenceAction: (action) => {
                    if (disposed) return reject("markdown.registerFenceAction");
                    return track(markdown.registerFenceAction!({ ...action, ownerPackageId }));
                  },
                }
              : {}),
            ...(markdown.fenceActions ? { fenceActions: markdown.fenceActions } : {}),
            ...(markdown.subscribeFenceActions ? { subscribeFenceActions: markdown.subscribeFenceActions } : {}),
          },
        }
      : {}),
    preferences: {
      register: (id, adapter) => {
        if (disposed) return reject("preferences.register");
        return track(host.preferences.register(id, adapter));
      },
    },
    ...(host.onboarding
      ? {
          onboarding: {
            registerTour: (tour) => {
              if (disposed) return reject("onboarding.registerTour");
              return track(host.onboarding!.registerTour(tour));
            },
            ...(host.onboarding.registerShellIntroStep
              ? {
                  registerShellIntroStep: (step: ShellIntroStepContribution) => {
                    if (disposed) return reject("onboarding.registerShellIntroStep");
                    return track(host.onboarding!.registerShellIntroStep!(step));
                  },
                }
              : {}),
            // Opening is a one-shot (nothing to dispose); a disabled package opens nothing.
            ...(host.onboarding.openTour
              ? { openTour: (packageId: string, options?: Parameters<NonNullable<NonNullable<WebPackageHost["onboarding"]>["openTour"]>>[1]) => !disposed && host.onboarding!.openTour!(packageId, options) }
              : {}),
            ...(host.onboarding.spotlight
              ? {
                  spotlight: (
                    steps: readonly PackageOnboardingSpotlightStep[],
                    options?: Parameters<NonNullable<NonNullable<WebPackageHost["onboarding"]>["spotlight"]>>[1],
                  ) => !disposed && host.onboarding!.spotlight!(steps, options),
                }
              : {}),
            // A package's guide links stop opening anything when it leaves.
            ...(host.onboarding.guideLink
              ? {
                  guideLink: (id: string, open: () => boolean) => {
                    if (disposed) return reject("onboarding.guideLink");
                    return track(host.onboarding!.guideLink!(id, () => !disposed && open()));
                  },
                }
              : {}),
            ...(host.onboarding.guidePlace
              ? {
                  guidePlace: (id: string, open: () => boolean) => {
                    if (disposed) return reject("onboarding.guidePlace");
                    return track(host.onboarding!.guidePlace!(id, () => !disposed && open()));
                  },
                }
              : {}),
            ...(host.onboarding.device ? { device: host.onboarding.device } : {}),
            ...(host.onboarding.loadDrawings ? { loadDrawings: host.onboarding.loadDrawings } : {}),
            // A package's "New" marks leave with it.
            ...(host.onboarding.badge
              ? {
                  badge: (badge: OnboardingBadge) => {
                    if (disposed) return reject("onboarding.badge");
                    return track(host.onboarding!.badge!(badge));
                  },
                }
              : {}),
          },
        }
      : {}),
    projectSettings: {
      list: host.projectSettings.list,
      subscribe: host.projectSettings.subscribe,
      ...(host.projectSettings.open ? { open: host.projectSettings.open } : {}),
      register: (contribution) => {
        if (disposed) return reject("projectSettings.register");
        return track(host.projectSettings.register({ ...contribution, ownerPackageId }));
      },
    },
    projectContext: {
      register: (contribution) => {
        if (disposed) return reject("projectContext.register");
        return track(registerProjectContext(contribution, ownerPackageId));
      },
    },
    reducers: {
      register: (eventType, reducer) => {
        if (disposed) return reject("reducers.register");
        return track(host.reducers.register(eventType, reducer));
      },
    },
    ...(host.diagnostics ? {
      diagnostics: {
        snapshot: host.diagnostics.snapshot,
        subscribe: (listener: Parameters<NonNullable<WebPackageHost["diagnostics"]>["subscribe"]>[0]) => {
          if (disposed) return reject("diagnostics.subscribe");
          return track(host.diagnostics!.subscribe(listener));
        },
      },
    } : {}),
    sessions: {
      ...host.sessions,
      subscribeEvents: (listener) => {
        if (disposed) return reject("sessions.subscribeEvents");
        return track(host.sessions.subscribeEvents(listener));
      },
      ...(host.sessions?.claimListing ? {
        claimListing: (purpose: string) => {
          if (disposed) return reject("sessions.claimListing");
          return track(host.sessions.claimListing!(purpose));
        },
      } : {}),
      ...(host.sessions?.contributeProjectStatus ? {
        contributeProjectStatus: (source) => {
          if (disposed) return reject("sessions.contributeProjectStatus");
          return track(host.sessions.contributeProjectStatus!(source));
        },
      } : {}),
      ...(host.sessions?.registerKind ? {
        registerKind: (kind) => {
          if (disposed) return reject("sessions.registerKind");
          return track(host.sessions.registerKind!({ ...kind, ownerPackageId }));
        },
      } : {}),
      ...(host.sessions?.registerNoticeOpener ? {
        registerNoticeOpener: (opener) => {
          if (disposed) return reject("sessions.registerNoticeOpener");
          return track(host.sessions.registerNoticeOpener!({ ...opener, ownerPackageId }));
        },
      } : {}),
      ...(host.sessions?.registerGrouping ? {
        registerGrouping: (grouping) => {
          if (disposed) return reject("sessions.registerGrouping");
          return track(host.sessions.registerGrouping!(grouping));
        },
      } : {}),
      ...(host.sessions?.registerContainers ? {
        registerContainers: (containers) => {
          if (disposed) return reject("sessions.registerContainers");
          return track(host.sessions.registerContainers!(containers));
        },
      } : {}),
    },
    ...(host.conversation?.registerSelectionAction ? {
      conversation: {
        ...host.conversation,
        registerSelectionAction: (action) => {
          if (disposed) return reject("conversation.registerSelectionAction");
          return track(host.conversation.registerSelectionAction!(action));
        },
      },
    } : {}),
    workbench: {
      ...host.workbench,
      profiles: {
        ...host.workbench.profiles,
        register: (definition) => {
          if (disposed) return reject("workbench.profiles.register");
          return track(host.workbench.profiles.register({ ...definition, ownerPackageId }));
        },
      },
    },
    resources: {
      ...host.resources,
      registerProvider: (provider) => {
        if (disposed) return reject("resources.registerProvider");
        return track(host.resources.registerProvider(provider));
      },
    },
    ...(host.composer
      ? {
          composer: {
            listAddMenuItems: host.composer.listAddMenuItems,
            listPasteHandlers: host.composer.listPasteHandlers,
            subscribe: (listener) => {
              if (disposed) return reject("composer.subscribe");
              return track(host.composer!.subscribe(listener));
            },
            registerAddMenuItem: (item) => {
              if (disposed) return reject("composer.registerAddMenuItem");
              return track(host.composer!.registerAddMenuItem(item));
            },
            registerPasteHandler: (handler) => {
              if (disposed) return reject("composer.registerPasteHandler");
              return track(host.composer!.registerPasteHandler(handler));
            },
            ...(host.composer.registerSessionCreatedHook
              ? {
                  registerSessionCreatedHook: (hook: ComposerSessionCreatedHook) => {
                    if (disposed) return reject("composer.registerSessionCreatedHook");
                    return track(host.composer!.registerSessionCreatedHook!(hook));
                  },
                }
              : {}),
            ...(host.composer.registerSessionStartExtension
              ? {
                  registerSessionStartExtension: (extension: ComposerSessionStartExtension) => {
                    if (disposed) return reject("composer.registerSessionStartExtension");
                    return track(host.composer!.registerSessionStartExtension!(extension));
                  },
                }
              : {}),
            ...(host.composer.listSessionCreatedHooks
              ? { listSessionCreatedHooks: host.composer.listSessionCreatedHooks }
              : {}),
            ...(host.composer.registerMode
              ? {
                  registerMode: (mode: ComposerMode) => {
                    if (disposed) return reject("composer.registerMode");
                    return track(host.composer!.registerMode!(mode));
                  },
                }
              : {}),
            ...(host.composer.listModes ? { listModes: host.composer.listModes } : {}),
            ...(host.composer.setMode ? { setMode: host.composer.setMode } : {}),
            ...(host.composer.activeMode ? { activeMode: host.composer.activeMode } : {}),
          },
        }
      : {}),
  };

  return {
    host: scoped,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const unregister of [...unregisters].reverse()) unregister();
      unregisters.clear();
      notifications?.dispose();
    },
  };
}
