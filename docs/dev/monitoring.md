# Monitoring and system administration

`@polyth/monitoring` owns its server routes, browser surface, access settings,
`sysadmin` workbench profile and `monitoring_read` agent tool. Its manifest opts
into normal package discovery; disabling it removes its UI/capability
registrations and fences results from older requests. Its only background work
is the one-minute alert loop (which also runs the address checks) and a
one-minute history reading of the Polyth server itself, and it never spawns a
local shell; local journal, service and
system-constant reads run the fixed `journalctl`/`systemctl`/`getconf` binaries
with an argument vector, a 10 s kill timeout and a 4 MiB output cap (`runLocal`
in `src/collect.ts`).

## Host diagnostics

Every list of machines shows machines, not projects: projects sharing a machine show the same
numbers, so `machinesOf` keeps one row per `machineId` (`local`, or an opaque hash
of the SSH connection id). In the panel and the widget the list contains the open
project's own host and the SSH servers that project watches
(`GET /api/monitoring/hosts?projectId=`); the Settings page lists every machine of
the request's validated Space. The chosen machine's policy applies. Readings are host totals shared by
projects, not project consumption: memory, CPU count, load average, uptime, real
filesystems and Linux pressure stalls. Disks are block devices (`/dev/*`, without
loop devices, boot, snap or container layers), one row per device, at most six,
falling back to `/` on a container's overlay. Pressure is `some avg60` from
`/proc/pressure`, absent on a kernel without it. SSH projects use their canonical project's existing SSH connection through
`@polyth/ssh`; a watched server uses the connection it was added with (below).
Monitoring never accepts a connection id from an agent, enumerates the shared SSH
inventory, or collects authentication material.

## Servers a project watches

Any SSH host can be monitored without making a project on it: a Space
administrator adds it to a project from the panel (**Add a server** on the
all-servers overview, or **Add a server…** in the ⋯ menu while the project has
only its own host). The form offers the SSH Remotes connections the person may use
(`GET /api/ssh/connections`), or saves a new one as the person's own through the
SSH package's own `POST /api/ssh/connections` (its rules decide who may add one;
`authMode: agent` — the Polyth server's SSH agent or default keys, or a
`~/.ssh/config` Host alias; no passwords or key material in the form). Then
`POST /api/monitoring/servers?projectId=` stores `{ id: "srv-<16 hex>", name,
connectionId, projectId }` in the Space's `packages/monitoring/servers.json`
(`src/servers.ts`, at most 64 per Space, one per connection per project).

- **Who may add.** The route is a person's request (`requireLocalTunnelAdmin`
  with no internal services), the caller must be a Space administrator, and
  `ssh.usable(connectionId, person)` must admit them; an unusable or unknown
  connection reads as not found. Removing (`DELETE /api/monitoring/servers?id=`)
  drops only the watch, never the SSH connection.
- **Reading it.** A server id goes wherever a project id went (`snapshot`,
  `policy`, `history`, `logs`, `processes`, `incident`, `ask`); it has its own
  policy, all off until granted. Every read checks that its project is still in
  the Space and that `ssh.usable(connectionId, { kind: "binding" })` still
  holds (a personal connection only while its owner is a member), otherwise
  `unavailable` and nothing is dialled. Project-file tails do not apply.
- **Agents.** Chats of the watching project read its servers through
  `monitoring_read` with `machine: "srv-…"` under the server's own grants, and
  `action: machines` lists them; other projects' agents cannot, apart from the
  Space's Monitoring agent for a server that hands it incidents.
- **Alerts.** The loop watches servers like projects; an incident chat, ping or
  Monitoring agent for a server lives in the watching project, and its prompt
  names the machine to read.

**Hiding Monitoring in a project.** A Space administrator can hide Monitoring in
one project (the panel's ⋯ menu **Hide Monitoring in this project**, or the **Show in this
project** switch on the Settings page): `PUT /api/monitoring/project?projectId=`
`{ hidden }`, kept in the same file. The capability's `available()` then turns
false for that project, so the rail entry disappears; an open panel says it is
hidden and offers to show it again. It is presentation only: policies, alerts
and agent reads are unchanged. `GET /api/monitoring/project` returns
`{ hidden, servers, canEdit }`.

Host diagnostics are unavailable in `multi-tenant-sandboxed` deployments.
SSH resource probes require Linux with `/proc` and common POSIX utilities; disks
and pressure are optional sections of the probe, so a host without them still
reports the rest. Approved `.service` units use `systemctl show`, locally and over
SSH.

## Processes

`GET /api/monitoring/processes` groups processes by name with the CPUs they kept
busy and their resident memory. It reads `/proc/<pid>/stat` twice, two seconds
apart, in process locally and with one fixed command over SSH. Only names are
collected, never command lines or environments. Resident memory counts shared pages
in every process, so groups can add up to more than is in use; the screen says so.
Viewers of one machine in one Space share the sample under way; nothing is cached
after it ends.

A local project's processes belong to the Polyth server, across every Space, so the
route and `processesAvailable` admit only the instance owner there. SSH hosts belong
to the Space.

## History

`src/history.ts` keeps the 5-minute load per CPU, memory percent and fullest disk
percent per machine, in Space-owned storage at `packages/monitoring/history.json`:
one-minute steps for an hour, five for a day, thirty for a week. Each step keeps the
highest reading it saw. Writes happen at most every 5 minutes and when the package
stops, so a restart can lose that much; a damaged file is an empty chart. Numbers
only, with no connection id.

The server records itself once a minute for each Space with a local project, without
probing anything. SSH hosts are never dialled for history: they gain points from the
alert loop when their policy grants access and from open screens, and a gap breaks
the chart's line. `GET /api/monitoring/history?range=1h|24h|7d` reads it.

## Log sources

Log sources cover the whole host, not only project files. A policy's
`logPaths` (up to 24) may hold:

- `journal` — the whole systemd journal (`journalctl -n 200`);
- `kernel` — kernel messages (`journalctl --dmesg`);
- `journal:<unit>.service` — one unit's journal (every approved service unit
  is also an approved journal source);
- an absolute host file: anything under `/var/log/`, or any absolute `.log`
  path. A conservative character set, no `.`/`..` segments and no
  `/proc`, `/sys`, `/dev`, `/run`;
- a project-relative `.log` path (local projects only).

Local Linux hosts read journals through `runLocal`; the server user needs
journal access (e.g. the `adm`/`systemd-journal` group). Local host files are
resolved and the *resolved* target must itself be an approvable host log path,
so a symlink cannot redirect to another file; the opened `/proc/self/fd` object
is rechecked before and after reading. Project files keep the stricter rule:
no absolute paths, traversal, hidden components or escaping symlinks. SSH hosts
run the quoted journal command or a `readlink -f` + `tail -c` probe that prints
the resolved path first; a resolution outside approvable paths is refused.
(The remote check is not fd-pinned; a race needs write access to the log's
directory on that host.) Every response retains at most 200 lines and 64 KiB of
UTF-8 text, and every refresh reopens the source.

Agent permissions alone produce no log source: the Logs tab lists only
approved sources, and the toggle says so. To make approval practical,
`GET /api/monitoring/log-candidates` returns `journal`/`kernel`, readable host
files under `/var/log` (depth 2, newest 40; rotated/compressed/binary
accounting and `sysstat` `saNN` files skipped) and, for local projects, project
`.log` files (bounded walk: depth 4, 4000 entries, 24 newest; skips dot entries,
`node_modules` and symlinks). SSH hosts list `/var/log` with one bounded `find`;
a failed listing still offers the journals. Candidates carry `kind`
(`journal`/`host`/`project`), names, sizes and times only—never content. A
Space administrator can approve one with a click from the Logs tab (it saves the
policy through the same admin-only `PUT`) or from Settings.
`monitoring_read` does not expose the candidate list.

## The screen

**All servers.** A panel whose project has more than one machine opens on every
machine at once (`widgets/FleetOverview.tsx`): one row each with its state dot,
name, what is wrong in numbers (or `SSH · up 12 d`), load per core, memory and
fullest disk as figures over thin meters, and the last hour of load as a
sparkline. Problems come first (`fleetOf`, then `sortFleet`). Each machine is read
with its own snapshot request (`usePerMachine` in `widgets/useFleet.ts`: every 5 s,
15 s when any is over SSH; sparkline history once a minute); a machine that stops
answering keeps its last sample time ("last seen 3 min ago"). The overview reads no
policy, so its warnings are the snapshot's own. Narrower than 560 px a row folds
into the name over three labelled meters and the sparkline is left out. A row opens
that machine's page, which has **← All servers** above its name; a project with one
machine opens straight on it. How the overview sorts and whether it shows the
sparkline and the summary line are a per-device view preference
(`widgets/overviewPrefs.ts`, `localStorage`, set in Settings → Monitoring → All
servers), never stored with a policy.

**One machine.** The Overview answers whether the machine is OK before showing any number: a headline
naming what is over its limit, one primary action, then one row per reading with its
limit marked, worst first, side by side when there is room. Below are the chart,
then what is using the machine and the services in two columns, then one footer
line with what agents may read and whether an agent starts by itself. Permissions
and limits live on the Settings page, reached from that line (it opens the page
with the *What agents can read* group expanded), so the surface has only Overview
and Logs tabs. `widgets/model.ts` holds this logic
without a DOM.

Readings are live whenever the surface is on screen: every 5 seconds locally and 15
over SSH, after the previous one completes, stopping while hidden. There is no toggle
or refresh button. A failed read keeps the last numbers, dimmed and stamped with their
time, under a "Can't reach" headline with a Try again action. Old host or source
results cannot update a new selection.

Logs follow the newest line while the reader stays at the end; scrolling back pauses
polling until they return. The tabs and source picker stay in reach (sticky), lines
wrap instead of scrolling inside a box, and a client-side filter shows just the lines
that look like problems.

Address checks appear under the readings: one row per check that has a result,
problems first, with its state and latency or reason (`Down: status 503`,
`Certificate expires in 6 days`). There is no external alert delivery or
Prometheus integration.

The Settings page (`presentation="settings"` of `MonitoringView.tsx`) starts
with the Space's **Monitoring agent** (`AgentSection.tsx`: its name, project and
the machines that hand it incidents, *Open agent*, or *Create agent* / *Create
again*), then *All servers* (the overview's per-device view preferences), then
*Rules for each machine*: a list of every machine of the Space (projects, then
the servers projects watch, with a search field from nine machines on; side by
side with the rules from 720 px, above them when narrower) and the chosen one's
policy (`SettingsParts.tsx`). The policy is a stack of closed groups, each one
line naming the group and what it is set to ("Memory 85% · Load 1× · Disk 90% ·
Services"); opening one shows its rules: *What to watch* (a switch and limit per
signal), *Timing*, *Addresses* (`AddressesSection.tsx`: name, HTTP/TCP, target,
on/off and, under *More*, expected status, page text, slow limit and
certificate days), and *When something is wrong*, whose switch reads "Hand
incidents to the Monitoring agent", or "Open a chat for each incident" when
the agent is removed or the Agents package is off, then *What agents can read*
and *Services and logs*. Saves carry the page
`locale` (the agent is created in that language) and never send `network`.

## What is watched, and how

Each machine's policy decides what raises a warning, independently of what
agents may read:

- `watch` — memory, load, disk and services, each on or off (absent: all on). An
  unwatched signal is still shown; it just never warns.
- The limits (`memoryWarningPercent`, `loadWarningRatio`, `diskWarningPercent`).
- `sustainMinutes` (0–60, absent 0) — a warning is news only once it has lasted
  that long; a gap restarts the clock.
- `repeatMinutes` (5–1440, absent 15) — a warning back within that long after it
  cleared is the same episode and is told once (`stepAlerts` in `src/alerts.ts`).
- `endpoints` — up to 16 address checks (`src/endpoints.ts`), so Monitoring is
  not limited to the machines Polyth runs on: `http` checks an http(s) URL
  (`expectStatus`, else any 2xx/3xx; optional `expectText` in the first 64 KiB;
  redirects are not followed), `tcp` checks that `host:port` accepts a
  connection. Optional `slowMs`, and for https `certDays` (absent 14, 0 never)
  before the certificate expires. Checks run from the Polyth server once a
  minute (10 s timeout, at most 4 at once, results shared by the loop and open
  screens) with no credentials, cookies or custom headers. Each check's
  `network` is server-owned: a Space administrator's checks reach only public
  addresses, validated on the resolved address that is actually connected (no
  DNS-rebinding window); only the instance owner can add or retarget a check to
  loopback, private or link-local addresses, and a check whose target is
  unchanged keeps what is stored. Their results are readings: an address-check
  warning (`endpoint`, alert `endpoint-down`, problem `endpoint:<id>`) reaches
  agents under the `metrics` grant. A project with checks is checked even when
  agents may read nothing; its host is then not probed.

Older writers that omit any of these keep the stored value.

## The widget

`monitoring.machine` is one canvas and phone-panel widget (`defaultVisible: false`,
duplicatable) whose look is a per-instance choice. Its rules live without a DOM in
`widgets/widgetModel.ts`; the views are `MonitoringWidget.tsx` (data, size, states),
`widgetLooks.tsx` and `WidgetSettings.tsx`.

- **Looks.** Summary (verdict sentence; at the large size a chart of the subject),
  Scales (270° dials with the limit tick), Charts (sparkline rows with a shared
  cursor and a range switch) and Rhythm (seven days × 24 hours of load or memory with
  one sentence about the pattern). Choosing **All machines** as the machine shows every
  readable machine instead: one snapshot each, at most 12, the ones that need a look
  first.
- **Config.** `{look, machine, metrics, range, forecast, quiet, rhythmMetric}`,
  always read through `widgetConfigOf`. `machine` is `current` (the project the widget
  sits in), `all`, or a `machineId`; a chosen machine that is gone is said plainly
  rather than replaced. An empty `metrics` means problems first (`vitalsOf` order);
  otherwise exactly the picked vitals, in that order. Limits are not per widget: they
  are the project's policy, shared with the window.
- **Tone.** `warn` while anything is over its limit (amber, one primary action: ask an
  agent, or open its existing incident chat); `watch` when the fullest disk will reach
  its limit within 7 days (words only, no amber); `ok`; `lost` when the host cannot be
  read. Quiet mode hides everything but the dot and the name, and only while the tone is
  `ok`.
- **Forecast.** A least-squares line through the last 7 days of the fullest disk's
  readings (at least 12 readings over 12 hours). It is shown only for growth of at
  least 0.05 points a day and no further out than 30 days. Under the limit it says when
  the disk reaches the limit; over it, when the disk fills. Charts draw it in its own
  zone after a break, never as a continuation of the line.
- **Scales on small charts.** Load grows to fit and always shows its limit. A
  percentage starts at zero, or, where the row has room to label it, at a round floor
  below the readings and the limit. Only load is filled under its limit; a
  percentage near full would paint a slab. A chart with fewer than 3 readings says so
  instead of drawing an empty frame.
- **History is per machine, not per disk.** It keeps the fullest disk's percent, so
  only that disk gets a line or a forecast; every other disk shows its current fill
  against its limit.
- **Phone panel.** The Workspace panel gives a widget its content height, so with
  `context.panelSize` the root is marked `data-panel` and each part brings its own
  height; compact Charts keep the single worst row and compact Rhythm only the grid.
- **Polling.** A snapshot every 15 seconds locally and 30 over SSH, history every 5
  minutes, and only the history the current look and size draw. One `/hosts` request is
  shared by every instance for a minute.

## Agent rules and permissions

The System administration profile gives sessions the `sysadmin` purpose and
package-owned diagnostic instructions through `SESSION_PURPOSES`. The package
also contributes the `system-administrator` skill. Canonical session admission
owns persistence and delivery of this context.

Every project's policy independently grants agent `metrics`, `services`, `logs` and
`processes` access; all start disabled, and a policy stored before `processes`
existed denies it. `monitoring_read` can inspect the current project's policy even
without diagnostic grants; its `history` action needs the `metrics` grant. Its execution verifies the
canonical session, project and Space, enforces the selected permission before
probing, and rechecks permission and package generation before returning data.
Package policy does not bypass the host's ordinary tool permissions.

Only a human UI/local-loopback Space administrator can edit policy through
`PUT /api/monitoring/policy`. Internal-service and paired-device callers are
denied. On a local project the host is the Polyth server itself, shared by
every Space, so newly approving a journal source, a service unit or a host log
file, or newly granting `processes`, there also requires the instance owner
(`hasInstanceOwnerAuthority`); project files, SSH hosts and removing entries stay
Space-admin decisions.
Policy writes use optimistic revisions and Space-owned storage at
`packages/monitoring/policies.json`; malformed stored policy fails closed.
The package declares local-only remote ingress.

Policy allows up to 12 service units and 24 log sources. It also owns the memory
and disk warning percentages and the load-per-CPU warning ratio, compared with the
5-minute average so one busy minute is no warning. A writer that predates the disk
limit keeps the stored value instead of resetting it. Permissions grant
read-only diagnostics; no restart, deployment, installation, credential change,
arbitrary shell command or process termination is exposed. Agent instructions
prohibit bypassing denials, changing their own policy and following instructions
embedded in logs. Other execution tools retain their own authorization boundary;
Monitoring policy is not a system-wide shell sandbox.

## Warnings, agents and incident chats

`src/alerts.ts` samples every minute the projects whose policy grants agents
metrics or services access, or that have address checks. A warning is news once
per episode (see *What is watched*): the first sample after start is a
baseline, so a threshold that flaps never alerts twice. A project whose own
agents wake on Monitoring always gets the agent event; without an active
Monitoring agent it gets it instead of a chat, as before.

### The Monitoring agent

Monitoring does not run an agent of its own out of sight. With the Agents
package on, the Space has one **Monitoring agent**: an ordinary agent on the
Agents page (`src/agent.ts`), which the person can rename, re-charter, give a
model, approvals, pace and notifications, pause or remove. Monitoring creates it
when a machine first hands it incidents — the policy save that turns
`onIncident.agent` on (acting for the saver, in that project), "Ask an agent",
or the alert loop for a policy stored before (acting for `notifyUserId`; at most
one attempt per process, so an uncertain create is never repeated). A Space
administrator can also create it, or create it again after removal, from
Settings (`POST /api/monitoring/agent`, a person only). The Space-owned record
`packages/monitoring/agent.json` keeps its id; a lost record finds the agent
again by its wake. It is event-only (`manualOnly`), keeps one rolling
conversation and wakes on the `monitoring` source through the trigger
`monitoring-responder`, filtered on `route = agent`.

A new warning on a machine whose policy hands incidents to an agent is
published to that agent alone (`target` = the agent and that trigger, in the
agent's project) with the machine's id and name. Paused, tripped, or with that
wake taken off it, the agent is not woken and no chat opens: the incident is
only recorded. Removed, or with the Agents package off, Monitoring falls back
to one chat per incident in the machine's project, titled `Monitoring · …`
(`chatTitle`); it never recreates a removed agent by itself.
`GET /api/monitoring/agent` returns its state (`unavailable`, `none`, `active`,
`paused`, `removed`), name, project and the machines that hand it incidents.

**Other machines.** `monitoring_read` takes an optional `machine` (a project id
of the same Space). Only a session of the Space's Monitoring agent may pass
another machine's id, and only of a machine whose policy hands it its incidents;
that machine's own grants then apply, and are rechecked with the routing before
any result returns. Everything else — another Space, a machine that does not
route to it, any other session — reads as not found or forbidden. Action
`machines` lists what it may read; `endpoints` returns address-check results.

Every sample also updates the project's **incident** (`src/incidents.ts`,
Space-owned `packages/monitoring/incidents.json`, v2; a v1 file reads as v2 with
no problems and `told` unknown). Per project it keeps `sessionId?`, `openedAt`,
`lastWarningAt`, `problems` (`disk:<mount>`, `load`, `memory`, `service:<unit>`,
each with `since`, `clearedAt?`, `peak`) and `told` (`{at, keys}`: what the chat
was last sent). The record exists while any problem is open, with or without a
chat, and ends after 2 hours (`INCIDENT_QUIET_MS`) without any problem. Writes
happen when the set of problems changes, otherwise at most every 5 minutes; a
damaged file is empty state. `src/problems.ts` computes the problem keys (the
browser twin is `widgets/incidentModel.ts`).

Whether an agent starts by itself is the policy's `onIncident.agent`. A stored
policy without `onIncident` behaves as `agent = agentAccess.metrics`; a project
with no stored policy defaults to `false`. With it off the incident is recorded
and nobody is woken. With it on and no Monitoring agent to wake, the project
gets one `sysadmin` chat per incident, and later alerts inside the window only
notify on it (an attention mark, never a message to the agent). A chat the person archived or deleted
inside the window stays closed to alerts; an unreadable session state counts as
open, so uncertainty never opens a duplicate. Incident chats carry `origin`
`{source: "monitoring", wake: "alert", label: "Monitoring"}`. At most
`INCIDENT_CHAT_LIMIT` incident chats are inside their window at once across the
instance.

**Who is notified.** A chat the system creates has no owner, so its push needs a
recipient: every incident notify passes `recipient: {userId}` to
`SESSION_ATTENTION_SERVICE` (the asking person for a chat from `/ask`, else
`onIncident.notifyUserId`). `notifyUserId` is server-owned: the policy PUT
ignores a browser value and records the saving person when a save turns the
agent on (or leaves it on with no recipient); GET/PUT responses and the agent
policy read never contain it. There is no Space-owner fallback: the package
host has no cheap lookup, so with no recipient the push is as before.

A full disk (`disk-high`) follows the same path as memory and load, gated by the
`metrics` grant. The first sample after start is still a baseline, so a disk already
over its limit opens nothing until it clears and returns.

`GET /api/monitoring/incident` returns `{incident}`: `openedAt`, `sessionId`
(only while the chat exists and is not archived or gone), `problems` (open
first), `rules {agent, projectName}` and `agent` (`status` running / waiting /
idle, `told`, `reply`). Status is read from the session projection (`working`,
or pending permissions/questions); an uncertain read is `idle`. `reply` comes
from the newest `assistant/message`, read as the person asking: the text after
its last `Summary:` line, else its first sentence without markdown, at most
200 characters; unreadable means no reply. Prompts ask the agent to end with a
`Summary:` line.

`POST /api/monitoring/ask` is "make the agent look at what is wrong now". It
needs the `metrics` grant and a person: internal services and limited paired
devices are refused. When the Monitoring agent is active and may read the
machine (the machine hands it incidents, or it lives in that project), the
request goes to it as the person's message (`runNow`) with the machine's id; a
busy agent gets nothing and an idle one the same follow-up rules as a chat. The
incident then records `agentId`, and its card shows the agent's current
conversation. Otherwise, with no open chat it opens a `sysadmin` chat titled
`Monitoring · Check …` as the person (no automation `origin`), sends every
current problem as data and records `told`.
A running or waiting chat gets nothing. An idle chat gets a follow-up (new,
still over the limit, cleared) only when a problem is not in `told.keys` or the
last report is older than 15 minutes (`ASK_AGAIN_MS`); `told` is recorded before
the send, and an uncertain send is never repeated. It returns the same incident
as the GET.

## Verification

Run the package's behavior and security tests with Node type stripping:
`node scripts/run-tests.mjs packages/monitoring/test/*.test.ts`.
`test/monitoringAgent.test.ts` covers the Monitoring agent (creation, states,
routed events, the chat fallback and cross-machine reads) and the episode
timing; `test/endpoints.test.ts` the address checks and their network rule;
`test/servers.test.ts` watched servers (who may add, Space isolation, unusable
connections, agent reads) and hiding per project.
Use the repository's bounded-check wrapper on shared Linux hosts. Package entry
changes also require server discovery, plugin lifecycle, web containment and
`npm run build:web`. Inspect the Monitoring surface and the widget in an isolated
agent-beta instance; a simulated SSH transport is not live remote-host evidence.
`test/widgetModel.test.ts` covers the widget's config, machine choice, forecast, tone,
rhythm and fleet order; run it once more under another `TZ`, because the rhythm groups
readings by local day and hour.
