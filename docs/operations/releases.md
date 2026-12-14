# Release operations

Polyth uses one aligned stable version across the applications and public SDK packages:

- root `package.json`
- `apps/mobile/package.json`
- `apps/desktop/package.json`
- `packages/contracts/package.json`
- `packages/package-sdk/package.json`

`scripts/release-version.mjs` validates the shared `X.Y.Z` version and exports the Android/iOS release metadata. Prerelease suffixes such as `1.2.3-beta.1` are intentionally rejected by the stable release flow.

## Automatic version increment

`scripts/bump-version.mjs` computes and applies the next aligned version across the five manifests
and the matching `package-lock.json` entries, so a release never needs hand-edited numbers. The rule
is fixed:

| Commits since the last stable tag | Increment |
|---|---|
| a breaking change (`type!:` or a `BREAKING CHANGE:` trailer) while major is ≥ 1 | major |
| a breaking change while major is 0 (0.x carries no stability promise) | minor |
| `feat` | minor |
| anything else (`fix`, `perf`, `refactor`, `docs`, `chore`, …) | patch |

The base version is the higher of the checked-in manifests and the highest stable tag ever
published, so a bump can never move the version backwards. The Android `versionCode` domain
(`minor` and `patch` ≤ 999) is enforced before anything is written. A manifest set that already
disagrees, a lockfile npm would reformat, or an edit that would touch more than the version fields
all fail the bump instead of producing a half-updated tree.

When `auto` finds nothing new since the last stable tag and the manifests already carry that
version, it keeps the version: retrying a release whose later job failed reuses the same version
instead of consuming the next one.

```bash
npm run version:bump -- --dry-run            # print the next version, change nothing
npm run version:bump -- --bump auto --json   # apply the deterministic increment
npm run version:bump -- --bump patch         # force a level: patch | minor | major
npm run version:bump -- --set 1.2.0          # or set an exact version
```

`--bump auto` reads git history and tags; the explicit levels, `--set` and `--bump none` work
without a repository. When `GITHUB_ENV` or `GITHUB_OUTPUT` is set the script exports
`POLYTH_VERSION`, `POLYTH_PREVIOUS_VERSION`, `POLYTH_BUMP_LEVEL` and `POLYTH_VERSION_CHANGED`.

## Branches: devel and master

| Branch | Holds | Receives | Builds |
|---|---|---|---|
| `devel` | Every package, previews included | Pull requests and direct development | [Nightly](#nightly-builds-from-devel) prereleases |
| `master` | The release line: every package except the unfinished previews | Only promotions from `devel` (and the release workflow's version bump) | Stable releases (`release.yml`, `nightly.yml` channel `stable`) |

A package's place is decided by `polyth.descriptor.maturity` in its manifest
([package structure](../../.agents/skills/polyth-packages/package-structure.md#2-one-source-of-truth-per-fact-dry-rules)):
`maturity: "in-progress"` packages stay on `devel`; `beta` previews and finished
packages ship on `master`. Graduating a package from `in-progress` is what
brings it to `master` at the next promotion.

**Promotion** (Actions → *Promote devel to master*, `promote.yml`) rebuilds
`master` from a `devel` commit with `scripts/ci/promote-master.mjs`:

1. `check-drift` refuses to continue when `master` changed since the previous
   promotion in a way `devel` does not carry (a hotfix made directly on
   `master`): forward it to `devel` first, or it would be lost.
2. `apply` deletes the folders of the devel-only packages (each is one
   removable folder, `scripts/test/packageRemovability.test.ts`), drops their
   `!packages/<id>` workspace negations, prunes `package-lock.json` through
   `npm install --package-lock-only` (which must settle on a second pass),
   regenerates the i18n wiring and removes their paths from the
   `docs/agents` navigation maps. It refuses when a kept package depends on a
   devel-only one.
3. The result is committed with the previous `master` and the `devel` commit
   as parents and a `Promoted-from: <devel sha>` trailer, reinstalled with
   `npm ci`, and verified (i18n check, package removability, agent kit,
   web build, `release-quality.mjs`) before the fast-forward push to `master`.
   The `push` input off runs the same verification without moving `master`.

Run `node scripts/ci/promote-master.mjs plan` to see what a promotion would
leave on `devel`. Fixes land on `devel` and reach `master` with the next
promotion; only the release workflow writes to `master` directly, and it
forwards its version bump to `devel` ([manual release](#manual-release)).

## GitHub Actions structure

There are five permanent GitHub Actions workflows:

| Workflow | Trigger | Responsibility |
|---|---|---|
| `ci.yml` | Push to `devel`/`master`, pull request to them, manual | Repository validation |
| `promote.yml` | Manual only | Rebuild `master` from `devel`, verify, fast-forward |
| `nightly.yml` | Dispatch (the *Nightly release captain* agent, or manual); no cron | `devel` nightly prereleases; manual `stable` update-feed releases |
| `build-apps.yml` | Manual only | Unpublished smoke/download artifacts |
| `release.yml` | Manual only, enforced `master` | Signed/publishable release artifacts and GitHub Release |

Application packaging never runs merely because code was pushed to `devel` or `master`.

## CI

`ci.yml` has two jobs:

- **Smoke**, on every push and pull request: production web build and the
  streaming/sync tests.
- **Full verification**: agent/repository guidance validation, the deterministic
  `release-quality.mjs` gate (web build, every tracked TypeScript project (`scripts/ci/typecheck.mjs`),
  release/workflow contract tests, Polyth Link tests), Rust formatting, Clippy
  and workspace tests. It runs on manual dispatch with `full=true` and, once the
  repository is public, on every push and pull request; while the repository is
  private it stays manual to bound the Actions budget.

Pull requests from forks run with a read-only token and no secrets. The
repository variable `CI_DISABLED=1` stops both jobs before a runner starts.
Release packaging remains separate so ordinary pushes do not spend macOS/Windows/ARM runner time.

## Release tools

`electron-builder`, the Capacitor CLI (`cap`) and `sharp` are release-only tools. They are not in the root `package.json`: `tools/release/` is a separate private npm tree with its own lockfile (Dependabot watches it, and it carries the root `overrides` that patch their transitive advisories). Ordinary `npm ci`, the Docker image and CI tests never install them. `tools/release/tar-compat/` is installed as `tar` there: app-builder-lib, node-gyp and the Capacitor CLI still pin tar 7, whose advisories are fixed only in tar 8, so this small owned shim gives them the tar 7 `extract`/`create` calls on top of tar 8. Check it with `node tools/release/tar-compat/test.js` after a release-tools install, and delete it (dependency, override and folder) once all three accept tar 8.

Every release job runs `npm ci` and then `npm run release-tools:install`, and invokes `node ../../tools/release/node_modules/electron-builder/cli.js` from `apps/desktop` (the same pattern is used by `scripts/ci/remote-build.mjs` and the `dist*` scripts; `cap` is run from `tools/release/node_modules/@capacitor/cli/bin/capacitor` by the `apps/mobile` scripts). App icons and Android/iOS branding are generated once by `npm --workspace @polyth/desktop run icons` and `npm --workspace @polyth/mobile run assets` (they need sharp) and committed; builds do not regenerate them, and the `appIcon` / `assets` tests fail when a source changed without regenerating.

## Manual application builds

Use **Actions → Build apps → Run workflow**.

| Target | Output |
|---|---|
| `android-apk` | Installable debug APK |
| `ios-app` | Unsigned iOS Simulator `.app` ZIP |
| `mac-dmg` | Signed + notarized macOS x64 DMG and arm64 DMG (separate artifacts) |
| `windows-exe` | x64 NSIS EXE |
| `linux-appimage` | x64 AppImage |
| `npm-packages` | `@polyth/contracts` + `@polyth/package-sdk` npm tarballs |
| `docker_x64` / `docker_arm64` | Smoke-tested Docker image as a `docker save` archive; `docker_browser` builds the Chromium variant |
| `all` | Every target above |

These jobs use `--publish never`. They are for testing/downloading artifacts, not publishing a release. The manual `mac-dmg` target still signs and notarizes its two DMGs so downloaded apps pass Gatekeeper; it does not create updater ZIPs.

## Manual release

Use **Actions → Release → Run workflow** from `master`.

The workflow refuses another branch and resolves the version from the aligned package manifests before spending release runners.

Its `bump_version` input decides the version: `auto` (default) applies the
[deterministic increment](#automatic-version-increment) for the Conventional Commits since the last
stable tag, `patch`/`minor`/`major` force that level, and `none` releases exactly the version
`master` already declares. When the input is not `none`, the prepare job bumps the manifests, runs
the release-quality gate, and only then commits `chore(release): vX.Y.Z`, pushes it to `master` and
tags that commit — so every build job checks out the version it packages. A failing gate stops
before anything is pushed. The push needs a workflow token permitted to write `master`; a branch
protection rule that requires a pull request fails the release with that message. Re-dispatching
after a failed run reuses the version the pushed bump commit already carries, so no version is spent
unless its tag was created.

Because `master` is rebuilt from `devel` on every [promotion](#branches-devel-and-master), the
prepare job then applies the same version to `devel` (`bump-version.mjs --set`) and pushes it, so
nightlies and the next promotion continue from the released version. That step is best effort: when
`devel` already declares the version or newer it does nothing, and when it cannot push it warns with
the command to run by hand (`npm run version:bump -- --set X.Y.Z` on `devel`); the release goes on.

### Desktop

The release builds:

- Linux AppImage x64 + arm64;
- Windows signed NSIS x64 + arm64;
- signed/notarized macOS x64 + arm64 DMG/ZIP pairs.

The updater metadata is shipped alongside the installers:

- `latest.yml` — Windows x64;
- `latest-arm64.yml` — Windows arm64;
- `latest-mac.yml` — macOS x64 + arm64 files; the updater chooses the native architecture;
- `latest-linux.yml` and architecture-specific Linux metadata emitted by electron-builder.

After the deterministic release gate passes, the prepare job creates/reuses a **draft GitHub Release** for the aligned tag. The signed desktop jobs publish their binaries and electron-builder updater metadata into that draft. The final publish job reconciles every release artifact, performs optional external publication, and only then marks the release public. Desktop auto-update therefore never sees a half-uploaded release.

The desktop package updater points to **Polyth/Polyth** by default; builds from the [external builder](#external-builder-feed) point to the builder repository instead. Packaged clients with **Automatic updates** enabled check on startup and periodically, automatically download a discovered update, and install it on app quit/restart. Disabling Automatic updates preserves manual check/download behavior. A found, downloading or ready update is also announced by a card in the main window (see [Desktop](../dev/desktop.md#release-and-updates)).

Required desktop signing secrets (used by both `Build apps → mac-dmg` and `Release`):

- macOS: `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`
- Windows: `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`

### Desktop package managers: Homebrew cask and winget

Both package managers read the published release assets, so the asset names are a
contract: `Polyth-<version>-mac-<arm64|x64>.dmg`, `Polyth-<version>-win-<arch>.exe`,
`Polyth-<version>-linux-<arch>.AppImage`. The `mac-legacy-x64` macOS 12 build is a
separate Intel-only product and belongs to neither of them.

**Homebrew cask (macOS).** The cask (`Casks/p/polyth.rb`, token `polyth`) is submitted to
`homebrew/homebrew-cask`, not kept in this repository; this repository's tap carries only
the server formula. It installs the regular macOS DMG, `depends_on macos: ">= :ventura"`
and `auto_updates true`, because the app updates itself through electron-updater. Once the
cask is accepted, `livecheck` with `:github_latest` lets Homebrew's autobump bot move
`version` and both `sha256`s when a release is published, so a stable release needs **no
per-release work here**; before that, the cask is a pending pull request and a release
changes nothing for it.
Re-check the cask only when an asset name, the `v<version>` tag form, the macOS minimum,
`productName`/`appId`, or the app's data paths (`~/Library/Application Support/Polyth`,
`~/Library/Caches/com.polyth.desktop*`, `~/Library/Preferences/com.polyth.desktop.plist`)
change. Linux desktop stays on the AppImage: a cask can describe a Linux `app_image`, but
that needs a newer Homebrew than the tooling here runs.

**winget (Windows).** winget has no autobump, so the release job writes the three manifests
from the release it just published: `nightly.yml`'s `publish` job for a stable update-feed
run, and `release.yml`'s `publish` job for a manual `master` release (skipped for a
prerelease version; a draft release takes the build day as its `ReleaseDate`).

```sh
node scripts/ci/winget-manifest.mjs [--if-present] <version> <release-date> <assets dir> <out dir> [owner/repo]
```

It reads every `Polyth-<version>-win-<arch>.exe` in the feed (skipping `-workstation`,
which is a different product), takes the sha256 of each installer's bytes and writes
`Polyth.Polyth.yaml`, `Polyth.Polyth.installer.yaml` and
`Polyth.Polyth.locale.en-US.yaml` for manifest schema 1.28.0: `InstallerType: nullsoft`,
`Scope: user`, `UpgradeBehavior: install`, `Platform: Windows.Desktop`, `ReleaseDate` from
the release's `publishedAt`. Only stable releases become manifests (a prerelease
version is refused), a version that declares no Windows architecture fails instead of
guessing one, and with `--if-present` a release without a regular Windows installer gets a
`::warning::` and no manifests — a release is already public by then, so that can never
block it. The three files are attached to the release as
`polyth-winget-<version>.tar.gz`.

Submitting stays a person's step: `wingetcreate submit` / `wingetcreate update` against
`microsoft/winget-pkgs`, where `winget validate` and the `--new` notability checks run too
(both are Windows-only). `Polyth.Polyth` is not in that repository yet, so until the first
submission is accepted the archive on the release is the only copy of the manifests. The manifests deliberately carry no `ProductCode` and no
`AppsAndFeaturesEntries`: the NSIS uninstall GUID can only be read on Windows, and a wrong
value breaks `winget upgrade` detection. Invariants are covered by
`scripts/test/wingetManifest.test.ts`.

### Android

When the `android` input is enabled, Release builds a signed release APK and AAB.

Required secrets:

- `ANDROID_KEYSTORE_BASE64`
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_PASSWORD`

and the repository **variable** `ANDROID_KEY_ALIAS` (the upload key alias is not
a secret; as a secret GitHub would mask every occurrence of the word in logs).

`play_track` controls optional Google Play publication:

- `none` — build only;
- `internal` — publish completed internal release;
- `production` — upload as a production draft.

Google Play publication additionally requires `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`.

### npm SDK packages

When `npm_packages` is enabled, Release packs:

- `@polyth/contracts`
- `@polyth/package-sdk`

The tarballs are also attached to the GitHub Release. `publish_npm=true` publishes those exact tarballs to npm with provenance after checking whether the same version already exists, making a release-job retry safe.

npm publication uses [trusted publishing](#npm-trusted-publishing) (trusted publisher file
`release.yml`); no secret is needed, and both packages refuse tokens.

Internal first-party workspaces are deliberately **not** bulk-published just because they lack `private: true`; the public npm release allowlist is explicit.

### Docker images

When `docker_image` is enabled, Release builds the `polyth` and `polyth-browser` targets natively on x64 and arm64 runners, runs `deploy/docker/smoke.sh` against each, and pushes them to `ghcr.io/<owner>/polyth` by digest only. After the publish job succeeds, `docker-publish` creates the multi-arch tags: `X.Y.Z` + `latest` and `X.Y.Z-browser` + `browser`. A draft release gets only the version tags. Uses the workflow `GITHUB_TOKEN` with `packages: write`; no extra secret. See [Running Polyth in Docker](docker.md).

### iOS / TestFlight

Signed iOS is built by the [external builder](#external-builder-feed), not by a
separate service, and runs as part of every `all` build of each [release channel](#release-channels). `buildIos()` in
`scripts/ci/remote-build.mjs` produces a signed `.ipa` only when every App Store
Connect secret is present; otherwise it falls back to the unsigned simulator
archive. The signing commands come from `codemagic-cli-tools`, a pip package the
builder workflow installs into a venv, so `keychain`, `app-store-connect`, and
`xcode-project` run on a plain macOS runner.

The `ios-app` job runs on GitHub's `xcode-27` image (macOS 27), the only one
carrying Xcode 27.1. That SDK is the floor for iPhone Duo: an app built with an
older SDK runs there in a 375×667 pt phone window on both displays, and from
April 2027 App Store submissions need Duo screenshots. The builder's
`POLYTH_IOS_XCODE_VERSION` repository variable and its `ios-app` runner label
must move together; the *Select pinned Xcode* step fails a signing run whose
runner lacks `/Applications/Xcode_<version>.app`.

The nightly signed path, in order:

1. installs dependencies, builds and syncs the web bundle (`npm run build:mobile`) and builds the native Polyth Link XCFramework;
2. asserts the pinned Xcode version (`POLYTH_IOS_XCODE_VERSION`, default `27.1`);
3. resolves the next App Store Connect build number;
4. fetches/creates signing files and signs the application; the Notification Service Extension is best effort, so the app ships without it when its signing files or its archive fail;
5. verifies the archive carries an `Apple Distribution` signature;
6. uploads the IPA to App Store Connect for internal TestFlight testers;
7. on manual `test` and `stable` runs only, `scripts/ci/testflight-distribute.mjs` waits for Apple to finish processing the build — looked up by build number *and* marketing version, since concurrent `test` and `stable` runs can upload the same build number for two versions — (up to `POLYTH_IOS_TESTFLIGHT_WAIT_MINUTES`, default 45), fills an empty *What to Test* (`POLYTH_IOS_WHATS_NEW`, locale `POLYTH_IOS_TESTFLIGHT_LOCALE`, default `en-US`), submits it for external beta review and adds it to every beta group: external groups and internal groups without access to all builds (internal groups with that access get it automatically). A failure there fails the `ios-app` job after the upload.

The external builder's nightly does not run the release-quality gate (`scripts/ci/release-quality.mjs`); `ci.yml` *Full verification*, `promote.yml`, `release.yml` and the `verify` job of [`nightly.yml`](#nightly-builds-from-devel) do. A builder nightly therefore signs and uploads whatever its source ref builds, so run the gate before the 06:00 dispatch (see [Preparing the nightly](#preparing-the-nightly)).

Required secrets: `APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_KEY_IDENTIFIER`,
`APP_STORE_CONNECT_PRIVATE_KEY`, `CERTIFICATE_PRIVATE_KEY`, `APP_STORE_APPLE_ID`.
Set all five or none; a partial set fails the build instead of silently shipping
an unsigned archive.

The nightly does **not** submit for external beta review — that would send a build
to Apple review every night. To reach external testers, run a manual `stable`
run; `POLYTH_IOS_TESTFLIGHT_EXTERNAL=1`/`0` in the job environment
overrides the channel rule. Apple reviews one build per version at a time: while
an earlier build is waiting for beta review, the submission fails with
`ANOTHER_BUILD_IN_REVIEW` (the job names the blocking build; internal groups still
get the new build). Then run the builder's distribute-only **`testflight`** target
(any channel): it rebuilds nothing, takes the newest upload, retries the
submission for up to `POLYTH_IOS_TESTFLIGHT_REVIEW_WAIT_MINUTES` (default 75) and
adds it to every group. Setting the builder repository variable
`POLYTH_IOS_TESTFLIGHT_SUPERSEDE=1` instead expires older builds still waiting for
review so the newest goes in at once. Apple reviews the first build of each marketing
version (usually within a day; later builds are often approved at once); external
testers see the build only after approval. The app's beta review contact details
and test information must already be filled in App Store Connect, or the
submission fails with Apple's error in the job log. Production App Store review
stays explicit.

### Android / Google Play

`buildAndroid()` in `scripts/ci/remote-build.mjs` always builds the debug APK
(the release's side-load `Polyth-<version>-android.apk`). Its application id is
`com.polyth.mobile.dev` (`versionName` suffix `-dev`), so it installs beside the
Play app instead of clashing with its signature. Moving from an older debug
install (`com.polyth.mobile`) to either app is a fresh install: the old one must
be removed first, and its app data does not carry over. The debug build gets
Firebase only when `google-services.json` also registers the `.dev` id.

`google-services.json` is gitignored. CI passes it as the
`GOOGLE_SERVICES_JSON_BASE64` secret (`base64 -w0` of the file; Firebase project
`polyth-a1c10`, registering both ids) to the Android jobs of `nightly.yml`,
`release.yml` and `build-apps.yml`, and `app/build.gradle` writes it when the file
is absent. Without the secret the build succeeds without push. The external
builder does not pass it, so its APKs have no push. A local build reads
`apps/mobile/android/app/google-services.json`.

When all four upload-key values are present (secrets `ANDROID_KEYSTORE_BASE64`,
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_PASSWORD` and the variable
`ANDROID_KEY_ALIAS`; a partial set fails the build), the job also builds `:app:bundleRelease`, signed
with the **upload key**. The keystore is written to a 0600 temp directory and
removed after Gradle returns, and the secrets are removed from the environment
before npm, cargo or the debug build run. Google re-signs the bundle with the app
signing key it holds (Play App Signing), so a lost upload key can be reset in
Play Console instead of ending the app. The bundle is not a release asset; it
stays in the job's `products-android-apk` workflow artifact as
`Polyth-<version>-android.aab` for a manual Play Console upload.

With `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` as well, `scripts/ci/play-upload.mjs`
uploads the bundle through the Play Developer API (zero-dependency service-account
JWT → `edits.insert` → `bundles.upload` → `tracks.update` → `edits.commit`):

| Channel | Track | Release status |
|---|---|---|
| `nightly` | `internal` | `completed` |
| `test` | `alpha` (closed testing) | `completed` |
| `stable` | `production` | `draft`, released by hand in Play Console |

Repository variables `POLYTH_ANDROID_PLAY_TRACK` and `POLYTH_ANDROID_PLAY_STATUS`
(`draft` | `completed`) override the mapping. Until Play has approved the app's
first release, the app is a *draft app* that accepts only `draft` releases, so
set `POLYTH_ANDROID_PLAY_STATUS=draft` until then. An API error fails the
`android-apk` job, and Google's message appears in the log; the products built
before that step (the side-load APK and the signed bundle) are still uploaded as
`products-android-apk`, so the release keeps its APK and the bundle stays
available for a manual Console upload. The versionCode comes
from the shared build number (`X.Y.N`, see `POLYTH_BUILD_NUMBER`), so every
channel's upload is newer than the last.

Production needs one release created in Play Console by hand: the API refuses
the first production release (`tracks.update` → `400 Precondition check failed.`)
until the app has one, and a stable run there then fails the `android-apk` job
while the APK itself still ships.

Native libraries (Rust `polyth_link_uniffi` and the JNI shim) link with
`-z max-page-size=16384`, because Play requires 16 KB page alignment.

First-time setup, in order:

1. Create the app in Play Console. Keep Play App Signing on.
2. Generate the upload key and store the four secrets in `Polyth/Polyth`. Keep an
   offline copy of the keystore and its password.
3. Upload the first signed `.aab` **by hand** to Internal testing. The API cannot
   create an app's first release.
4. Create a Google Cloud service account with the *Google Play Android Developer
   API* enabled, invite its email in Play Console → Users and permissions with
   release rights for the app, and store its JSON key as
   `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`.
5. A **personal** developer account created after 13 November 2023 must run a
   closed test with at least 12 opted-in testers for 14 continuous days before it
   can apply for production access. Organization accounts are exempt.

## Nightly builds from devel

`nightly.yml` builds `devel` and publishes it as a `vX.Y.N-nightly` prerelease of this repository,
the feed of desktop clients on the **Nightly** [channel](#release-channels). It reuses the external
builder's scripts (`remote-build.mjs`, `update-feed.mjs`, `release-notes.mjs`) on this repository's
own runners; no deploy key or second repository is involved.

- **Off until enabled.** Dispatched runs start only when the repository variable
  `POLYTH_NIGHTLY` is `1`; a manual **Actions → Nightly → Run workflow** always works (any ref,
  one target or `all`). Enable it once the repository is public: private-repository macOS and
  Windows minutes are expensive, and while the external builder still publishes nightlies, two feeds
  would compete.
- **Triggers — no cron.** `nightly.yml` has no `schedule`. The *Nightly release captain* agent
  ([Preparing the nightly](#preparing-the-nightly)) starts each night's build once the source is
  ready: `gh api -X POST repos/Polyth/Polyth/dispatches -f event_type=nightly`, or
  `github.event.client_payload.ref` to build another ref, or a manual **Actions → Nightly → Run
  workflow**. Nothing builds a night the captain did not ask for, and a person can always start one.
  A dispatch can arrive twice, so only the first run of each Kyiv day that did not fail builds, and a
  `devel` commit that the newest nightly already holds (its release-notes source marker) is not
  rebuilt; a manual run is never deduplicated and is the retry path.
- **Gate.** The `verify` job runs `release-quality.mjs` on the exact commit first; a red gate
  publishes nothing.
- **Version.** `X.Y.Z` from the `devel` manifests plus build number `N` = run number +
  `POLYTH_NIGHTLY_BUILD_OFFSET` (repository variable, default `0`) gives `X.Y.N-nightly`; `N` must
  exceed `Z` and stay ≤ 999 (Android `versionCode`), so raise the offset when a patch release
  outruns the run number. The public repository starts with the offset above the external
  builder's newest build number (set at the cutover), because installed builder builds never
  downgrade; every dispatched run, skipped or not, consumes a run number.
- **Publication.** Only a full (`all`) run publishes: draft, upload, then public prerelease, never
  marked Latest. The three newest nightlies are kept; stable releases are never pruned.
- **Feedback.** Every desktop build, stable or nightly, sends ⌘⇧B / Ctrl+Shift+B feedback
  (a kind, a note, and only the parts the person switched on: technical details, a screenshot,
  a profile, a contact) to the report relay's feedback intake, which keeps it in its own store
  for the team's inbox for 90 days; a team member can file one as an issue in the private
  reports repository from there ([desktop](../dev/desktop.md#feedback),
  [relay](../../packages/report-relay/README.md#feedback-intake)). The feedback intake takes
  any build (the sheet's `basics` name the version); only the legacy `POST /v1/report`
  path used by older nightlies still checks the version and the tester password
  (`sudo polyth-reports-password`) or a group token (`polyth-report-relay token --group <slug>`,
  attributing reports through the `group:<slug>` label and the `stats/YYYY-MM-DD.md` file), and only that path needs the reports repository's token
  to file issues. The reports repository
  is `Polyth/nightly-reports` (private). Setting the relay up needs a fine-grained token
  limited to that repository (Issues and Contents read/write, Metadata read), placed with
  `sudo polyth-reports-token`; without it the legacy path answers `503` and "file as an
  issue" in the inbox is unavailable. The
  **Nightly bug triage** agent template (Agents → Templates) works through new reports
  every night at 01:45, before the captain: it merges duplicates, ties each report to its
  source commit through the release marker and turns real bugs into public issues written
  without the reporter's data, or into bounded fixes. Each fix runs in a visible chat of its
  own in the project (`session.create` with `standalone: true`, then isolated), never in a
  hidden subagent of the agent's session, and the person merges it from that chat's
  isolation card.
- **Stable.** A manual run with `channel` `stable` (set `ref` to `master`) builds
  the same way and publishes `vX.Y.N` (marked **Latest**, never pruned), sharing the
  build-number sequence, so every channel's build is
  newer than the last. These runs do not submit to TestFlight external testing; `release.yml` stays
  the signed manifest-versioned release path.
- **Signing.** The same secrets as the builder sign macOS (`CSC_LINK`, `CSC_KEY_PASSWORD`,
  `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`) and iOS/TestFlight (the five App
  Store Connect secrets under [iOS / TestFlight](#ios--testflight)); without them the builds are
  ad-hoc signed and the iOS job produces a simulator archive. The Android upload key and the Play
  service account work the same way ([Android / Google Play](#android--google-play)).
- **Packaged server.** Target `server` (remote-build.mjs) runs on `linux-x64`, `linux-arm64`,
  `darwin-arm64` and `darwin-x64` runners: `npm run build:server` with the release version, then
  `apps/server/smoke.ts` on the archive and on the npm packages (first run, setup, full server,
  sign-in). `update-feed.mjs` adds the archives `polyth-server-<version>-<target>.tar.gz` and
  `SHA256SUMS-server.txt` to the release; like the APK they never block it, and a missing platform
  is a warning. After the release is public, `scripts/ci/publish-server-npm.mjs` publishes the npm
  packages (`@polyth/server-<target>` first, then `polyth`) only as a complete set, with provenance,
  under the channel's dist-tag (`latest` for stable), through
  [npm trusted publishing](#npm-trusted-publishing) (no secret; `NPM_TOKEN` is only a fallback), and
  publishes the channels in the `POLYTH_SERVER_NPM_CHANNELS` variable (default `stable`; add
  `nightly` to put nightlies under `polyth@nightly`). A stable release then rewrites `Formula/polyth.rb` in the
  Homebrew tap (`POLYTH_HOMEBREW_TAP`, default `Polyth/homebrew-tap`) from
  `SHA256SUMS-server.txt` with `scripts/ci/homebrew-formula.mjs`; it pushes over SSH with the
  `HOMEBREW_TAP_DEPLOY_KEY` secret, the private half of a write deploy key of the tap (no access to
  any other repository; GitHub's host keys come from `api.github.com/meta`), and skips an
  incomplete archive set. To rotate it, add a new write deploy key to the tap, set the secret to
  its private key and delete the old key.
  The formula installs the archive into `libexec`, runs it with Homebrew's `node` and gives
  `brew services` a service. That `node` is the newest major (26.13.1 on 2026-11-17, where the
  archive passed `apps/server/smoke.ts`); the archive's only native module, `node-pty`, uses
  N-API, so a new major does not need a rebuild; `homebrew/core` would want a source build instead, so the tap is
  the channel. The packaged server itself is described in
  [Ways to run Polyth](running.md#packaged-server).

### npm trusted publishing

npm is retiring tokens that publish without a 2FA challenge (management actions since August
2026, direct publishing around January 2027), so both npm sets publish by OIDC from the job
that builds them:

| Packages | Workflow → job | Script |
| --- | --- | --- |
| `polyth`, `@polyth/server-linux-x64`, `-linux-arm64`, `-darwin-arm64`, `-darwin-x64` | `nightly.yml` → `publish`, channels in `POLYTH_SERVER_NPM_CHANNELS` | `publish-server-npm.mjs` |
| `@polyth/contracts`, `@polyth/package-sdk` | `release.yml` → `publish`, with `publish_npm=true` | `publish-sdk-npm.mjs` |

Both jobs have `id-token: write` and install npm 11.21.2 (trusted publishing needs 11.5.1 or
newer; Node 22 ships npm 10). `scripts/ci/npm-publish.mjs` uses the job's identity before any
`NPM_TOKEN`, publishes in order with provenance and skips versions already on npm, so a rerun is
safe. npm checks provenance against a package's `repository` field: every published
`package.json` must name `github.com/Polyth/Polyth`, or npm rejects the publish.

Trusted publishing cannot create a package. While a package of the set is not on npm, the server
step publishes nothing and says so in a warning (the release, the archives and the Homebrew tap
are not affected); the SDK step fails, because someone asked for that publication.

Since 2026-11-17 all seven packages have a deprecated `0.0.0` placeholder (`latest` until their
first real release), a trusted publisher for `Polyth/Polyth` and their workflow file
(`npm trust list <pkg>`), and *Require two-factor authentication and disallow tokens*
(`npm access set mfa=publish`): no token can publish them, `NPM_TOKEN` included. For a new
package, such as a new platform, a maintainer with 2FA in the `polyth` npm organization:

1. Publishes it once by hand (`npm publish <tgz> --access public`, 2FA prompt), for example the
   tarballs of a release run (`gh run download <run> --pattern 'products-*'`) or a `0.0.0`
   placeholder. A directory is given as `./dir`: npm reads `pkgs/polyth` as the GitHub
   shorthand `user/repo`. The registry answers `202` and shows a new package a few minutes later.
2. Adds its trusted publisher (npm 11.15.0 or newer; one configuration per package; the
   workflow from the table):

   ```bash
   npm trust github "$p" --repo Polyth/Polyth --file nightly.yml --allow-publish --yes
   ```

3. Deprecates a placeholder (`npm deprecate "$p@0.0.0" "<message>"`) and disallows tokens
   (`npm access set mfa=publish "$p"`).

Each `deprecate` and `access` call asks for its own web 2FA confirmation; the "skip for five
minutes" choice covers publishes only. Put global flags such as `--registry` after the
subcommand: npm 11.21 takes the first arguments after `npm` as the command path, so a flag in
front makes `npm trust github` fail with *Unknown positional argument: github*. The web 2FA
prompt (`--auth-type=web`) appears only when stdin and stdout are a terminal; without one npm
fails with `EOTP`. In a script, run npm under `script -qfec`.

## External builder feed

Until `Polyth/Polyth` became public (2026-10-31), its GitHub Releases could not serve unauthenticated desktop clients, so builds produced by the external builder repository update from that repository's public GitHub Releases instead; installed builder builds keep that feed until a builder release built with the repository variable `POLYTH_UPDATE_REPOSITORY=Polyth/Polyth` moves them over. Its scheduled nightly builds the ref its dispatch names, `devel` by default, and its manual `test` and `stable` runs build `master` by default; once this repository is public, [`nightly.yml`](#nightly-builds-from-devel) takes over the `devel` nightly and the builder is no longer needed for it. The builder's workflow (it lives in the builder repository and fetches this source with a deploy key) runs `scripts/ci/remote-build.mjs` per target with:

| Variable | Effect |
|---|---|
| `POLYTH_UPDATE_REPOSITORY` | `owner/repo`; electron-builder `publish` → GitHub provider for that repository, baked into the packaged `app-update.yml`. The desktop jobs also collect `latest.yml`, `latest-linux.yml`, a per-architecture `latest-mac.<arch>.partial.yml`, the macOS update `.zip` and blockmaps, and fail if any is missing. |
| `POLYTH_BUILD_NUMBER` | The workflow run number becomes the packaged patch version: manifest `X.Y.Z` + run `N` → `X.Y.N` (N must exceed Z). Every build is therefore newer than the previous one, whatever its channel. `release-version.mjs` applies the same rule, so the iOS marketing version and the Android `versionName`/`versionCode` move with it. The manifests themselves are not changed. |
| `POLYTH_RELEASE_CHANNEL` | `stable` (default) or `nightly`; see [Release channels](#release-channels). Nightly appends a semver prerelease id to the version: `X.Y.N-nightly`. `test` (the retired test channel) is refused. |
| `POLYTH_GOOGLE_BUILTIN_CLIENT_ID`, `POLYTH_GOOGLE_BUILTIN_CLIENT_SECRET` | Polyth's own Google app (a Desktop OAuth client). `apps/desktop/build.ts` bakes them into the packaged server, so users connect Google without a Google Cloud client of their own; see [Google OAuth clients](../../packages/google/README.md#oauth-clients). Unset = no built-in app. The builder workflow does not pass them yet: it needs repository secrets of these names mapped into the desktop jobs' environment. |

With both variables unset, `remote-build.mjs` produces the same plain smoke artifacts as before.

### Web download section

The running server also reads `POLYTH_UPDATE_REPOSITORY` (runtime environment, not only at build time). When it is `owner/repo`, `GET /api/system/releases` asks the GitHub API for `releases/latest`, filters the payload to the installer assets the feed publishes (`-win-x64.exe`, `-mac-<arch>.dmg`, `-linux-<arch>.AppImage`, `-android.apk`; update metadata and blockmaps are excluded), caches the successful result for ten minutes, and returns it as a bounded DTO. The Settings → About page shows the per-platform links and hides the section entirely when the variable is unset, the lookup fails, or the client is the packaged desktop app. When that release is newer than the server (`compareReleaseVersions` in `@polyth/contracts`), the DTO's `update` names it with the command for this install (`BootOptions.updateCommand`: the packaged server passes `polyth update` or Homebrew's; otherwise a container's or a checkout's) and About shows it above the downloads. The same repository is used by every channel — the section follows whatever GitHub marks Latest, so it lists stable downloads while desktop clients keep their own channel updater. An npm or Homebrew server, or a source checkout with the `checkout-update` package, can also update itself (`GET`/`PUT /api/system/auto-update`, About → *Update automatically*; [running](running.md#automatic-updates-npm-homebrew-and-source-checkouts)).

After a full (`target=all`) build, the builder's `publish` job runs `node scripts/ci/update-feed.mjs assemble <products> <feed>`. That command merges the two macOS partials into one `latest-mac.yml`, copies only the files the metadata references (plus their blockmaps) and the Android debug APK as `Polyth-<version>-android.apk` (left out, without blocking, when the Android job failed), adds the channel copies of the metadata (below), adds the [macOS 12 build](../dev/desktop.md#macos-12-build)'s `legacy-mac.yml` and its files when the `mac-dmg-legacy` job produced them (no channel copies; a missing one is a workflow warning, never a blocker, and macOS 12 clients then wait for a later stable release), and refuses an incomplete desktop set, mismatched versions, or a version that does not belong to the run's channel. The job writes the [release notes](#release-notes), uploads into a draft release, publishes it, and keeps the three newest releases **of each channel**. A failed non-desktop target (Android/iOS/npm) does not block publication. A missing desktop platform does block it.

The plan job resolves the source ref to one commit (`git ls-remote` with the deploy key; a 40-character SHA is used as is) and every job builds that commit, so a moving branch cannot mix sources within a run.

### Workstation edition assets

Every **stable** release also carries the [workstation edition](../security/workstation-edition.md) as extra assets: `Polyth-<version>-{win-x64, mac-arm64, mac-x64, linux-x86_64}-workstation.{exe, dmg, AppImage}` (built by the `*-workstation` targets, matrix entries whose `channels` list includes the run's channel), their `.zip`/blockmaps, a CycloneDX SBOM per platform (`Polyth-<version>-workstation-sbom-<os>-<arch>.cdx.json`), `SHA256SUMS-workstation.txt` and its own feed `workstation.yml`, `workstation-mac.yml`, `workstation-linux.yml` (updater channel `workstation`, prereleases off). `update-feed.mjs` never writes workstation files into `latest*`, `beta*` or `nightly*`, and treats a missing or incomplete workstation build as a `::warning::`, never a blocker. The edition suffix comes after `<os>-<arch>`, so no filter written for standard names (`-win-x64.exe$` on polyth.app, `classifyReleasesAsset` of any server version) matches a workstation asset; the current server also rejects `-workstation` names outright. Build details: [Desktop](../dev/desktop.md#workstation-edition-build).

**Temporary: the edition tracks devel.** While the edition is used for daily testing, a full nightly build also builds the `*-workstation` targets (`channels: ['stable', 'nightly']` in the `plan` matrix) and, after publishing its own prerelease, replaces the edition assets on the newest **stable** release with them (`node scripts/ci/update-feed.mjs workstation`, then `gh release delete-asset`/`gh release upload` in the `publish` job). The nightly release itself never carries workstation files, the app still reads `workstation*.yml` from the Latest release with prereleases off, and a workstation install therefore updates to the newest nightly build and back to the next stable one. Reverting is removing that pair of steps and the `channels` entries; the stable path then builds the edition as before.

### Release channels

| Channel | Trigger | Version / tag | GitHub release | Desktop metadata |
|---|---|---|---|---|
| Nightly | The *Nightly release captain* agent dispatches `nightly.yml` after the source is ready (or a manual run); `repository_dispatch`; first successful run of the Kyiv day only | `X.Y.N-nightly` | prerelease | `latest*.yml` + `nightly*.yml` |
| Stable | Manual: **Actions → Nightly → Run workflow**, channel `stable`, ref `master` | `X.Y.N` | release, marked **Latest** | `latest*.yml` + `beta*.yml` |

The manual form also takes `ref` (default `devel`; use `master` for `stable`) and `target`; only `target=all` publishes a release. A manual `nightly` run is for retrying a failed nightly and is not deduplicated. Every channel's `ios-app` job uploads to TestFlight; only `stable` runs also distribute to external testers ([iOS / TestFlight](#ios--testflight)). Releases from before the channel split (`v0.1.132`–`v0.1.137`, plain `X.Y.N`) count as stable.

**The Test channel (`X.Y.N-beta`) was retired on 2026-11-12.** Nothing publishes `-beta` releases any more and the scripts refuse `channel=test`. Stable releases still carry `beta*.yml`, so an install that followed Test (updater channel `beta`) keeps receiving stable releases; current builds read a stored `test` choice and a `-beta` version as Stable.

The desktop app follows the channel chosen in **Settings → Desktop → Update channel**; until the user picks one, a build follows the channel it was published on (its version's prerelease id; `apps/desktop/src/updaterChannel.ts`). electron-updater's GitHub provider gives the channels their semantics:

- **Stable** — prereleases off; reads `/releases/latest`, which only a stable release becomes.
- **Nightly** — prereleases on, custom channel `nightly`: only `-nightly` releases.

Downgrades stay off, so switching to a channel whose newest build is older waits for that channel's next release. Installs built before the split (`0.1.137` and older) only check stable and stay put until the first stable release. The Atom feed lists about ten releases; per-channel pruning to three keeps every channel's newest release in it. Windows arm64 keeps its `latest-arm64` metadata on stable only; the builder does not produce Windows arm64. The macOS 12 build (`legacy-mac.yml`) follows stable releases only, whatever its channel setting says; see [Desktop](../dev/desktop.md#macos-12-build).

### Preparing the nightly

The nightly build compiles whatever is on its source branch when it is dispatched — the *Nightly release captain* agent dispatches it once the source is ready and green, so source readiness and the build are the same decision instead of two clocks that must line up. The captain template below names `master`, the branch most projects build from; this repository's captain has its charter edited to verify and push `devel` instead, and never pushes `master`, which only [promotion](#branches-devel-and-master) and the release workflow write. This repository has no nightly cron at all: `nightly.yml` has **no `schedule`**, and the host crontab has no nightly dispatch either, so a night the captain does not build has no nightly. The `@polyth/agents` **Agents** feature ships a *Nightly release captain* template that owns the night's unmerged work, pushes verified green `master` before release, and leaves the source ready for the nightly build and night release: it inspects every open session and isolated worktree, judges and criticises each one against its actual diff, finishes or discards the ones it can settle, merges completed work and de-isolates and archives it, keeps a decision that genuinely needs a person by pinning that session with the options written down, makes small reversible fixes and missing tests, delegates bounded work to Polyth subagents, verifies the blocking gates the nightly runs, pushes `master` to `origin` once all gates are green and then dispatches the nightly. Its charter is a starting point each project reviews and edits in the agent editor; it never signs or publishes, and it does not replace explicit release authorization or the decision to ship.

The captain's authority is deliberately wider than an ordinary session's: it works in the project's own sessions and may commit and merge unmerged work, and pushes verified green `master` to origin for the nightly build it then dispatches itself, because leaving finished work unmerged or unpushed is the defect it exists to remove. It must therefore leave nothing behind — every session it touched ends merged and archived, pinned for a person, discarded on purpose, or reported as blocked. Signing, publishing, live-data migration and weakening a security bound or a test remain the person's decisions.

One tool boundary currently bounds that authority: `agent.merge`, `agent.discard` and `agent.resolve` accept only a session the caller itself spawned (`sessionControlTool.ts`, the `session.parentId !== ctx.sessionId` guard), so the captain cannot merge or de-isolate an isolated worktree that belongs to another top-level session. For such a session the captain reviews the diff, reports it, and either delegates a child it owns to carry the work to `master` or records the pending decision for a person; it does not leave the claim that it merged work it cannot reach.

Create it from **Agents → Templates → For developers → Nightly release captain** (or start empty and pick the template). It replaces the earlier *Nightly reviewer* template, which only reviewed merged pull requests. Its defaults: daily at 02:30 local time, one rolling conversation, at most 2 runs a day, catch up once after downtime, skip an overlapping run, pause after 2 consecutive failures, decline a request nobody answers within 20 minutes so the run still reports, and notify on every finished run.

### Release notes

`node scripts/ci/release-notes.mjs` writes each release's body (and `title=Polyth X.Y.N · <Channel>` to `$GITHUB_OUTPUT`); the publish job fetches the source with full blob-less history for it.

- **Range**: from the previous release of the channel (nightly → nightly; stable → stable; retired `-beta` releases are never a base; a channel's first release → the newest older release of any channel) up to the built commit. Each body ends with a hidden `<!-- polyth-release: channel=… source=<sha> -->` marker, which gives the next release its exact range. Without a usable marker it falls back to the previous release's publication date, then to the newest 50 commits.
- **Sections**: ✨ New, 🚀 Improvements, 🐛 Fixes and a collapsed 🧰 Under the hood, from a leading bracketed type (`[Feature]`, `[Fix]`, `[Improvement]`, `[Performance]`, `[Docs]`, `[Chore]`, `[Issue]` as a fix, `[Design]` as an improvement… — this repository's own title style, stripped from the shown title; so is a session title's `Name — role:` prefix), else the conventional-commit type (`feat`, `fix`, `perf`, `docs`, `ci`…), else the subject's leading verb (`Add`, `Fix`/`Stop`/`Keep`, `Document`/`Type`…, Ukrainian `Додай`/`Виправ…` too), else Improvements. A commit that touches only docs, tests, `.agents`, `.github`, Markdown, the repository's own `scripts/` tooling or a lockfile (`package-lock.json`, `Cargo.lock`) is Under the hood. Each entry carries the first sentence of the commit body's first prose paragraph; a squash-merged body's leading bullet list of commit subjects (the pull request's commit titles) and heading lines are navigation, not prose, so they are skipped, and an entry whose body has no prose paragraph carries no summary. A sentence longer than 220 characters is cut at a word boundary and ends in `…`, and a cut that would land on a connector word (`…, so…`, `… and…`) drops it too. Merge, WIP and `fixup!` commits and repeated subjects are dropped.
- **Contributors**: every human author and `Co-authored-by` trailer, merged by email or exact name through the repository `.mailmap`, counted once per commit, most active first. A `users.noreply.github.com` address becomes an @-mention. Bot identities and AI agents (Claude, Cursor, Codex, OpenCode, Gemini, Copilot…) are skipped, including any trailer naming a model or harness, so a release credits people only. Add new contributor addresses to `.mailmap` to merge identities or get an @-mention.

The builder only sees **pushed** source: `devel` for nightlies, `master` for stable runs. Push the source changes before relying on a new builder workflow: an older source has no `update-feed.mjs`, so its publish job fails.

Platform behaviour of feed builds:

- **Windows** (unsigned NSIS) and **Linux** (AppImage) download and install in place, as with official releases.
- **macOS** builds are Developer ID signed and notarized when the builder has all of `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` (a partial set fails the build). Notarization runs in `scripts/ci/mac-notarize.mjs` (an `afterSign` hook, not electron-builder's `mac.notarize`): it submits without `notarytool --wait` and polls `notarytool info`, so a dropped connection to Apple retries instead of failing a submission Apple later accepts — only an `Invalid`/`Rejected` verdict, or about ten minutes without a verdict, fails the build (and a rejection prints Apple's log). Stapling retries for about seven minutes and then ships the notarized app unstapled with a workflow warning, because the Intel runners intermittently cannot reach Apple's ticket service. Such builds install in place. Without those secrets the builds are ad-hoc signed and cannot be installed in place: the app reports the new version, and **Download** opens the release page (see [Desktop](../dev/desktop.md#release-and-updates)). A running ad-hoc build stays in that manual mode, so moving to signed builds needs one manual reinstall.
- Installs that predate the feed (version `0.1.0`) look for updates in `Polyth/Polyth`, whose releases were private then and hold none of the feed builds; they need one manual reinstall from the feed.
- Android and iOS have no in-app update path from this feed. The release's `Polyth-<version>-android.apk` is a debug build (`com.polyth.mobile.dev`), installed by hand. The store app ships through Google Play ([Android / Google Play](#android--google-play)), and iOS through TestFlight.

## Version metadata

Run locally:

```bash
node scripts/release-version.mjs
```

Exports:

| Variable | Purpose |
|---|---|
| `POLYTH_VERSION` | Stable semver without `v` |
| `POLYTH_RELEASE_TAG` | `vX.Y.Z` |
| `POLYTH_ANDROID_VERSION_CODE` | Android versionCode |
| `POLYTH_IOS_MARKETING_VERSION` | iOS marketing version |
| `POLYTH_IOS_CURRENT_PROJECT_VERSION` | iOS build number seed/override |

## Release checklist

0. Let the *Nightly release captain* agent (see [Preparing the nightly](#preparing-the-nightly)) leave the nightly source branch green, pushed and dispatched — it starts the nightly itself; nothing fires on a clock.
1. Promote the `devel` commit to release with **Promote devel to master** ([branches](#branches-devel-and-master)) only after CI on `devel` is green; a refused drift check means a `master` hotfix must reach `devel` first.
2. Leave `bump_version` on `auto` for the deterministic increment (or force `patch`/`minor`/`major`; use `none` to release the version already on `master`). The workflow applies the aligned version, pushes the bump commit itself and forwards it to `devel` — do not edit the manifests by hand.
3. Run **Build apps** first when you only need smoke artifacts.
4. Run **Release** from `master` for an actual release.
5. Confirm desktop/macOS/Windows signing secrets before release.
6. Choose Android Play and npm publication explicitly.
7. Leave `draft=false` for a real release; this is the moment desktop auto-update becomes visible.
8. Monitor the nightly run (the external builder's until the cutover) and TestFlight processing; promote with a manual `stable` run.
9. A stable run attaches `polyth-winget-<version>.tar.gz` to the release
   ([Desktop package managers](#desktop-package-managers-homebrew-cask-and-winget)); submit it
   to `microsoft/winget-pkgs` with `wingetcreate update`. The desktop cask needs nothing here:
   Homebrew's autobump follows the release once the cask is merged.
