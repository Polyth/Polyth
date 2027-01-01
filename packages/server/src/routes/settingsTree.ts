// The same settings tree for the person and their command line. Their own
// request makes the change, so there is nobody else to ask.
import { roleAtLeast, type JsonObject } from "@polyth/contracts";
import { hasInstanceOwnerAuthority } from "@polyth/contracts/instance-authority";
import { privateRoomParent } from "../accountLimits.ts";
import type { RouteHandler } from "../http.ts";
import { requestAsCaller } from "../requestAs.ts";
import type { SettingsPerson } from "../settingsTree/source.ts";
import type { SettingsTree } from "../settingsTree/tree.ts";
import { forbidden, invalid } from "../settingsTree/values.ts";

export const settingsTreeRoute = (tree: SettingsTree): RouteHandler => async (rc) => {
  if (rc.path !== "/api/settings/tree" || rc.method !== "POST") return false;
  const request = requestAsCaller(rc.req);
  if (!request) throw forbidden("the control socket speaks for no person: sign in with `polyth login <url>`; an agent asks with its polyth_settings tool");
  const { action, path = "", projectId = "", ...rest } = await rc.body() as JsonObject;
  if (typeof path !== "string" || typeof projectId !== "string") throw invalid("path and projectId must be text");
  const person: SettingsPerson = {
    request,
    projectId,
    roomOf: privateRoomParent(projectId),
    may: (who) => who === "owner" ? hasInstanceOwnerAuthority(rc) : roleAtLeast(rc.space.role, "admin"),
  };
  const text = action === "find" ? await tree.find(path, person)
    : action === undefined || action === "read" ? await tree.read(path, person)
      : action === "set" || action === "add" || action === "remove" ? await tree.apply({ action, path, value: rest.value }, person)
        : undefined;
  if (text === undefined) throw invalid("action must be find, read, set, add or remove");
  rc.json(200, { text });
  return true;
};
