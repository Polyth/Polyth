// Project templates: ready-made kinds of project the creation wizard offers,
// contributed by packages (`host.projectTemplates`). The host stores them and
// never names a package; the server registers the same ids with who may make
// and see them. A project remembers its template in `composition.template`.
import type { ProjectTemplateDefinition } from "@polyth/web-sdk";

const registry = new Map<string, ProjectTemplateDefinition>();
const listeners = new Set<() => void>();
let version = 0;

function bump(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

/** Register (or replace by id; the same owner only). The returned function removes only this
 *  registration; a superseded one is a no-op. */
export function registerProjectTemplate(definition: ProjectTemplateDefinition): () => void {
  const owner = definition.ownerPackageId;
  if (owner !== undefined) {
    // An id carries its package's id, and a different package cannot take it.
    if (definition.id !== owner && !definition.id.startsWith(`${owner}.`)) {
      throw new Error(`project template "${definition.id}" must start with its package id "${owner}"`);
    }
    const held = registry.get(definition.id);
    if (held && held.ownerPackageId !== owner) {
      throw new Error(`project template "${definition.id}" is already registered by another package`);
    }
  }
  registry.set(definition.id, definition);
  bump();
  return () => {
    if (registry.get(definition.id) !== definition) return;
    registry.delete(definition.id);
    bump();
  };
}

export function getProjectTemplate(id: string | undefined): ProjectTemplateDefinition | undefined {
  return id === undefined ? undefined : registry.get(id);
}

export function listProjectTemplates(): ProjectTemplateDefinition[] {
  return [...registry.values()];
}

export function subscribeProjectTemplates(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function projectTemplatesVersion(): number {
  return version;
}
