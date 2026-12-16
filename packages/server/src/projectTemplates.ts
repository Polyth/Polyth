/** Project templates a package contributed (`host.projectTemplates`). The host
 *  only stores ids and visibility; what a template looks like is the owning
 *  package's web registration. A registration lives while its package does. */
export interface ServerProjectTemplateEntry {
  id: string;
  visibility: "private" | "space";
  ownerPackageId: string;
  onProjectCreated?: (project: { id: string; spaceId: string; ownerUserId: string }) => void | Promise<void>;
}

export interface ProjectTemplateRegistry {
  register(
    ownerPackageId: string,
    definition: { id: string; visibility?: "private" | "space"; onProjectCreated?: ServerProjectTemplateEntry["onProjectCreated"] },
  ): () => void;
  get(id: string): ServerProjectTemplateEntry | undefined;
  /** Drop every template one package holds (it was disabled or unloaded). */
  dropOwner(ownerPackageId: string): void;
}

const TEMPLATE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export function createProjectTemplateRegistry(): ProjectTemplateRegistry {
  const entries = new Map<string, ServerProjectTemplateEntry>();
  return {
    register(ownerPackageId, definition) {
      const id = definition?.id;
      if (typeof id !== "string" || !TEMPLATE_ID.test(id) || ["__proto__", "prototype", "constructor"].includes(id)) {
        throw Object.assign(new Error("invalid project template id"), { code: "invalid-input" });
      }
      // An id carries its package's id, so one package cannot take another's.
      if (id !== ownerPackageId && !id.startsWith(`${ownerPackageId}.`)) {
        throw Object.assign(new Error("a project template id must start with its package id"), { code: "invalid-input" });
      }
      const held = entries.get(id);
      if (held && held.ownerPackageId !== ownerPackageId) {
        throw Object.assign(new Error("project template id is already taken"), { code: "conflict" });
      }
      const visibility = definition.visibility === "private" ? "private" : "space";
      const entry: ServerProjectTemplateEntry = {
        id, visibility, ownerPackageId,
        ...(typeof definition.onProjectCreated === "function" ? { onProjectCreated: definition.onProjectCreated } : {}),
      };
      entries.set(id, entry);
      // Only the registration that is still current removes the entry.
      return () => { if (entries.get(id) === entry) entries.delete(id); };
    },
    get: (id) => entries.get(id),
    dropOwner(ownerPackageId) {
      for (const [id, entry] of entries) if (entry.ownerPackageId === ownerPackageId) entries.delete(id);
    },
  };
}
