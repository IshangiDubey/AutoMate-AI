import { z } from 'zod';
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

const tavilyResponseSchema = z.object({
  query: z.string().optional(),
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string(),
      content: z.string().default(''),
      published_date: z.string().nullable().optional(),
    }),
  ),
});

export interface TavilySearchProviderOptions {
  apiKey: string;
  timeoutMs?: number;
  baseUrl?: string;
  fetchFn?: typeof fetch;
}

function isHttpOrHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Real HTTP search adapter for the Tavily Search API (`POST /search`).
 * Uses backend-only API key via `Authorization: Bearer` header, bounded timeouts,
 * strict Zod response validation, URL protocol filtering, and secret redaction.
 */
export class TavilySearchProvider implements SearchProvider {
  readonly name: SearchProviderName = 'tavily';
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: TavilySearchProviderOptions) {
    this.apiKey = options.apiKey.trim();
    this.timeoutMs = options.timeoutMs ?? 10_000;
    const base = (options.baseUrl ?? 'https://api.tavily.com').replace(/\/+$/, '');
    this.endpoint = `${base}/search`;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  private redact(text: string): string {
    if (!this.apiKey) return text;
    return text.split(this.apiKey).join('[REDACTED]');
  }

  async search(request: SearchRequest): Promise<SearchResponse> {
    if (!this.isConfigured()) {
      throw new ToolError(
        'Tavily search API key is missing. Configure SEARCH_API_KEY in server/.env.',
        {
          code: 'SEARCH_PROVIDER_NOT_CONFIGURED',
          statusCode: 503,
          retryable: false,
        },
      );
    }

    const boundedMaxResults = Math.min(Math.max(Math.trunc(request.maxResults), 1), 10);
    const controller = new AbortController();
    let timedOut = false;

    const onCallerAbort = () => controller.abort();
    if (request.signal) {
      if (request.signal.aborted) {
        throw new ToolError('Search request was cancelled.', {
          code: 'TOOL_CANCELLED',
          statusCode: 499,
          retryable: false,
        });
      }
      request.signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          query: request.query,
          max_results: boundedMaxResults,
        }),
        signal: controller.signal,
      });

      if (response.status === 429) {
        throw new ToolError(
          'Tavily search rate limit exceeded. Please retry later.',
          {
            code: 'SEARCH_RATE_LIMITED',
            statusCode: 429,
            retryable: true,
          },
        );
      }

      if (response.status === 401 || response.status === 403) {
        throw new ToolError(
          'Tavily search authentication failed. Verify SEARCH_API_KEY in server/.env.',
          {
            code: 'SEARCH_AUTH_FAILED',
            statusCode: 502,
            retryable: false,
          },
        );
      }

      if (!response.ok) {
        throw new ToolError(
          `Tavily search provider returned HTTP ${response.status}.`,
          {
            code: 'SEARCH_PROVIDER_ERROR',
            statusCode: 502,
            retryable: response.status >= 500,
          },
        );
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        throw new ToolError(
          'Tavily search provider returned malformed JSON.',
          {
            code: 'SEARCH_INVALID_RESPONSE',
            statusCode: 502,
            retryable: false,
          },
        );
      }

      const parsed = tavilyResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new ToolError(
          'Tavily search provider returned an unexpected response schema.',
          {
            code: 'SEARCH_INVALID_RESPONSE',
            statusCode: 502,
            retryable: false,
          },
        );
      }

      const results: SearchResultItem[] = parsed.data.results
        .filter((item) => isHttpOrHttpsUrl(item.url))
        .slice(0, boundedMaxResults)
        .map((item) => ({
          title: item.title.trim(),
          url: item.url.trim(),
          snippet: item.content.trim().slice(0, 1000),
          publishedDate: item.published_date ?? null,
        }));

      return {
        provider: 'tavily',
        query: request.query,
        results,
      };
    } catch (error) {
      if (error instanceof ToolError) {
        throw error;
      }

      if (timedOut) {
        throw new ToolError(
          `Tavily search request timed out after ${this.timeoutMs}ms.`,
          {
            code: 'SEARCH_TIMEOUT',
            statusCode: 504,
            retryable: true,
          },
        );
      }

      if (request.signal?.aborted) {
        throw new ToolError('Search request was cancelled.', {
          code: 'TOOL_CANCELLED',
          statusCode: 499,
          retryable: false,
        });
      }

      const rawMessage = error instanceof Error ? error.message : 'Unknown network error';
      throw new ToolError(
        `Tavily search request failed: ${this.redact(rawMessage)}`,
        {
          code: 'SEARCH_PROVIDER_ERROR',
          statusCode: 502,
          retryable: true,
        },
      );
    } finally {
      clearTimeout(timer);
      if (request.signal) {
        request.signal.removeEventListener('abort', onCallerAbort);
      }
    }
  }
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

  if (provider === 'tavily') {
    return new TavilySearchProvider({
      apiKey: env.SEARCH_API_KEY,
    });
  }

  return new UnconfiguredSearchProvider(
    provider,
    `Live "${provider}" search adapter is not implemented yet. Configure SEARCH_PROVIDER=tavily with SEARCH_API_KEY, or keep SEARCH_PROVIDER=none.`,
  );
}
