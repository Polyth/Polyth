# `@polyth/backend-hermes`

Nous Research's **Hermes Agent** as a Polyth harness, through its own ACP
(Agent Client Protocol) stdio server. Modelled on `packages/backend-copilot`.

## Launch: `hermes acp` behind a private HERMES_HOME

`hermes acp` (`hermes_cli/subcommands/acp.py:10-16`) starts a **viewer**, not an
agent: `HermesACPAgent.__new__` returns `GatewayACPAgent`
(`acp_adapter/server.py:287-292`), which attaches to — or auto-starts as a
`setsid`'d daemon (`hermes_cli/gateway_runtime_start.py:139-206`) — a gateway
keyed by `HERMES_HOME` (`gateway.sock`, `gateway.pid`, `gateway.lock`). That
daemon is shared with the person's own Hermes TUI/CLI, and on the rig it kept
running a turn, its queued tool and its model request after the viewer was
SIGKILLed. Polyth therefore never attaches to an ambient daemon: the profile's
`prepareLaunch` hook gives **every local launch its own home**, through the
shared `AcpProfile.prepareLaunch` in `packages/backend-acp` (session launches,
model discovery and the sign-in check alike). `src/overlay.ts` builds it. A
session's home sits beside its state file; discovery and sign-in launches get a
`polyth-acp-launch-*` folder in the temp directory, and any such folder older
than an hour (one whose release could not remove it) is swept before the next
temporary launch:

| in the launch home | why |
| --- | --- |
| linked: `SOUL.md`, `skills`, `memories`, `hooks`, `plugins`, `auth.json`, `.env`, `config.yaml`, `installs` (only when present) | the person's own settings, skills and credentials. Hermes writes through a link (`utils/files.py:226-268` renames onto `os.path.realpath`), so a sign-in or `hermes config set` inside a session lands in the real home. `.env` and `auth.json` are linked, never read or copied. |
| copied: `models_dev_cache.json` | read-mostly cache that rewrites itself |
| not linked: `tools` (passed as `HERMES_RUNTIME_DIR`, resolved, unless the person already set one) | with `installs` linked the launch counts as the checkout's owner and republishes `<checkout>/.hermes/bin/hermes{,-acp}` with `<HERMES_HOME>/tools/python-…` taken literally. A linked `tools` baked the temporary launch home into those shared launchers, so after the launch was removed every `hermes` exited 127 and Polyth showed Hermes as broken with no models. |
| private (absent): `cron/`, `kanban*`, `pairing/`, `platforms/`, `state.db*`, `sessions/`, `logs/`, `gateway.*`, `cache/`, `runtime/` | per-launch state; the daemon must own nothing another launch or the person's own CLI sees |

On Windows a directory link falls back to a junction; a file link has no
equivalent there, so the launch continues without it and the reason is logged
rather than copying a secret.

Environment added per launch (nothing else; `HOME` and `XDG_RUNTIME_DIR` are
kept so the agent's own shell commands inherit them):

- `HERMES_HOME=<launch>/home`
- `HERMES_MANAGED_DIR=<launch>/managed` — the managed config layer (below)
- `HERMES_GATEWAY_LOCK_DIR=<launch>/locks` — the host-gateway rendezvous lock
  otherwise lands in the person's `$XDG_STATE_HOME/hermes/gateway-locks`
  (`gateway/host_rendezvous.py:13`). The control socket is already keyed by the
  home hash (`gateway/control_socket.py:63-79`), so it moves with the overlay.

## Config overrides: Hermes' own managed layer, not a rewrite

Hermes deep-merges a second config file — the managed scope — over the person's
`config.yaml`: `load_config()` = defaults + `config.yaml` + managed
(`hermes_cli/config.py:1838-1843`), resolved from `$HERMES_MANAGED_DIR`
(`hermes_cli/managed_scope.py:41-60,132-180`). Polyth only writes that layer, so
the person's file is linked and never edited. The layer carries:

```yaml
agent:
  disabled_toolsets: [<the person's own list>, delegation]
approvals:
  timeout: 86400
updates:
  check: false
telemetry:
  shared_metrics: {enabled: false, send: false}
cron:
  catch_up_missed: false
kanban:
  review_dispatch: false
  dispatch_in_gateway: false
gateway:
  multiplex_profiles: false
```

`agent.disabled_toolsets` is the **union** of the person's list (flow list,
block list or a `hermes config set` scalar, `hermes_cli/config.py:2960`,
`agent/skill_utils.py:296-313`) and `delegation`, because the managed layer
replaces a list rather than appending to it. If that leaf cannot be read safely
(a flow-style `agent:` mapping, anchors/aliases, tabs, multiple documents, a
truncated flow list), Polyth writes the rest of the overrides, leaves `agent`
alone, and logs `native delegation stays enabled: …` — a degraded launch, never
a failed one.

`approvals.timeout` raises Hermes' own auto-deny (300 s by default,
`approval/context.py:405-415`) so Polyth's approval wait governs.

## Release: the daemon is stopped, per OS

`release()` runs `<hermes> gateway stop --yes` with the launch env, 15 s timeout,
best effort. On Linux the launch's systemd scope already ends the daemon with
the viewer; on macOS the `setsid`'d daemon escapes the process group, so this
stop is what actually ends it. A failed stop never fails the chat: the launch
home is removed regardless, and the next launch starts nothing from it.

## Messaging bots and cron: closed by the managed layer

An on-demand gateway runs `gateway run --quiet --idle-exit`
(`hermes_cli/gateway_runtime_start.py:129-136`) and would start adapters and the
cron ticker unless it were started with `--sessions-only`
(`gateway/run_bootstrap.py:506-510,931-932`, `gateway/run_startup.py:1244-1252`).
The ACP viewer's auto-start does not pass that flag
(`hermes_cli/gateway_client.py:345-390`), so the private daemon's platform block
does the same job from config:

- The managed layer sets `platforms.<id>.enabled: false` for every messaging
  id in the `Platform` enum (`gateway/config.py:247-266`) except `local`, plus
  the legacy `gateway.<id>` spelling the loader also merges as a platform block
  (`gateway/config_loader.py:176-182`). A config `enabled` key sets
  `_enabled_explicit` (`gateway/config_loader.py:167-172`), and the env pass
  then refuses to enable a platform from a token
  (`gateway/config_env.py:99-118`) — measured on the rig with
  `TELEGRAM_BOT_TOKEN`/`DISCORD_BOT_TOKEN` in `.env`:
  `load_gateway_config()` reports telegram/discord `True` without the block and
  `False` with it, and a live launch logs `No messaging platforms enabled` with
  no adapter connecting out.
- Cron and kanban have nothing to do in the launch: `cron/` and `kanban*` are
  private to the overlay and start empty, so the ticker has no jobs, and
  `cron.catch_up_missed: false` plus `kanban.dispatch_in_gateway: false` stop
  catch-up and gateway dispatch.
- Remaining limit: platform ids a plugin registers at runtime (the enum's
  `_missing_` path, `gateway/config.py:266-295`) are not in the generated list,
  and Hermes has no global "start no adapter" switch for them. The core ids and
  the token path are covered; a plugin platform with its own token is not.

## Sign-in

`initialize.authMethods` is `[detect_provider(), "hermes-setup"]`
(`acp_adapter/auth.py:34-51`): any method other than the terminal `hermes-setup`
means credentials resolved. Rig-verified: a configured home answered `custom`,
a credential-less one only `hermes-setup`. Neither `session/new` (created
without credentials, `acp_adapter/server.py:675-680`) nor `session/prompt` (a
provider failure becomes `end_turn`, `:947-955`) can answer it. A provider key
in the launch environment is reported as signed in without starting the agent;
the installation probe never starts the agent. Sign-in command: `hermes setup`
(terminal only, `hermes_cli/main.py:2212-2216`).

## MCP, approvals, usage, skills

- MCP (rig-verified): `session/new` stdio servers work, but the gateway turns
  each into `editor_<name>_<sha8>` (`gateway/session_local_mcp.py:107-114`), so
  the model sees `mcp__editor_<name>_<sha8>__<tool>` — a name a host cannot
  predict — and every `mcp-*` tool is *deferred* behind `tool_search`
  (`tools/deferral.py:452-468`). The streamable-HTTP transport did not register
  a tool on the rig at all (`tools/mcp/transport.py:290-312` preflight). The
  shared stdio bridge is still the right transport, so nothing is overridden
  for it; tools are visible only after `tools` looked them up through
  `tool_search`.
- Approvals: Hermes stays in its `default` (ask) mode; every approval reaches
  Polyth as `request_permission` (`acp_adapter/permissions.py:128-153`), with the
  auto-deny raised as described above.
- Usage: `reportsUsage: true`; the `session/prompt` result's `usage`
  (`acp_adapter/server.py:1098-1106`) becomes one aggregate `usage/recorded` per
  turn; native `usage_update` supplies occupancy.
- Tool names: kinds default to `other` (`acp_adapter/tools.py:59-61`) while a
  preview-less title is the tool's own name (`:189-194`), hence
  `toolNameFromTitle`.
- Skills: project `.hermes/skills` and `.agents/skills`
  (`agent/skill_utils.py:511,575-600`); user `$HERMES_HOME/skills` (created by
  `scripts/install.sh:1196`) and `~/.agents/skills`.

## Install, update, release source

`curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash` on POSIX,
`iex (irm https://hermes-agent.nousresearch.com/install.ps1)` on Windows
(`README.md:40,52`); update with `hermes update`. `HarnessReleaseSource` has no
GitHub kind, so the nearest one, `page`, reads the release API's `tag_name`.
`hermes --version` must print the product line (`Hermes Agent v1.0.0 (…)`,
`hermes_cli/_startup_fast.py:227,238`).

## Not in v1

- Native session import (`source`): sessions live in the gateway's `state.db`,
  and ACP already offers load/resume/list.
- Utility completion / small-model runner.
- Preinstalled-copy discovery beyond the install script's own directories.
- Failure notices: Hermes turns a prompt failure into an empty `end_turn`
  (`acp_adapter/server.py:947-955`), so there is no shape to classify.
- An **administrator's managed policy wins**: the managed scope is one directory
  and `HERMES_MANAGED_DIR` replaces `/etc/hermes` rather than adding to it
  (`hermes_cli/managed_scope.py:45-58`). When the launch environment already
  names one, or `/etc/hermes` exists, Polyth sets no `HERMES_MANAGED_DIR`, logs
  a note and gives up its own overrides — so the policy's delegation and bot
  settings stay in force and `delegationDisabled` is false.

## Verified on the rig

`packages/backend-hermes/test/hermes.integration.test.ts` (opt-in,
`POLYTH_TEST_HERMES_BIN`, local OpenAI-compatible SSE mock, no credentials, no
paid call): a streamed answer reaches the client, `delegate_task` is not among
the tools the mock received while `tool_search` is, `gateway.pid` is written
inside the launch overlay and not into the real home, and after `rpc.close()`
the recorded daemon PID is gone and the overlay directory is removed.

## Tests

`node scripts/run-tests.mjs packages/backend-hermes/test/*.test.ts packages/backend-acp/test/*.test.ts`

The integration test needs a real `hermes`. A throwaway install that touches
neither `~/.hermes` nor a global Python (verified on Linux aarch64 against
`NousResearch/hermes-agent` b862815, v1.0.0), from a clone in `$SRC` and a
scratch folder `$RIG`:

```sh
export UV_PYTHON_INSTALL_DIR=$RIG/uv-python UV_CACHE_DIR=$RIG/uv-cache
uv venv --python 3.14 $RIG/venv        # 3.12 resolves no core deps at this commit
(cd $SRC && uv export --extra acp --extra mcp --frozen --no-emit-project -o $RIG/reqs.txt)
printf 'Pillow==13.0.0\npynacl==1.6.0\n' > $RIG/overrides.txt   # the locked pins fail to build
uv pip install --python $RIG/venv/bin/python --override $RIG/overrides.txt -r $RIG/reqs.txt
uv pip install --python $RIG/venv/bin/python --no-deps --override $RIG/overrides.txt -e $SRC
# Without a named install-state folder Hermes' package manager switches the
# first launch to its own environment, which lacks the `acp` extra.
mkdir -p $RIG/home
HOME=$RIG/home HERMES_INSTALL_STATE_DIR=$RIG/pm-state POLYTH_TEST_HERMES_BIN=$RIG/venv/bin/hermes \
  node scripts/run-tests.mjs packages/backend-hermes/test/hermes.integration.test.ts
```

Run it in the background: an unguarded launch with a bot token in `.env` once
hung for more than ten minutes connecting its adapter, so the test carries its
own 240 s limit.
