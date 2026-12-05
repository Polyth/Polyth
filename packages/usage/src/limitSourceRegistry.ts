// Limit sources other packages contribute (`usage-limit-sources` service).
//
// A trusted server package can show the usage of a provider Usage has no
// adapter for: as a recipe (one declared HTTP request and the fields of its
// answer, see `http.ts`) or, when reading it needs code (a signed request, a
// token refresh), as its own `QuotaProvider`. Either joins the Limits page,
// widget, status bar, alerts and delegation quotas like a built-in source.
//
// Only trusted server packages reach this service: a recipe may name host
// harness logins (OpenCode/Pi `auth.json` keys), which are deployment secrets.
import { createHttpQuotaProvider, parseQuotaProviderSpec, type HttpQuotaProviderOptions } from "./http.ts";
import type { QuotaProvider, UsageLimitService } from "./limits.ts";

export interface UsageLimitSourceRegistry {
  /**
   * Adds a source described by a recipe (`HttpQuotaProviderSpec`). Returns the
   * function that removes it; call it from the package's teardown. Throws on an
   * invalid recipe or an id another source already has.
   */
  declare(ownerPackageId: string, recipe: unknown): () => void;
  /** Adds a source whose reading needs code. Same id and removal rules. */
  add(ownerPackageId: string, provider: QuotaProvider): () => void;
  /** Sources a package contributed, by id, with their owner. */
  contributed(): { id: string; owner: string; name?: string }[];
}

const SOURCE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PACKAGE_ID = /^[a-z0-9@][a-z0-9@/._-]{0,127}$/;

const coded = (message: string, code: string) => Object.assign(new Error(message), { code });

export function createLimitSourceRegistry(opts: {
  limits: Pick<UsageLimitService, "register" | "unregister" | "providerIds">;
  /** Ids a contributed source may never take: every built-in adapter's id,
   *  configured or not, so a package cannot shadow one that signs in later. */
  reserved(): ReadonlySet<string>;
  http?: HttpQuotaProviderOptions;
}): UsageLimitSourceRegistry {
  const owners = new Map<string, { owner: string; name?: string }>();
  const add = (ownerPackageId: string, provider: QuotaProvider): (() => void) => {
    if (typeof ownerPackageId !== "string" || !PACKAGE_ID.test(ownerPackageId)) {
      throw coded("A limit source needs its package's id as owner", "invalid-input");
    }
    if (!provider || typeof provider.fetch !== "function" || typeof provider.id !== "string" || !SOURCE_ID.test(provider.id)) {
      throw coded("A limit source needs a lowercase id and a fetch function", "invalid-input");
    }
    if (opts.reserved().has(provider.id) || owners.has(provider.id) || opts.limits.providerIds().includes(provider.id)) {
      throw coded(`Limit source id "${provider.id}" is taken; choose another id`, "conflict");
    }
    // Accounts and a package-supplied fingerprint stay the package's own; only
    // what the Limits service reads is kept.
    const name = typeof provider.name === "string" ? provider.name.trim().slice(0, 64) : "";
    const source: QuotaProvider = {
      id: provider.id,
      ...(name ? { name } : {}),
      fetch: (signal) => provider.fetch(signal),
      ...(typeof provider.credentialFingerprint === "function"
        ? { credentialFingerprint: () => provider.credentialFingerprint!() }
        : {}),
    };
    owners.set(provider.id, { owner: ownerPackageId, ...(name ? { name } : {}) });
    opts.limits.register(source);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      if (owners.get(provider.id)?.owner !== ownerPackageId) return;
      owners.delete(provider.id);
      opts.limits.unregister(provider.id);
    };
  };
  return {
    add,
    declare(ownerPackageId, recipe) {
      let spec;
      try {
        spec = parseQuotaProviderSpec(recipe, `limit source of ${String(ownerPackageId)}`);
      } catch (error) {
        throw coded(error instanceof Error ? error.message : String(error), "invalid-input");
      }
      return add(ownerPackageId, createHttpQuotaProvider(spec, opts.http));
    },
    contributed: () => [...owners].map(([id, entry]) => ({ id, ...entry })),
  };
}
