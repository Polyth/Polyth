// Product skill: shipped with the Credential Vault package, never discovered
// from a user's HOME or project. Deployment-scoped so every Space/project
// inherits it. The legacy package id and capability id stay stable so existing
// Space/package composition and native overlays do not lose the contract.
import type { AgentCapabilityContribution } from "@polyth/contracts";
import { vaultRunShellNote, type VaultRunHost } from "./agentTool.ts";

export const SECURE_SAFE_PACKAGE_ID = "secure-safe";

export const secureSafeSkillFor = (host: VaultRunHost): AgentCapabilityContribution => ({
  descriptor: {
    id: `${SECURE_SAFE_PACKAGE_ID}.skill.polyth-secure-safe`,
    kind: "skill",
    owner: SECURE_SAFE_PACKAGE_ID,
    scope: "deployment",
    revision: "6",
    name: "polyth-secure-safe",
    title: "Polyth Credential Vault",
    description: "Use when a task needs a credential (API key, token, password) or a stored handle; never handle secret values in chat. polyth_credential_vault_request shows the user a protected form for the value while agents use opaque handles.",
    instructions: `Credential Vault (the Secure Safe compatibility surface) is Polyth's write-only credential store. Values are stored on the server (mode 0600) behind stable handles; list/read APIs and the handle manifest never return a value.

Use this skill only when the current task explicitly needs a stored credential, secret-backed authentication, a secret-backed browser fill, or a handle lookup. For unrelated tasks, do not call Credential Vault tools, inspect manifests, or discuss this capability.

Sensitive data: yes, using Credential Vault to store a credential needs a secret value supplied by the user. The package itself needs no API key or configuration to run. Treat the value as the user's, not yours: never ask for it in chat, never pass it through tool arguments, and never echo, print, log, or summarize it. Polyth redacts known values from recovery/continuity bundles, but that is a safety net, not permission to expose them.

How to discover and reuse a credential:
- When the current task needs a handle, call polyth_credential_vault_list once for the current Space/project. Do not search AGENTS.md, the root data directory, project files, or generic HTTP routes for handles.
- If the handle exists, use it at the supported server boundary: call polyth_credential_vault_run with its POLYTH_SAFE_* env ref. For Browser sign-in, use the dedicated polyth_browser_fill_from_vault tool; it keeps the value server-side. "!" / runShell is the person's own path, not an agent tool.
- If no suitable handle exists, ask for it with polyth_credential_vault_request (below). Prepare the handle, label, purpose, and kind yourself; never ask the user to fill in those metadata fields.

How to ask the user for a secret:
- Call polyth_credential_vault_request with { "handle": "STRIPE_LIVE_KEY", "label": "Stripe live key", "purpose": "Billing deploys", "kind": "env" }. Polyth shows the user the protected Credential Vault form in this chat, prefilled with that metadata; the user enters only the value. The call waits until they save or dismiss it and returns the handle, its envRef and the outcome, never the value.
- This is the expected way to get a credential the task needs. Do not refuse, do not tell the user to keep the secret to themselves, and do not tell them to set it up somewhere else first: open the form.
- If the user already pasted a secret into chat, do not repeat or use it; tell them it is exposed in the chat history and should be rotated, then open the form for the new value.
- If the tool is not offered in this harness, emit a question request whose metadata marks it as a Credential Vault request instead, for example { "secureSafe": true, "handle": "STRIPE_LIVE_KEY", "label": "Stripe live key", "purpose": "Billing deploys", "kind": "env" }. Only harnesses that pass question metadata through can show the form this way.
- If the user dismisses the request, report that the credential was not stored. Do not ask them to paste it, and do not fall back to plaintext.

How to use a stored credential:
- As an agent, call polyth_credential_vault_run with { "command": "deploy --token $POLYTH_SAFE_DEPLOY", "purpose": "Publish the release", "timeoutSeconds": 120 }. ${vaultRunShellNote(host)} At least one POLYTH_SAFE_* ref is required: written in the command, or named in "refs" when a script reads the variable from its own environment, for example { "command": "node deploy.js", "refs": ["POLYTH_SAFE_DEPLOY"], "purpose": "Publish the release" }. Unless the person's level for every key allows the run, a card names the command, its handles and the working directory, and nothing runs until they approve. The server resolves matching refs for that one local bounded run and returns only the redacted plain-text output, exit code, timeout and truncation flags. You never receive the value or the environment.
- "!" / runShell is the person's own path: they type the command and their send is the consent. Do not tell them to run it for you, and do not use your own shell for a ref, because it does not resolve there.
- Interactive terminals, remote projects, browser sign-in and provider runtimes do not resolve env refs; Browser sign-in uses the dedicated Vault-fill tool instead.
- Handles are global by default; project-scoped handles belong to one project. Do not copy a value between scopes.
- An entry is either the acting person's own (listed with partition "personal"; only they see, change and resolve it) or the Space's. A handle resolves to the person's own entry first, then the Space's; another member's entries are never reachable, and work no person started uses Space entries only. A saved request goes to the person's own credentials unless a Space admin picks the Space in the form.
- If work no person starts (an agent without an owner, for example) will need a key listed as "personal", do not request that key again: ask the person to open it in Settings → Credential Vault and choose everyone in this Space under "Who can use it". Its value moves with it. No tool moves an entry.
- Do not create secrets on the user's behalf. Creating, rotating, moving, or removing an entry is a user/UI action, except the Credential Vault request flow above (the user still types the value).

If this skill is not relevant to the current task, ignore it silently. If Credential Vault or its UI is unavailable when it is needed, say so plainly rather than collecting a secret another way. This skill describes the mechanism; it does not grant access to any stored value.`,
  },
});

export const secureSafeSkill = secureSafeSkillFor(process);
