// Package-supplied containers of a project's session list (for example session
// folders): the registry behind `host.sessions.registerContainers`, the pure
// arrangement both navigators draw (desktop SessionList, phone
// MobileNavigator) and the device-local open/closed state of each container.
import { useSyncExternalStore } from "react";
import type { SessionContainer, SessionContainerDefinition } from "@polyth/web-sdk";

const definitions: SessionContainerDefinition[] = [];
const listeners = new Set<() => void>();
let active: SessionContainerDefinition | null = null;
let releaseActive: (() => void) | null = null;
let revision = 0;

function notify(): void {
  revision += 1;
  for (const listener of [...listeners]) listener();
}

function activate(): void {
  releaseActive?.();
  releaseActive = null;
  active = definitions[0] ?? null;
  if (active?.subscribe) releaseActive = active.subscribe(notify);
  notify();
}

/** One definition is active at a time: the first registered. Removing it
 *  hands over to the next. */
export function registerContainers(definition: SessionContainerDefinition): () => void {
  if (
    !definition
    || typeof definition.id !== "string"
    || !definition.id
    || typeof definition.containersOf !== "function"
    || typeof definition.containerOf !== "function"
  ) {
    throw new Error("session containers need an id, containersOf and containerOf");
  }
  if (definitions.some((candidate) => candidate.id === definition.id)) {
    throw new Error(`session containers "${definition.id}" are already registered`);
  }
  definitions.push(definition);
  if (definitions.length === 1) activate();
  return () => {
    const index = definitions.indexOf(definition);
    if (index < 0) return;
    definitions.splice(index, 1);
    if (index === 0) activate();
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The active definition; the component re-renders when it, its containers
 *  or its filing change. */
export function useSessionContainers(): SessionContainerDefinition | null {
  useSyncExternalStore(subscribe, () => revision, () => revision);
  return active;
}

export interface ContainerNode<T> {
  container: SessionContainer;
  depth: number;
  children: ContainerNode<T>[];
  /** Items filed directly in this container, in the given order. */
  items: T[];
  /** Items in this container and every container below it. */
  total: number;
}

/** File items into the containers' tree. A container whose parent is unknown,
 *  itself, or part of a cycle stands at the top; an item whose key names no
 *  container stays loose. Containers keep the given order among siblings. */
export function arrangeContainers<T>(
  containers: readonly SessionContainer[],
  items: readonly T[],
  keyOf: (item: T) => string | undefined,
): { roots: ContainerNode<T>[]; loose: T[] } {
  const byKey = new Map<string, ContainerNode<T>>();
  for (const container of containers) {
    if (!container || typeof container.key !== "string" || byKey.has(container.key)) continue;
    byKey.set(container.key, { container, depth: 0, children: [], items: [], total: 0 });
  }
  const parentOf = (node: ContainerNode<T>): ContainerNode<T> | undefined => {
    const parentKey = node.container.parentKey;
    if (parentKey === undefined || parentKey === node.container.key) return undefined;
    return byKey.get(parentKey);
  };
  const cyclic = (node: ContainerNode<T>): boolean => {
    const seen = new Set<ContainerNode<T>>([node]);
    for (let parent = parentOf(node); parent; parent = parentOf(parent)) {
      if (seen.has(parent)) return true;
      seen.add(parent);
    }
    return false;
  };
  const roots: ContainerNode<T>[] = [];
  for (const node of byKey.values()) {
    const parent = cyclic(node) ? undefined : parentOf(node);
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const loose: T[] = [];
  for (const item of items) {
    const key = keyOf(item);
    const node = key === undefined ? undefined : byKey.get(key);
    if (node) node.items.push(item);
    else loose.push(item);
  }
  const settle = (node: ContainerNode<T>, depth: number): number => {
    node.depth = depth;
    node.total = node.items.length + node.children.reduce((sum, child) => sum + settle(child, depth + 1), 0);
    return node.total;
  };
  for (const root of roots) settle(root, 0);
  return { roots, loose };
}

/** Whether a container, or one below it, holds the item `has` accepts. */
export function containerHolds<T>(node: ContainerNode<T>, has: (item: T) => boolean): boolean {
  return node.items.some(has) || node.children.some((child) => containerHolds(child, has));
}

// Device-local open/closed choice per project container. Absent means
// "automatic": closed, except while it holds the open chat.
const OPEN_KEY = "polyth.sidebar.containerOpen";
const openListeners = new Set<() => void>();
let openState: Record<string, boolean> | null = null;
let openRevision = 0;

function readOpenState(): Record<string, boolean> {
  if (openState) return openState;
  openState = {};
  try {
    const raw = globalThis.localStorage?.getItem(OPEN_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "boolean") openState[key] = value;
      }
    }
  } catch {
    // A missing or unreadable choice means "automatic".
  }
  return openState;
}

const openKey = (projectId: string, containerKey: string): string => `${projectId}\u0000${containerKey}`;

export function setContainerOpen(projectId: string, containerKey: string, open: boolean): void {
  const next = { ...readOpenState(), [openKey(projectId, containerKey)]: open };
  openState = next;
  openRevision += 1;
  try {
    globalThis.localStorage?.setItem(OPEN_KEY, JSON.stringify(next));
  } catch {
    // Kept for this page when storage is unavailable.
  }
  for (const listener of [...openListeners]) listener();
}

/** `open(projectId, key, holdsActive)` answers the person's choice, or
 *  `holdsActive` while they made none. */
export function useContainerOpen(): (projectId: string, containerKey: string, holdsActive: boolean) => boolean {
  useSyncExternalStore(
    (listener) => { openListeners.add(listener); return () => { openListeners.delete(listener); }; },
    () => openRevision,
    () => openRevision,
  );
  const state = readOpenState();
  return (projectId, containerKey, holdsActive) => state[openKey(projectId, containerKey)] ?? holdsActive;
}
