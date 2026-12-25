import { createAgentMemory, type AgentMemoryService } from "../src/agentMemory.ts";

/** The memory service over a list, recording what it is asked. */
export function fakeMemory(over: { mode?: "auto" | "read-only" | "off"; broken?: Error; forgotten?: string[] } = {}) {
  const rows: any[] = [];
  const asked: unknown[][] = [];
  const creates: { input: any; options: any }[] = [];
  const updates: any[] = [];
  const state = { mode: over.mode ?? "auto", broken: over.broken };
  const store = {
    getPolicy: () => ({ mode: state.mode }),
    list: (_scope: unknown, { q }: { q?: string }) => ({ items: rows.filter((row) => !q || row.tags.some((tag: string) => tag.includes(q))) }),
    /** Every active record matches any words; none matches no words. */
    search(_scope: unknown, { q, limit, accept, fill }: any) {
      const active = rows.filter((row) => row.lifecycle === "active" && (accept?.(row) ?? true));
      const found = q ? active : [];
      const matches = found.slice(0, limit);
      return { items: [...matches, ...(fill ? active.filter((row) => !matches.includes(row) && fill.take(row)).reverse().slice(0, fill.limit) : [])] };
    },
    get: (_scope: unknown, id: string) => rows.find((row) => row.id === id),
    shortId: (_scope: unknown, id: string) => id,
    create(_scope: unknown, input: any, options: any) {
      if (state.broken) throw state.broken;
      creates.push({ input, options });
      if (over.forgotten?.includes(input.body)) return { status: "denied", message: "forgotten" };
      rows.push({ id: `m${rows.length + 1}`, revision: 1, updatedAt: rows.length, ...input });
      return { status: "committed" };
    },
    update(_scope: unknown, input: any, actor: string) {
      updates.push({ ...input, actor });
      const row = rows.find((item) => item.id === input.id);
      Object.assign(row, input.patch, { revision: row.revision + 1 });
      return { status: "committed" };
    },
  };
  const service = {
    async agentAccess(...args: unknown[]) { asked.push(args); return { store, scope: { projectId: "p" } }; },
  } as unknown as AgentMemoryService;
  return { service, rows, asked, creates, updates, state, agentMemory: createAgentMemory({ service: () => service, spaceOf: (task) => task.spaceId && { spaceId: task.spaceId } }) };
}
