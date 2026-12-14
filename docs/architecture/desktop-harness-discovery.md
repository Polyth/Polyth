# Desktop harness discovery and portability

Verification date: 2026-09-11.

This document describes the desktop bootstrap added after the original multi-harness foundation. The earlier `multi-harness.md` remains the design record for canonical sessions, switching and continuity; this document is authoritative for desktop executable discovery and platform support.

## Product contract

A desktop launch must not depend on the environment inherited from a terminal. For every known harness Polyth:

1. registers the harness in the desktop inventory before probing it;
2. probes installation without creating a canonical session;
3. resolves the native CLI from the inherited `PATH`, documented/common user install locations, then the user's login-shell `PATH` on POSIX;
4. records and launches the exact executable path that was discovered instead of repeating a bare-name lookup later;
5. refreshes native discovery after an explicit refresh/configuration change;
6. keeps unsupported or unauthenticated integrations visible with an honest state instead of silently hiding them.

Windows discovery honours `PATHEXT` and common npm/pnpm/Scoop/Chocolatey/WinGet-links/WindowsApps locations, plus the per-user directories the official installers write to and only add to the *User* PATH a running server never sees: Polyth's own npm prefix and Node.js (`%LOCALAPPDATA%\Polyth\npm`, `\Polyth\node`), Cursor (`%LOCALAPPDATA%\cursor-agent`, ahead of `~\.grok\bin`, which also ships an `agent.exe`), Antigravity (`%LOCALAPPDATA%\agy\bin`) and OMP (`%LOCALAPPDATA%\omp`). `.cmd` and `.bat` shims are launched through the Windows shell only after Polyth has resolved their exact path, with that path quoted. Claude Code's npm shim wraps a native `claude.exe`; Polyth runs that program directly (`windowsCmdShimTarget`) so SDK arguments never pass through `cmd.exe`; an older npm release whose shim runs `cli.js` hands the SDK that script, which it starts with `node`, while the short CLI reports (`--version`, `auth status`) keep the shim. A utility (small-model) CLI run through a shim quotes empty and spaced arguments and refuses an argv prompt containing shell syntax. The inherited `Path` is read case-insensitively and the child receives a single `PATH`, so a copied Windows environment keeps the user's directories. macOS discovery includes common Homebrew and user-local locations, and every platform also checks the install directories of the harness CLIs themselves (`~/.opencode/bin`, `~/.claude/local`, `~/.grok/bin`). Linux keeps the same search widening in addition to its durable process supervisor.

`POLYTH_<HARNESS>_BIN` overrides stay exact: when a user names a path, Polyth must not silently execute another binary.

## Execution ownership

Discovery portability and crash-safe switching are deliberately separate guarantees.

- **Linux:** Codex, Claude, ACP-family and Pi runtimes use the existing durable Polyth process authority. The bundled supervisor, release receipts, `/proc` identity and optional systemd user scope provide the evidence required by cross-harness switching and crash recovery.
- **Windows:** each local runtime (`createHarnessProcessAuthority`, `packages/harness-runtime/src/processAuthority.ts`) runs inside its own named Job Object through `polyth-job.exe` (`packages/harness-runtime/native/polyth-job.cs`, built by `build-supervisor.mjs` with the C# compiler that ships with Windows' .NET Framework 4.x, packaged under `resources/runtime-supervisor/win32/`). The job kills every member when its last handle closes, and no member can break away. The helper holds the only handle and ends the job when the command exits or the process that started it dies; if the helper is killed, the kernel ends the job. A job name that no longer exists is therefore kernel proof that the tree is gone. After a Polyth crash the next generation probes, or ends, the previous generation's exact job (`Local\polyth-runtime-<hash>-<generation>`, recorded as `containment` in the authority file), so sessions recover without a reboot, and cross-harness switching uses the same proof (`releaseHarnessProcessExecution`). Programs that launch children with `CREATE_BREAKAWAY_FROM_JOB` get access denied inside the job.
- **macOS:** there is no sealed kernel boundary, so each local runtime leads its own POSIX process group and is started with `POLYTH_RUNTIME_AUTHORITY=<authority>.<generation>` in its environment, which every process it starts inherits (the authority file records `containment: { kind: "process-group", pgid }`). After a Polyth crash the next generation reads the process table with environments (`ps -E`), ends every process carrying that tag, and ends the recorded group as a whole only while a tagged process is still in it, since a group id that outlived the runtime may belong to something unrelated. It starts once the table shows none of them. Before trusting an empty result it checks that `ps` really shows a child's environment, using a probe child with a one-off tag; if it does not, or a tagged process survives `SIGKILL`, the run stays fenced and the chat reports that the previous run could not be confirmed as stopped. A process that both left the group and dropped its environment is not found, which is why this is recovery evidence and **not** the durable release proof cross-harness switching needs (`durable: false`). An authority file written before this tag existed names nothing to look for and stays fenced until a reboot.
- **Windows without the helper:** normal execution and explicit disposal (`taskkill /T`) are supported, but a crashed execution stays fenced until a reboot.
- Therefore cross-harness switching remains blocked wherever the safe-switch algorithm has no durable release proof. Polyth must never turn best-effort process termination into a fictional proof.

## Desktop harness matrix

| Harness | Detection | Local execution | Auto routing | Notes |
| --- | --- | --- | --- | --- |
| OpenCode | Bundled binary first, then installed CLI fallback | Linux / macOS / Windows according to the existing OpenCode runtime support | Yes when configured | Existing provider/model configuration remains authoritative. |
| Codex | Shared desktop CLI resolver | Linux / macOS / Windows | Yes after native detail discovery proves readiness | Uses native `codex app-server`; source import remains cwd-scoped. |
| Claude Code | Shared desktop CLI resolver plus native auth status | Linux / macOS / Windows | Yes when authenticated | Agent SDK receives the exact discovered Claude executable. |
| Cursor | Shared desktop CLI resolver | Linux / macOS / Windows | No | ACP v1. Native sign-in status is still not independently verifiable, so explicit selection is required. |
| fx | Shared desktop CLI resolver | Linux / macOS / Windows | No | ACP v1. Authentication remains native/unknown until connection. |
| Grok Build | Shared desktop CLI resolver | Linux / macOS / Windows where the native CLI supports ACP | No | Native `grok agent stdio` ACP profile; authentication is verified by native initialization rather than credential-file inspection. |
| DeepSeek | Shared desktop CLI resolver; `dsh --version` must be a bare semver and `dsh --help` must name DeepSeek Harness, so the Debian distributed shell or another `dsh` is never launched | Linux / macOS / Windows; release proof for harness switching is Linux-only | No | `dsh --profile acp` with Polyth's subagent-free overlay. The API key is verified by the first turn; no credential file is read. |
| GitHub Copilot | Shared desktop CLI resolver; `copilot --version` must name GitHub Copilot CLI, so another `copilot` (the AWS Copilot CLI) is never launched | Linux / macOS / Windows (npm, Homebrew, WinGet links or GitHub's install script; when none is found, the Windows installer's `%LOCALAPPDATA%\GitHubCopilotCLI` and the copy the GitHub Copilot app unpacks under `<cache>/github-copilot-sdk/cli/<version>/`, searched by `packages/backend-copilot/src/preinstalled.ts`); release proof for harness switching is Linux-only | No | `copilot --acp --stdio` without its agent tools. Sign-in is read from the agent's answer to `session/new`, never from a credential file. |
| Mistral Vibe | Shared desktop CLI resolver for `vibe-acp` (`POLYTH_VIBE_BIN` overrides); `vibe-acp --version` must print `vibe-acp <semver>` | Linux / macOS / Windows (uv's `~/.local/bin`, Homebrew); release proof for harness switching is Linux-only | No | `vibe-acp` with Polyth's `VIBE_*` settings. The API key is checked by the Accounts list through `session/new` and proven by the first turn; no credential file is read. |
| OMP / oh-my-pi | Shared desktop CLI resolver | Linux / macOS / Windows where the native CLI supports ACP | No | Native `omp acp` profile. |
| Pi | Shared desktop CLI resolver | Linux / macOS / Windows | No | Native `pi --mode rpc` JSONL adapter. `sessionFile` is the durable native conversation identity; prompt admission uses correlated responses and terminal completion uses `agent_settled`. |

Generic ACP infrastructure does not scan arbitrary executables and guess protocols. A harness becomes runnable only through a package/profile that declares and verifies its native invocation contract. Pi is intentionally separate from ACP because its native RPC protocol has different framing, session and settlement semantics.

## Pi native RPC boundary

Polyth uses Pi's documented strict JSONL RPC rather than parsing terminal output or pretending it is ACP:

- LF-delimited JSON records are parsed with bounded buffering; malformed or oversized records close the authority instead of being guessed through.
- The correlated `prompt` response is native admission evidence. A lost response stays outcome-unknown and is never replayed speculatively.
- `sessionFile` from `get_state` is the native backend-session identity. `switch_session` must resolve to that exact path before a persisted leg is considered reattached.
- `message_update` text deltas stream into canonical assistant chunks; `message_end` is authoritative for the completed assistant message.
- Native tool start/end events map to canonical tool events.
- `agent_end` is not treated as terminal because Pi may still retry, compact or process queued continuations. Only `agent_settled` closes the canonical turn.
- `abort` is stronger than generic ACP cancellation: Pi responds only after the session is idle, so Polyth can confirm the abort operation rather than returning an invented acknowledgement.
- Native model and thinking-level selection use `set_model` and `set_thinking_level`; available models/levels come from Pi itself.
- The current adapter supports native images. Other attachment modalities remain explicitly unsupported rather than being silently coerced.

The upstream project is `earendil-works/pi`; the current CLI package is `@earendil-works/pi-coding-agent`.

## Catalog bootstrap

The existing Models package remains responsible for warming enabled harness catalogs during shell bootstrap, unless low-resource mode explicitly disables eager discovery. Roster metadata is process-free; detailed catalog discovery may open a temporary native metadata connection but does not create or bind a canonical execution leg.

Cursor, DeepSeek, fx, GitHub Copilot, Grok Build, Mistral Vibe, OMP and Pi remain excluded from automatic routing while their native authentication/readiness state cannot be positively established by the cheap installation probe. Detailed Pi discovery uses its native configured-model catalog; explicit selection is available when that catalog is ready.

## Failure semantics

- Missing CLI: `not-installed`.
- CLI found but it does not start (a launcher left pointing at a removed install, a file that cannot be executed): still `installed: false` / `not-installed`, plus `installBroken: { command, reason }` from `harnessStartFailure` (`@polyth/harness-runtime/executable-discovery`). Settings labels it "Installation broken" and offers Reinstall; the Accounts list gets `status.unavailable: "broken"` (or `"not-installed"`) from the error `code` a family's `status` throws and offers no sign-in. A client that does not know the field still shows Install. Every local backend reports it: where its probe or account `status` first runs the CLI, it throws `harnessBrokenInstallError(launcher, error) ?? error` and the probe answers `brokenInstallProbe(...)` (helpers in `@polyth/harness-runtime/executable-discovery`, re-exported by `@polyth/backend-acp/executable-discovery`). Remote-host probes do not classify it.
- Installed but native sign-in/configuration required: `auth-required` when the native detail path can prove it.
- Installed but a verified protocol contract is unavailable: `incompatible`; no current first-party desktop harness intentionally ships in this state.
- Probe/detail failure after a previously healthy snapshot: existing degraded/stale snapshot semantics apply.
- Unsupported durable release (macOS, or Windows without `polyth-job.exe`): ordinary execution remains available, but a cross-harness switch is rejected with an explicit safety reason.

The desktop must stay usable when any optional harness is missing or broken; one failed provider probe cannot block server startup or hide the remaining harnesses.
