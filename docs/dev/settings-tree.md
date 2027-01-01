# Settings tree: what agents can change in Polyth

An agent changes Polyth with one tool, `polyth_settings`. It reads the settings
page by page (`""` → `monitoring` → `monitoring/logs`) or finds them by words,
then asks for a change. The person sees it on a card: where, what from and to,
what it opens up and the agent's reason. Allow makes the change **as that
person**, with the sign-in of the request that allowed it, through the same
routes the settings page uses. So no agent gets rights of its own, and every
check a route makes still decides.

- A wrong path or value, a change that is already made, and one this person may
  not make are answered to the agent and never reach the person.
- No automatic answer allows a change: no rule, Auto-approve or Full access.
- A scheduled run waits for nobody. Its request has to say why, since it is read
  later; it stays on the run's report with the same two buttons, and the agent
  is woken once it is answered. Only a press answers it: told "yes" in words, the
  agent asks again where the person is, and what they allow there settles both.
- What the card showed is all that is done: if the setting, or what it belongs
  to, changed meanwhile, the agent asks again. What refuses the person leaves
  the card open, because another sign-in of theirs may be let through.

The same tree answers `POST /api/settings/tree` and [`polyth settings`](cli.md)
for the person, without a card.

| Part | Where |
| --- | --- |
| What a page declares | `packages/plugins/src/settingsTree.ts` |
| Pages of the server itself | `corePreferences.ts` and `coreServer.ts` in `packages/server/src/settingsTree/` |
| Pages of packages | `packages/<id>/src/settingsPage.ts`, returned as `settings` by the server entry |
| Reading, planning, saving, the tool | `packages/server/src/settingsTree/` |
| Requests made as a person | `packages/server/src/requestAs.ts` |
| The card: its data, its look | `packages/contracts/src/settingsChange.ts`, `SettingsChange` in `apps/web/src/components/ui/` |

## Declaring a page

A package with a settings page (`hasSettings`) exports `settingsPage` from
`src/settingsPage.ts` and returns it from its server entry. An installed package
with trusted server code adds its own:
`host.services?.get(SERVER_SETTINGS_TREE)?.add(host.pluginId, settingsPage)`.

```ts
export const settingsPage: SettingsArea = {
  title: "Web search",
  about: "Which service agents search the web with, and how many results they get.",
  documents: [{
    get: "/api/web-search/settings",          // answers { settings: {…}, revision }
    at: "settings",                           // where the values are
    who: "admin",                             // whom the route lets save
    fields: {
      provider: { type: "choice", title: "Provider", options: { auto: "Auto", keyless: "Free" }, default: "auto", risks: ["sends"] },
      results: { type: "number", title: "Maximum results", min: 1, max: 10 },
    },
  }],
};
```

Every option is described on its own line in `settingsTree.ts`. In short:

- **Routes.** A page reads with `get` and saves with `put`: by default `PUT` on
  the same path, with the whole document. `PATCH` and `POST` get only what
  changes. `at` is where the values are in the answer and `into` where they go
  in the body. A place has slashes, `style/titleRule`; in a list,
  `plans/id={item}` is the entry whose `id` that is.
- **Many of a kind.** `each` is one document per machine, project and the like;
  `rows` a list whose entries have their own routes, without those `except`
  marks as fixed.
- **One setting in several places.** Each document says with `when` what another
  setting of the page must be for it to count: the buttons are arranged for the
  project, or for all of them while `layout/scope` is `shared`. The agent sees
  one setting.
- **Names in braces.** Routes, places and the strings of `with` may name
  `{project}` (the chat's project), `{item}` of `each`, and for `rows` `{id}`,
  `{revision}` and any other value of the entry. In a private room `{project}`
  is the room; a list of projects has only the project the room belongs to, so
  there its entry is the chat's own.
- **Models and times.** `type: "model"` is `{ providerID, modelID, harnessId? }`
  in the document and `provider/model` to everyone who reads it; `type: "time"`
  a minute of the day, read as `08:30`.
- **Account settings.** `accountSettings(fields, "preferences/package.<id>")` is
  for what the page keeps with `host.preferences`.
- **Bounds, options and defaults** are the route's own. A list of fixed entries
  has `options` too, and a choice that sets several places at once says them in
  `sets`. Give `example` wherever the title does not say what a value looks
  like, and `default: null` where the setting may be none.
- **`about`** says only what a model could not guess: each word is read on every
  call.

Never declare a secret, a sign-in, who a person is or who may open what is
theirs. Full access is not offered either: only the person raises it. What
another tool changes is an area with only `tool`.

### Names and warnings on the card

`title` is the setting's name **in the very words of its page in English**, and
so are the names of its `options`; a value without one is read as a word,
`read-only` as `Read only`. The card looks the person's own words up by that
text, so a name that is not on the page stays English. Of two such names, say
both: `Text size: Code`. A package's own catalog comes first, then the shell's;
a page that keeps its words elsewhere gives them as `words` of
`host.settings.registerPage` ([ui.md §4.5](ui.md)).

`risks` names what turning a setting on, or changing it, opens up; the card has
one sentence for each. Use the ones there are (`SettingsRisk`): a new one needs
its sentence in all 12 catalogs (`settingschange.*`). `notice` is the place of a
warning the package itself carries.

### Tests

- `packages/server/test/settingsPages.test.ts` starts a server, gives every
  setting other values through its own routes and reads them back.
  `SETTINGS_PAGE=web-search` tries one page. A page with nothing to set is in
  its `NOTHING_TO_SET`, what that server cannot try in `NOT_TRIED`, each with
  the reason.
- `apps/web/test/settingsTreeClient.test.ts` starts the real web entries: every
  name and every choice has the person's words, every account setting survives
  the client that owns it, and every setting the search finds can also be
  reached by agents.

## When an agent is refused

A refusal that a setting decides names the call that asks for it
(`askForSetting("monitoring/logs", "on")`). The agent then asks the person in
one step instead of sending them to Settings.
