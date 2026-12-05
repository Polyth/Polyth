// The one capability a package gets over the people room's folder: the folder of
// ONE chat the caller can open. The room's `Project.path` is a file
// (`PEOPLE_ROOM_NO_WORKSPACE`), so without this service a package reaches
// nothing there. Spaces §14.9.
import type { SessionService, SpaceContext } from "@polyth/contracts";
import { roomChatDirectory } from "./attachments.ts";
import type { ProjectRegistry } from "./projects.ts";

export const PEOPLE_ROOM_FILES_SERVICE = "people-room.files";

export interface PeopleRoomFiles {
  /** Absolute path of `<room>/_inbox/<sessionId>`, the chat's own files, when
   *  `sessionId` is a live chat of this Space's people room that the caller can
   *  open; `undefined` for everything else. The folder may not exist yet. */
  chatFolder(space: SpaceContext, sessionId: string): Promise<string | undefined>;
}

export function createPeopleRoomFiles(deps: {
  registry: Pick<ProjectRegistry, "peopleProject" | "peopleRoomFolder">;
  /** The caller's own scoped, access-controlled view of the Space. */
  forSpace: (space: SpaceContext) => { sessions: Pick<SessionService, "snapshot"> };
}): PeopleRoomFiles {
  return {
    async chatFolder(space, sessionId) {
      const room = deps.registry.peopleProject(space.spaceId);
      const folder = roomChatDirectory(deps.registry.peopleRoomFolder(space.spaceId), sessionId);
      if (!room || !folder) return undefined;
      // A chat the caller can't open answers like one that does not exist.
      const session = await deps.forSpace(space).sessions.snapshot(sessionId).catch((cause: unknown) => {
        if ((cause as { code?: unknown } | null)?.code === "not-found") return undefined;
        throw cause;
      });
      return session && session.projectId === room.id && session.id === sessionId ? folder : undefined;
    },
  };
}
