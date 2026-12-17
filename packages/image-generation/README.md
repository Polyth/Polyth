# Images (`@polyth/image-generation`)

Lets agents generate and edit images with a model a Space admin chooses. The
provider of that model bills every call.

The package is one removable folder: the host never names it. It contributes

- the agent tool `image_generate` (`src/agentTool.ts`),
- the skill `polyth-images` (`src/agentSkill.ts`),
- the settings page **Settings → Images** (`widgets/ImageSettingsPage.tsx`),
- the route `GET|PUT /api/image-generation/settings` (`src/routes.ts`).

## Settings

One record per Space, in `<SpaceStorage>/packages/image-generation/settings.json`
(revisioned, written atomically with mode `0600`):

```ts
interface ImageSettings {
  enabled: boolean;                                    // default false
  model?: { harnessId: string; providerID: string; modelID: string };
}
```

It is off by default because it spends money. Any member can read it; only a
Space admin can change it. Turning it on without a model is allowed, and the
tool then tells the agent that no model is chosen.

## Which models are offered

Only models that can actually be asked for an image now (`src/models.ts`):

1. the server's runtime catalog lists the model with the capability tag
   `output:image`,
2. its provider is connected (`connected !== false`),
3. its harness answers `AgentRuntime.canGenerateImage(model) === true`, which
   means the backend has a direct image transport for that provider and a stored
   credential for it.

The server sends this list with the settings, and the page narrows it to the
models the viewer may see (`/api/models`). A saved model that stops being
eligible stays saved and is reported as unavailable; a different model is
rejected on save unless it is in the list.

Today only the OpenCode backend implements the transport
(`packages/backend-opencode/src/imageGeneration.ts`): OpenAI with an API key
(a ChatGPT sign-in does not count), Google Gemini and OpenRouter. This package
never sees a credential and makes no provider request itself.

## The tool

`image_generate({ prompt, images?, aspect?, path? })`, trust `network`,
mutating, so it follows the person's approval mode like any other change.

Before the provider is asked (`src/runtime.ts`):

- the call needs a Space and a project of that Space; the setting must be on and
  its model still eligible;
- remote (SSH) projects are refused: the files live on the other host;
- `images` are up to 4 project-relative PNG, JPEG or WebP files of at most
  10 MiB each. Absolute paths, `..` and anything that resolves outside the
  project through a link are refused. The type is read from the bytes;
- `path`, when given, is a project-relative file. Its folder may not pass
  through a link, and no file may already have that name with any image
  extension, so a clash never costs a generation;
- at most two generations run per Space at once.

Then exactly one `generateImage` request is made. It is never retried: a retry
could bill twice.

The result is saved as a new file, by default
`.polyth/images/<prompt-slug>-<UTC stamp>.<ext>` (mode `0600`), or at `path`
(mode `0644`). The extension follows the real format. Nothing is ever
overwritten; a name taken while the provider worked gets the next free suffix,
so a paid image is not lost. The tool returns the project-relative path and a
hint to show it with `![caption](path)`.

The tool and the skill are registered whenever the package is enabled. A Space
that has the setting off gets a clear refusal from the tool, not a hidden tool.

## Checks

```
node scripts/run-tests.mjs packages/image-generation/test/*.test.ts
node node_modules/typescript/bin/tsc --noEmit -p packages/image-generation/tsconfig.json
```

Not covered by tests: a real provider request. The wire formats in the OpenCode
backend follow the providers' documentation and are exercised against stubbed
responses only.
