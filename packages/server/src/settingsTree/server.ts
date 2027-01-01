// The settings tree of a running server: whose settings a turn reads, and how
// an allowed change is made as the person who allowed it.
import { roleAtLeast, type AgentCapabilityContribution, type SpaceContext, type ToolExecutionContext } from "@polyth/contracts";
import { hasInstanceOwnerAuthority } from "@polyth/contracts/instance-authority";
import type { ServerSettingsTree, UnattendedSettingsAsks } from "@polyth/plugins";
import { guardrailsForUser } from "../accountGuardrails.ts";
import { privateRoomParent } from "../accountLimits.ts";
import type { HttpHandler } from "../httpCore.ts";
import { readAsPerson, requestAsCaller } from "../requestAs.ts";
import type { RuntimeEpochSessionService } from "../sessions.ts";
import { createSettingsAreas, type SettingsAreas } from "./areas.ts";
import { coreSettingsAreas } from "./core.ts";
import { createSettingsAgentTool, SETTINGS_TOOL_ID, SETTINGS_TOOL_NAME } from "./tool.ts";
import type { SettingsPerson } from "./source.ts";
import { createSettingsTree, type SettingsTree } from "./tree.ts";
import { forbidden } from "./values.ts";

interface ServerSettingsDeps {
  /** The server's whole HTTP handler, once it is made. */
  handler(): HttpHandler;
  /** The Space a turn is in, with its person's own role there. */
  personSpace(userId: string | undefined, spaceId: string): SpaceContext | undefined;
  isInstanceOwner(userId: string, spaceId: string): boolean;
  requestPermission: RuntimeEpochSessionService["requestAgentToolPermission"];
  unattended(): UnattendedSettingsAsks | undefined;
}

export function createServerSettingsTree(deps: ServerSettingsDeps): {
  areas: SettingsAreas;
  tree: SettingsTree;
  tool: AgentCapabilityContribution;
  service: ServerSettingsTree;
} {
  const areas = createSettingsAreas();
  for (const [id, area] of Object.entries(coreSettingsAreas)) areas.add(id, area);
  const tree = createSettingsTree(areas);

  const person = ({ actorUserId, spaceId, projectId }: ToolExecutionContext): SettingsPerson => {
    const space = spaceId ? deps.personSpace(actorUserId, spaceId) : undefined;
    if (!space) throw forbidden("This turn acts for nobody, so there is no one whose settings to open");
    // What such an account may open is its owner's to decide, page by page.
    if (guardrailsForUser(space.userId)) throw forbidden("This account does not manage Polyth's settings");
    return {
      projectId,
      roomOf: privateRoomParent(projectId),
      request: readAsPerson(deps.handler(), { userId: space.userId, spaceId: space.spaceId }),
      may: (who) => who === "owner" ? deps.isInstanceOwner(space.userId, space.spaceId) : roleAtLeast(space.role, "admin"),
    };
  };

  const tool = createSettingsAgentTool({
    tree,
    person,
    later: ({ sessionId }, ask) => deps.unattended()?.keep(sessionId, ask),
    made: ({ sessionId }, ask) => deps.unattended()?.made(sessionId, ask),
    async ask(ctx, card, allowed) {
      const verdict = await deps.requestPermission({
        spaceId: ctx.spaceId!,
        projectId: ctx.projectId,
        cwd: ctx.cwd,
        sessionId: ctx.sessionId,
        toolId: SETTINGS_TOOL_ID,
        toolName: SETTINGS_TOOL_NAME,
        owner: "polyth",
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        change: { card, make: allowed },
      });
      if (verdict === "permission-required") throw forbidden("Nobody can be asked in this chat now");
      return verdict === "allow" ? "allow" : "deny";
    },
  });

  return {
    areas,
    tree,
    tool,
    service: {
      add: (id, area) => areas.add(id, area),
      async allow(rc, { card, projectId, ...edit }) {
        const request = requestAsCaller(rc.req);
        if (!request) throw forbidden("only a person can allow this change");
        return tree.apply(edit, {
          request,
          projectId,
          roomOf: privateRoomParent(projectId),
          may: (who) => who === "owner" ? hasInstanceOwnerAuthority(rc) : roleAtLeast(rc.space.role, "admin"),
        }, card);
      },
    },
  };
}
