# Package structure requirements

Load this when creating a package, adding a delivery form (workspace ↔ managed),
changing a package's manifest/version/widget catalog, or reviewing a package
repository. Host facts below are source-inspected against
`packages/plugins/src/{managedManifest,managedRegistry,trustedServerEntry,uiBundle,confineBundle}.ts`;
re-check those files if behavior seems to differ.

## 0. Containment: a package is one removable folder

Every package is **removable** unless it is listed in `FRAMEWORK_PACKAGES`
(`scripts/test/packageRemovability.test.ts`, each with a reason). New packages
are removable by default; making one framework is a reviewed decision, used
only for host seams and services so many features build on them that a
separate folder would be fiction (contracts, session, plugins, models, git,
terminal, …).

A removable package must satisfy all of these. The test enforces 1–3 and the
folder rules below them.

1. **Nothing outside its folder names it.** The host (`apps/*`,
   `packages/server`, framework packages, `scripts/`) reaches it only through
   generic seams: discovery (`polyth.serverEntry` / `polyth.webEntry` /
   `./i18n` exports), UI slots and widget areas, web-sdk registrations,
   server services resolved lazily by key (`host.services.get`). A host file
   may not import its modules, CSS or translation catalogs, not even
   type-only, and not by relative `../../packages/<id>/` paths. Nor does a
   host table place it: the package declares where it goes itself (rail mark
   = `polyth.descriptor.icon`; Settings = the page's `group`, `order` and
   `icon`; fresh phone Workspace = a widget's `panelDefaultRanks`), and the
   placement guard in the same test rejects its id in those host tables.
2. **Dependents declare it.** Another package that genuinely builds on it
   lists it in `package.json` `dependencies`; removing the dependency then
   visibly removes or breaks only its declared dependents. Prefer a service
   key plus a local structural type over importing a removable package's
   types. **Web code is bundled per package** (`apps/web/buildPackages.ts`):
   a module of package A imported by package B is copied into B's bundle
   unless the shell itself imports it, so module-level state (a registry,
   listeners, a cached preference) splits into two copies that never see each
   other. A seam one package fills and another reads keeps that state in a
   page-wide store under a `Symbol.for` key (see
   `packages/harness-runtime/widgets/sharedPageState.ts`), and its test
   imports the module twice (`?bundle=a`, `?bundle=b`) to prove it.
3. **Its data lives under its id.** Deployment-wide files go under
   `packageDataDir(host)` (`<dataDir>/packages/<id>`), Space data under
   `host.spaceStorage(ctx).packageDir(host.pluginId)`. Never write into
   `host.storageDir` directly; files that once lived there are moved with
   `adoptLegacyPackageData(host, [...])` (rename once, never overwrite).
   **Renaming a workspace package** (its folder is its id): list the old ids
   in `package.json` `polyth.formerIds` (≤8, never an id that is installed).
   At boot, before packages register, the server moves each
   `<root>/<former>` data directory (deployment, every Space, every person's
   storage and vault) to `<root>/<id>` when the target is free, and moves
   project include/exclude choices (`composition.packageOverrides`) to the
   new id (`packages/server/src/packageRename.ts`,
   `ProjectRegistry.renamePackageChoices`). It never overwrites or follows a
   link; a former directory beside existing data stays and shows as residue.
   Routes, capability/widget/slot ids, service keys and event types are the
   package's own contracts and do not move with it; rename them only with
   their own compatibility plan. Package workspaces keep their recorded id.

   **Project templates.** A package may contribute a ready-made project kind:
   `host.projectTemplates.register({ id, visibility? })` on the server
   (`ServerProjectTemplate`; the id must be the package id or start with
   `<package id>.`, and one package cannot take another's; the host drops a
   disabled package's templates). A `private` template's projects share with the
   Personal project a canonical `private` resource (owner = creator), a folder
   in the reserved personal storage (`personal/<hash>/<uuid>`, a sibling of the
   Personal folder), erasure with the person's private data, and no private room
   of their own. They differ in that a person may make several, each carries a
   template id, and none is `personal`. `space` templates are ordinary managed
   projects. The web side registers the same id
   (`ProjectTemplateDefinition`: label, icon, identity-step copy, composition,
   optional `homePageId`, which must be a page of the same package). `ServerProjectTemplate.onProjectCreated` runs once after managed creation provisioned a project of the template (not for an idempotent replay; a failure never fails creation), so the package can prepare it before any chat exists. For work no request starts (a timer, a startup walk), `host.projectTemplates.projects(templateId)` lists the projects of a template the calling package holds, with the `ownerUserId` of a private one; another package's template answers an empty list. A package
   rename moves the template id's prefix like `packageOverrides`. The host never names the package. A project records
   it in `composition.template` (immutable after creation; managed creation only,
   `POST /api/projects/managed`; an unregistered id is refused there and
   retained, as ordinary behaviour, once its package is gone). Wizard and home
   page rules: `docs/dev/ui.md` §3.4.
   **Calendars are read through `SERVER_CALENDAR_SOURCES`**
   (`@polyth/plugins`, `server.calendar-sources`), never by importing a
   calendar package: a provider package registers one read-only
   `CalendarSource` (its own id, the person's OWN accounts, events in a time
   window as `CalendarEventSummary`) and disposes it when disabled; a consumer
   resolves the registry lazily, passes the person it already authenticated,
   and works with no source at all.
   **Handbook pages and What's new go through `PACKAGE_GUIDES`**
   (`@polyth/plugins`, `guide.contributions`, provided by Start at
   registration): in `onEnable` a package calls
   `host.services.get(PACKAGE_GUIDES)?.register({ packageId, title, summary,
   keywords, page, news })` and disposes it on disable. `page` is reference
   markdown under ~6 000 characters (the Start agent reads it on demand);
   `news` items carry a `YYYY-MM-DD` date, a pattern or https/same-origin
   picture, `badge` anchors and `spotlight` steps. An item with steps opens
   its guide by itself when it is the only unseen one (a centred opener card,
   then the arrows), and the Start agent links it in chat as
   `[Show me](polyth://guide/<packageId>/<itemId>)`. Text is `GuideText`
   (English plus translations by locale). Anchor on `[data-guide="…"]` hooks
   (`capability:<id>` exists on every launcher). An item may also name an
   `icon`, a `where` line and a `device` it is for, and a step the `place` it
   opens first (`host.onboarding.guidePlace`; see `docs/dev/ui.md`, *Package
   guides over the shell*). Items of one date are shown in the order they are
   contributed. Nothing breaks when Start is
   absent. Example: `packages/start/src/ownGuide.ts`.
4. **Its tests, strings, styles and docs travel with it**: `packages/<id>/test`,
   `packages/<id>/src/i18n`, scoped CSS in the package. Host tests do not
   import package internals. A catalog has all 12 locales, exports `./i18n`
   and `./i18n/*` from `package.json`, and its `index.ts` exports the type
   `<PascalCaseId>MessageKey` (e.g. `PersonalCoachMessageKey`), which the
   generated shell wiring imports; run `npm run i18n:generate` after adding one.
5. **Removal leaves no garbage.** Delete the folder and rebuild (`npm run
   build:web` regenerates the i18n wiring; server discovery skips the absent
   package; the release gate drops its entries). Leftover data appears under
   *Settings → Packages → Data from removed packages* for the instance owner
   (`GET/DELETE /api/packages/residue`), including what people kept in their
   own storage and vault (`host.people`); it is never deleted automatically.
   Managed packages (`polyth-plugin.json`) are installed and removed through
   the package manager, which deletes their install home and Space data.

Install forms: drop a workspace package folder into `packages/` and rebuild;
upload a managed package archive or give a GitHub/GitLab/Codeberg URL in
Settings → Packages (see `docs/dev/extensions.md` "Installation sources").

**Every package stays in its folder** (framework packages too):

- A framework package or app never declares a removable package, not even as
  a devDependency for a test. Invert it: the removable package registers into
  the framework's seam and resolves its services lazily (handoff owns its
  git/files context sources and reads the `git` / `files` services per
  collection). Shared test tooling lives in a framework export
  (`@polyth/kernel/chromium-executable`).
- Another package is imported by name and an exported subpath, never by a
  relative path into its folder. Add the export when it is missing
  (`@polyth/backend-codex/provisioner`, `@polyth/git/text-diff`). Only tests of
  framework packages may still reach the composition root's internals.
- Shipped code outside `widgets/` never imports an app module by path; widget
  shell imports follow the reviewed list in
  `apps/web/test/packageContainment.test.ts`.
- In a Space a removable package names no root child but
  `packages/<its id>`. Harness adapters ask harness-runtime for their runtime
  state file (`harnessRuntimeStateFile`); older data moves once (rename, never
  overwrite, never through a link) into the package directory.

`KNOWN_REFERENCES` / `SHARED_ROOT_WRITERS` / `APP_REACH` / `LEGACY_SPACE_DATA`
in the test record remaining, reasoned debt. They may only shrink; the test
fails on stale entries.

## 1. Pick the delivery form first

| Form | Declared by | Server code | Browser code | May import `@polyth/*` at runtime |
| --- | --- | --- | --- | --- |
| Workspace (first-party, in this repo) | `package.json` `polyth.serverEntry` / `polyth.webEntry` / `polyth.descriptor` | `ServerPackage` from `@polyth/plugins`, loaded from source | `defineWebPackage` from `@polyth/web-sdk`, built by the host web build | yes, through declared exports |
| Managed trusted (`trust: privileged \| credentialed`) | `polyth-plugin.json` `entries.server` / `entries.ui`, `contributions`, `widgets` | file imported **as is** by Node; default export is a `Plugin` factory receiving `TrustedServerPluginHost` | `entries.ui` bundled by the host with esbuild, React external, imports confined to the install dir; must export `modules` (and optional `icon`, `surfaces`) | **no** — nothing outside the install dir resolves; type-only imports are fine |
| Sandboxed (`manifestVersion: 2`, `runtime.kind: "sandboxed"`) | `polyth-plugin.json` | none | sandbox entry built by the host | only `@polyth/package-sdk` (see `docs/dev/extensions.md`) |

Consequences that are easy to miss:

- The host reads the installed version **only** from `polyth-plugin.json`
  `version`. `package.json` `version` is not consulted for managed packages;
  update checks compare the manifest version.
- A managed `entries.server` file must be self-contained JavaScript. If the
  source imports `@polyth/*`, `ws` or other dependencies, the repository must
  ship a bundled artifact (for example `dist/server.mjs`), because the host
  does not build server entries.
- Remote (forge/zip/fork) installs cannot activate `entries.server`; it needs a
  trusted local source or an authenticated repository checkout.
- Managed `contributions` carry only `slot`, `id` and `module`. A
  `settings.pages` contribution whose `id` equals the package id is the
  package's own settings page: the host titles it with the manifest `name` and
  addresses it by the package id, so curated nav placement, icon, search
  synonyms and guarded-account hiding keyed by that id apply
  (`apps/web/src/pluginBridge.ts`). Other managed settings pages keep the
  `slot:<id>` page id and a label derived from the id. A managed page never
  takes an id a built-in or workspace page already uses
  (`apps/web/src/components/SettingsView.tsx`).
- A repository that is both a workspace package and a managed package is a
  **dual-form** package. It is allowed, but it must follow §2.

## 2. One source of truth per fact (DRY rules)

Every fact below has exactly one authored location. Other forms derive from it
by import, generation, or a test that fails on drift. Hand-editing the same
fact in two places is a defect even if they currently agree.

| Fact | Canonical location | Derived consumers |
| --- | --- | --- |
| Package id and version | `polyth-plugin.json` for managed/dual-form; `package.json` for workspace-only | `package.json` version (sync check), server `Plugin.manifest.version` (import the manifest JSON or a generated constant — never a literal) |
| Widget catalog (id, title, description, slots, sizes, audience, flags) | one data module, e.g. `src/widgetCatalog.ts`, or the manifest `widgets` array | `polyth-plugin.json` `widgets` (generated or test-compared), server `Plugin.manifest.widgets`, web `WidgetPlugin.widgets` (catalog spread + `render`/`settingsRender`) |
| Module id → component map | one `modules` record | managed `entries.ui` exports it; workspace web entry derives `render` from it |
| Contributions / settings pages (id, label, group, icon, order) | one data module | manifest `contributions`, workspace `host.settings.registerPage` |
| What agents may read and change on the settings page | `src/settingsPage.ts` ([settings tree](../../../docs/dev/settings-tree.md)) | `settings` of the server entry |
| Server wiring (service, routes, watches, agent tools, skill, disposal) | one `createPackageRuntime(host-neutral deps)` returning `{ start, dispose }` | thin workspace `serverEntry.ts` and thin managed `managedEntry.ts` adapters translating their host shape only |
| Display descriptor (name, description, icon, category) | one location, ideally the manifest | `package.json` `polyth.descriptor` (sync check) |

Default enablement and maturity also live in `polyth.descriptor`. Core packages
must be `enabled: true`. Every optional package that ships `enabled: false` is a
preview and must say which kind: `"maturity": "beta"` (works, not well tested)
or `"maturity": "in-progress"` (unfinished, alpha). Discovery rejects a preview
that ships enabled, and `packages/plugins/test/projectCompositionMetadata.test.ts`
fails on an off-by-default package without a maturity. Settings → Packages
badges previews **Beta** / **In progress** and, while one is on, its row warns
that it is not well tested. Remove the field (and enable it by default) once the
package has tests, docs and green gates. `in-progress` packages also stay on
`devel`: a promotion to `master` deletes their folders, so no kept package may
depend on one ([branches](../../../docs/operations/releases.md#branches-devel-and-master)).
Changing a default affects only fresh installs: persisted `packages.json`
choices win. To switch a package off for the people who turned it on (a preview
that misbehaved), add or raise `"resetChoice": <positive integer>` in
`polyth.descriptor`: at its first start, the release that carries it forgets
each install's saved choice for that package once and returns it to `enabled`;
whatever the person chooses afterwards stands. The registry records the applied
value under `$choiceResets` in `packages.json`
(`packages/server/src/packages.ts`). Not for core packages.

A package whose use costs beyond the ordinary (model requests, server or device
work on every send) declares `"enableNotice"` in `polyth.descriptor`: one
English text, or texts by locale code with `"en"` among them (each at most 1000
characters; discovery rejects anything else). Settings → Packages shows it in
the interface's language (else its base language, else English) and turns the
package on only after the person accepts it; turning it off never asks
(`enableNoticeText` in `apps/web/src/components/settings/PackagesPage.tsx`).

Adapters may differ only where the host contracts differ (`ServerPackageHost`
vs `TrustedServerPluginHost`, `defineWebPackage` vs `modules`). If an adapter
grows feature logic, move it into the shared core.

## 3. Generated artifacts

- A committed build output (for example `dist/server.mjs`) is generated, never
  edited. It needs one documented command (for example `npm run build:managed`, writing the
  real output path, not `/tmp`) and a CI/test **freshness check** that rebuilds
  and fails when the committed file differs. Syntax checks (`node --check`) and
  smoke imports do not prove freshness.
- Pin the bundler version used for committed output so rebuilds are
  byte-stable.
- Generated manifests follow the same rule: generator command + drift check.

## 4. Release checklist (managed or dual-form)

1. Bump the version in the canonical location only; run the sync/generation
   step.
2. Rebuild committed artifacts with the documented command.
3. Run the package tests plus the drift checks (version, catalog, dist
   freshness) and the managed UI/server bundle containment checks.
4. Confirm the commit contains manifest + derived files + rebuilt artifact
   together; a version bump touching only `package.json` is invisible to hosts.

## 5. Review red flags

- The same version string, widget id list or slot list typed in more than one
  file.
- Two server entries that each register tools/routes/watches.
- Widget descriptions or sizes that differ between manifest, server manifest
  and web catalog.
- A committed bundle with no freshness check, or a build script writing to
  `/tmp` only.
- Managed UI or server code importing `@polyth/*` at runtime.
