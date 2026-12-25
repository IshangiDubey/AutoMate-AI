import { env } from '../../../config/env.js';
import { ToolError } from '../../types.js';

export type SearchProviderName = 'none' | 'tavily' | 'serpapi';

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  publishedDate?: string | null;
}

export interface SearchRequest {
  query: string;
  maxResults: number;
  signal?: AbortSignal;
}

export interface SearchResponse {
  provider: SearchProviderName;
  query: string;
  results: SearchResultItem[];
}

export interface SearchProvider {
  readonly name: SearchProviderName;
  isConfigured(): boolean;
  search(request: SearchRequest): Promise<SearchResponse>;
}

/**
 * Default provider when `SEARCH_PROVIDER=none` or no API key is configured.
 * Fails honestly with `SEARCH_PROVIDER_NOT_CONFIGURED` — never fabricates results.
 */
export class UnconfiguredSearchProvider implements SearchProvider {
  readonly name: SearchProviderName;
  private readonly reason: string;

  constructor(name: SearchProviderName = 'none', reason?: string) {
    this.name = name;
    this.reason =
      reason ??
      'No web search provider is configured (SEARCH_PROVIDER=none). Configure SEARCH_PROVIDER and SEARCH_API_KEY in server/.env to enable live research.';
  }

  isConfigured(): boolean {
    return false;
  }

  async search(): Promise<SearchResponse> {
    throw new ToolError(this.reason, {
      code: 'SEARCH_PROVIDER_NOT_CONFIGURED',
      statusCode: 503,
      retryable: false,
    });
  }
}

export function createSearchProviderFromEnv(): SearchProvider {
  const provider = env.SEARCH_PROVIDER;

  if (provider === 'none') {
    return new UnconfiguredSearchProvider('none');
  }

  if (!env.SEARCH_API_KEY) {
    return new UnconfiguredSearchProvider(
      provider,
      `SEARCH_PROVIDER is set to "${provider}" but SEARCH_API_KEY is missing in server/.env.`,
    );
  }

  // Real Tavily/SerpAPI HTTP adapters can be added here when configured with credentials.
  // Until implemented and verified, report honest unconfigured status rather than faking results.
  return new UnconfiguredSearchProvider(
    provider,
    `Live "${provider}" search adapter is not implemented yet. Keep SEARCH_PROVIDER=none or register a SearchProvider implementation.`,
  );
}
