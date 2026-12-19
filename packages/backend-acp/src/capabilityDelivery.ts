import type { HarnessCapabilityApplicationReceipt, HarnessContext } from "@polyth/contracts";
import type { RpcPeer } from "@polyth/harness-runtime";
import type { AcpLaunchOverlay } from "./provisioner.ts";

interface StagedCapabilities {
  value: AcpLaunchOverlay;
  desiredRevision: string;
  capabilityIds?: string[];
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;

const TITLE_STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "to", "of", "for", "in", "on", "with", "from",
  "this", "that", "use", "using", "agent", "session", "project", "polyth",
]);

const titleTokens = (value: string): string[] =>
  value.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu)
    ?.map((token) => token.replace(/^[-_]+|[-_]+$/g, ""))
    .filter((token) => token.length >= 3 && !TITLE_STOPWORDS.has(token)) ?? [];

/**
 * ACP session_info_update is provider-authored metadata, but some agents build
 * its title from every text block in the prompt. Polyth appends capability text
 * as a separate block, so a provider can otherwise turn an internal heading
 * such as "Secure Safe routing" into the user's session title.
 *
 * Reject only titles strongly grounded in the injected capability projection
 * and not in the user's own prompt. This is provenance filtering, not a list of
 * product-specific banned phrases, so it applies honestly to every ACP profile.
 */
export function isCapabilityDerivedAcpTitle(
  title: string,
  capabilityText: string | undefined,
  userText: string | undefined,
): boolean {
  if (!capabilityText?.trim() || !title.trim()) return false;
  const candidate = titleTokens(title);
  if (candidate.length < 2) return false;
  const capability = new Set(titleTokens(capabilityText));
  const user = new Set(titleTokens(userText ?? ""));
  const capabilityHits = candidate.filter((token) => capability.has(token)).length;
  const userHits = candidate.filter((token) => user.has(token)).length;
  return capabilityHits / candidate.length >= 2 / 3
    && userHits / candidate.length < 1 / 2;
}

const promptText = (blocks: unknown): string =>
  (Array.isArray(blocks) ? blocks : []).flatMap((value) => {
    const block = object(value);
    return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
  }).join("\n");

/** ACP v1 guarantees text blocks, not native skills or system instructions.
 * Keep the user's blocks intact, including slash commands and attachments.
 * Bind text to the accepted native session, never to a newer staged overlay. */
export function configureAcpCapabilityDelivery(
  rpc: RpcPeer,
  context: HarnessContext,
  harnessId: string,
  agentCapabilities: unknown,
  capabilities: {
    peek(context: HarnessContext, harnessId: string): StagedCapabilities | undefined;
    acknowledge(receipt: HarnessCapabilityApplicationReceipt): void;
  },
): void {
  const nativeMcp = object(object(agentCapabilities)?.mcpCapabilities);
  const validateTransport = (servers: unknown, code: string, staged?: StagedCapabilities): unknown => {
    const rejected = new Set<string>();
    for (const value of Array.isArray(servers) ? servers : []) {
      const server = object(value);
      if (server?.type === "http" && nativeMcp?.http !== true) {
        const id = typeof server.name === "string" ? staged?.value.mcpCapabilityIds?.[server.name] : undefined;
        if (!id || !staged) throw Object.assign(new Error("ACP agent did not advertise HTTP MCP support"), { code });
        rejected.add(id);
        capabilities.acknowledge({
          target: { spaceId: context.spaceId, projectId: context.projectId, cwd: context.cwd, harnessId, ...(context.sessionId ? { sessionId: context.sessionId } : {}) },
          desiredRevision: staged.desiredRevision,
          capabilityIds: [id], outcome: "failed",
          reason: "ACP agent does not support native HTTP MCP; project tools remain available through polyth_mcp",
          evidence: { stage: "staged", source: "ACP initialize mcpCapabilities.http" },
        });
      }
    }
    if (!rejected.size || !staged) return servers;
    const filtered = (Array.isArray(servers) ? servers : []).filter((value) => {
      const server = object(value);
      const id = typeof server?.name === "string" ? staged.value.mcpCapabilityIds?.[server.name] : undefined;
      return !id || !rejected.has(id);
    });
    staged.value.mcpServers = filtered as AcpLaunchOverlay["mcpServers"];
    if (staged.capabilityIds) staged.capabilityIds = staged.capabilityIds.filter((id) => !rejected.has(id));
    return filtered;
  };
  // Attribute unsupported native transports explicitly. Unowned/unattributable
  // payloads still fail closed. The managed fallback needs no vendor config.
  const initial = capabilities.peek(context, harnessId);
  validateTransport(initial?.value.mcpServers, "unsupported", initial);
  const request = rpc.request.bind(rpc);
  const onNotification = rpc.onNotification.bind(rpc);
  let bound: {
    sessionId: string;
    staged: StagedCapabilities | undefined;
    userPromptText?: string;
    /** Projection text the native session last accepted on this binding. */
    deliveredText?: string;
    /** True once a usage_update with a `used` value was seen on this binding. */
    usageSeen?: boolean;
    /** Highest `used` observed since the projection was last sent. */
    peakUsed?: number;
    /** A native compaction/clear was inferred; send the projection again. */
    compacted?: boolean;
  } | undefined;

  // The runtime registers its notification handler after this delivery layer.
  // Filter only the untrusted title field; every other ACP update remains intact.
  rpc.onNotification = (handler) => onNotification((method, params) => {
    const payload = object(params);
    const update = object(payload?.update);
    const current = bound;
    if (
      method === "session/update"
      && current
      && payload?.sessionId === current.sessionId
      && update?.sessionUpdate === "usage_update"
    ) {
      const used = typeof update.usedTokens === "number" ? update.usedTokens
        : typeof update.used === "number" ? update.used : undefined;
      if (used !== undefined) {
        current.usageSeen = true;
        // ACP has no compaction event. A context that shrinks by more than
        // half against its peak since the last delivery means the agent
        // compacted or cleared it, taking Polyth's rules with it.
        if (current.peakUsed !== undefined && used < current.peakUsed / 2) current.compacted = true;
        current.peakUsed = Math.max(current.peakUsed ?? 0, used);
      }
    }
    if (
      method === "session/update"
      && current
      && payload?.sessionId === current.sessionId
      && update?.sessionUpdate === "session_info_update"
      && typeof update.title === "string"
      && isCapabilityDerivedAcpTitle(
        update.title,
        current.staged?.value.prompt?.text,
        current.userPromptText,
      )
    ) {
      handler(method, {
        ...payload,
        update: { ...update, title: undefined },
      });
      return;
    }
    handler(method, params);
  });

  rpc.request = async <T = Record<string, unknown>>(method: string, params: unknown, timeoutMs?: number): Promise<T> => {
    const input = object(params);
    if (method === "session/new" || method === "session/load" || method === "session/resume") {
      const staged = capabilities.peek(context, harnessId);
      const mcpServers = validateTransport(input?.mcpServers, "runtime-rejected", staged);
      const result = await request<T>(method, input && mcpServers !== input.mcpServers ? { ...input, mcpServers } : params, timeoutMs);
      const sessionId = method === "session/new" ? object(result)?.sessionId : input?.sessionId;
      if (typeof sessionId === "string" && sessionId.length > 0) {
        bound = { sessionId, staged };
      }
      return result;
    }
    const current = bound;
    if (method !== "session/prompt" || !current || !input || input.sessionId !== current.sessionId
      || !Array.isArray(input.prompt)) {
      return request<T>(method, params, timeoutMs);
    }
    // Instructions are `session-create`: a newer staged overlay never reaches
    // a live binding; only the text bound at session/new|load|resume is sent.
    const staged = current.staged;
    const projection = staged?.value.prompt;
    if (!staged || !projection) return request<T>(method, params, timeoutMs);
    current.userPromptText = promptText(input.prompt);
    // ACP has no system-prompt channel, so the projection rides the first
    // prompt after each bind. Without a usage signal compaction cannot be
    // seen, so every prompt repeats it (the safe default); once the agent
    // reports context occupancy it is re-sent only after a detected drop.
    const deliver = current.deliveredText === undefined || !current.usageSeen || current.compacted === true;
    const wasCompacted = current.compacted;
    if (deliver) { current.compacted = false; current.peakUsed = undefined; }
    let result: T;
    try {
      result = await request<T>(method, deliver ? {
        ...input,
        // The first user block remains first so native slash-command detection
        // is not replaced by the capability preamble. Some agents (DeepSeek
        // Harness) join adjacent text blocks without a separator, so the block
        // opens with its own paragraph break.
        prompt: [...input.prompt, { type: "text", text: `\n\n${projection.text}` }],
      } : params, timeoutMs);
    } catch (error) {
      if (wasCompacted) current.compacted = true;
      throw error;
    }
    if (bound === current) {
      if (deliver) current.deliveredText = projection.text;
      capabilities.acknowledge({
        target: {
          spaceId: context.spaceId,
          projectId: context.projectId,
          cwd: context.cwd,
          harnessId,
          ...(context.sessionId ? { sessionId: context.sessionId } : {}),
        },
        desiredRevision: staged.desiredRevision,
        capabilityIds: projection.capabilityIds,
        outcome: "unverifiable",
        reason: "ACP accepted the prompt text projection; native model consumption is not observable",
        evidence: {
          stage: "staged",
          source: deliver
            ? "ACP prompt text projection was appended; native model consumption is not observable"
            : "ACP prompt text projection already delivered on this native session binding and no compaction observed; not re-sent",
        },
      });
    }
    return result;
  };
}
