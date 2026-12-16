import type {
  WebSearchFreshness,
  WebSearchProviderId,
  WebSearchSafeSearch,
} from "./settings.ts";

export interface WebSearchRequest {
  query: string;
  count?: number;
  freshness?: WebSearchFreshness;
}

export interface ProviderSearchRequest {
  query: string;
  count: number;
  region: string;
  safeSearch: WebSearchSafeSearch;
  freshness?: WebSearchFreshness;
  signal: AbortSignal;
  /** Receives query-level pictures (raw provider values) when the provider returns any. */
  reportImages?: (images: readonly unknown[]) => void;
}

export interface RawSearchResult {
  title?: unknown;
  url: unknown;
  snippet?: unknown;
  publishedAt?: unknown;
  /** A picture of the result, when the provider returns one per result. */
  image?: unknown;
}

export interface WebSearchResult {
  rank: number;
  title: string;
  url: string;
  snippet: string | null;
  publishedAt: string | null;
  /** http(s) URL of a picture for this result; absent when the provider gave none. */
  image?: string;
}

/** A picture the provider returned for the whole query, not for one result. */
export interface WebSearchImage {
  url: string;
  description?: string;
}

export interface WebSearchResponse {
  query: string;
  provider: WebSearchProviderId;
  results: WebSearchResult[];
  /** Pictures for the query as a whole (at most 8). */
  images?: WebSearchImage[];
  truncated: boolean;
  fallbackFrom?: WebSearchProviderId;
}

export interface SearchProvider {
  id: WebSearchProviderId;
  name: string;
  requiresCredential: boolean;
  /** Works without a credential and uses one when the Space has it configured. */
  acceptsCredential?: boolean;
  search(request: ProviderSearchRequest, credential?: string): Promise<RawSearchResult[]>;
}
