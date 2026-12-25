import { describe, expect, it, vi } from 'vitest';
import {
  TavilySearchProvider,
  UnconfiguredSearchProvider,
  createWebSearchTool,
} from '../tools/index.js';

describe('Phase 7 — TavilySearchProvider (mocked HTTP transport)', () => {
  const fakeKey = 'tvly-test-secret-key-987654';

  it('sends Authorization header, validates results, and filters non-HTTP(S) URLs', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          query: 'LangGraph checkpointing',
          results: [
            {
              title: 'LangGraph Docs',
              url: 'https://langchain-ai.github.io/langgraph/',
              content: 'Durable execution and checkpointing.',
              published_date: '2026-01-10',
            },
            {
              title: 'Unsafe link',
              url: 'javascript:alert(1)',
              content: 'Should be filtered out.',
            },
            {
              title: 'File link',
              url: 'file:///etc/passwd',
              content: 'Should be filtered out.',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const provider = new TavilySearchProvider({ apiKey: fakeKey, fetchFn });
    expect(provider.isConfigured()).toBe(true);

    const res = await provider.search({
      query: 'LangGraph checkpointing',
      maxResults: 5,
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('https://api.tavily.com/search');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${fakeKey}`,
    );
    expect(String(init?.body)).not.toContain(fakeKey);

    expect(res.provider).toBe('tavily');
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toEqual({
      title: 'LangGraph Docs',
      url: 'https://langchain-ai.github.io/langgraph/',
      snippet: 'Durable execution and checkpointing.',
      publishedDate: '2026-01-10',
    });

    // Integrates cleanly with research.web_search tool
    const tool = createWebSearchTool(provider);
    expect(tool.id).toBe('research.web_search');
  });

  it('handles 429 rate limits honestly as retryable ToolError', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('Too Many Requests', { status: 429 }),
    );
    const provider = new TavilySearchProvider({ apiKey: fakeKey, fetchFn });

    await expect(
      provider.search({ query: 'rate limit test', maxResults: 3 }),
    ).rejects.toMatchObject({
      code: 'SEARCH_RATE_LIMITED',
      statusCode: 429,
      retryable: true,
    });
  });

  it('handles 401/403 authentication failure without leaking the API key', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(`Unauthorized for ${fakeKey}`, { status: 401 }),
    );
    const provider = new TavilySearchProvider({ apiKey: fakeKey, fetchFn });

    let caught: Error | null = null;
    try {
      await provider.search({ query: 'auth test', maxResults: 2 });
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).toMatchObject({
      code: 'SEARCH_AUTH_FAILED',
      statusCode: 502,
      retryable: false,
    });
    expect(caught?.message).not.toContain(fakeKey);
  });

  it('handles 500 server errors and malformed JSON honestly', async () => {
    const fetch500 = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('Internal Error', { status: 500 }),
    );
    await expect(
      new TavilySearchProvider({ apiKey: fakeKey, fetchFn: fetch500 }).search({
        query: 'error test',
        maxResults: 2,
      }),
    ).rejects.toMatchObject({
      code: 'SEARCH_PROVIDER_ERROR',
      retryable: true,
    });

    const fetchBadJson = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('not-json', { status: 200 }),
    );
    await expect(
      new TavilySearchProvider({ apiKey: fakeKey, fetchFn: fetchBadJson }).search({
        query: 'bad json test',
        maxResults: 2,
      }),
    ).rejects.toMatchObject({
      code: 'SEARCH_INVALID_RESPONSE',
      retryable: false,
    });

    const fetchBadSchema = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ wrong: true }), { status: 200 }),
    );
    await expect(
      new TavilySearchProvider({ apiKey: fakeKey, fetchFn: fetchBadSchema }).search({
        query: 'bad schema test',
        maxResults: 2,
      }),
    ).rejects.toMatchObject({
      code: 'SEARCH_INVALID_RESPONSE',
      retryable: false,
    });
  });

  it('enforces timeouts and redacts the API key from thrown network errors', async () => {
    const fetchHang = vi.fn<typeof fetch>((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
    });

    await expect(
      new TavilySearchProvider({
        apiKey: fakeKey,
        timeoutMs: 25,
        fetchFn: fetchHang,
      }).search({ query: 'timeout test', maxResults: 2 }),
    ).rejects.toMatchObject({
      code: 'SEARCH_TIMEOUT',
      statusCode: 504,
      retryable: true,
    });

    const fetchLeak = vi.fn<typeof fetch>().mockRejectedValue(
      new Error(`Connection reset while sending ${fakeKey}`),
    );
    let caught: Error | null = null;
    try {
      await new TavilySearchProvider({
        apiKey: fakeKey,
        fetchFn: fetchLeak,
      }).search({ query: 'secret redaction', maxResults: 2 });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught?.message).not.toContain(fakeKey);
    expect(caught?.message).toContain('[REDACTED]');
  });

  it('supports caller cancellation and keeps UnconfiguredSearchProvider fail-closed', async () => {
    const controller = new AbortController();
    controller.abort();

    const provider = new TavilySearchProvider({
      apiKey: fakeKey,
      fetchFn: vi.fn<typeof fetch>(),
    });
    await expect(
      provider.search({
        query: 'cancel test',
        maxResults: 2,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'TOOL_CANCELLED' });

    const unconfigured = new UnconfiguredSearchProvider('none');
    expect(unconfigured.isConfigured()).toBe(false);
    await expect(unconfigured.search()).rejects.toMatchObject({
      code: 'SEARCH_PROVIDER_NOT_CONFIGURED',
      statusCode: 503,
    });
  });

  it('live Tavily API integration check (gated on SEARCH_PROVIDER=tavily & SEARCH_API_KEY)', async () => {
    if (
      process.env.SEARCH_PROVIDER !== 'tavily' ||
      !process.env.SEARCH_API_KEY?.trim()
    ) {
      console.warn(
        '[NOT RUN — TAVILY UNAVAILABLE] Configure SEARCH_PROVIDER=tavily and SEARCH_API_KEY to execute live Tavily search verification.',
      );
      return;
    }

    const provider = new TavilySearchProvider({
      apiKey: process.env.SEARCH_API_KEY,
    });
    const res = await provider.search({
      query: 'LangGraph documentation',
      maxResults: 2,
    });
    expect(res.provider).toBe('tavily');
    expect(res.results.length).toBeGreaterThan(0);
  });
});
