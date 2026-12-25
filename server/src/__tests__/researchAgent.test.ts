import { describe, expect, it, vi } from 'vitest';
import { createDefaultAgentRegistry } from '../agents/registry.js';
import { ResearchAgent } from '../agents/researchAgent.js';
import type { LLMProvider } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import {
  UnconfiguredSearchProvider,
  createFetchUrlTool,
  createWebSearchTool,
  isBlockedIpAddress,
  validateSafeExternalUrl,
  type SearchProvider,
} from '../tools/index.js';
import { ToolExecutionEngine } from '../tools/executionEngine.js';
import { computeInputHash } from '../tools/policy.js';
import { ToolRegistry } from '../tools/registry.js';
import type {
  ToolExecutionPersistence,
  ToolExecutionRecord,
  VerifiedApprovalBinding,
} from '../tools/types.js';

const USER_ID = '507f1f77bcf86cd799439011';
const TASK_ID = '507f1f77bcf86cd7994390aa';

function makeMemoryPersistence(): ToolExecutionPersistence {
  const store = new Map<string, ToolExecutionRecord>();
  return {
    async findByIdempotencyKey(key, userId) {
      for (const rec of store.values()) {
        if (rec.idempotencyKey === key && rec.userId === userId) return { ...rec };
      }
      return null;
    },
    async findByExecutionId(id, userId) {
      const rec = store.get(id);
      return rec && rec.userId === userId ? { ...rec } : null;
    },
    async save(record) {
      store.set(record.executionId, { ...record });
      return { ...record };
    },
  };
}

function makeFakeLLM(
  handler: (schemaName: string) => unknown,
): LLMProvider {
  return {
    getMetadata: () => ({
      provider: 'gemini',
      model: 'fake-research-test-model',
      configured: true,
      supportsStructuredOutput: true,
      supportsUsageMetadata: false,
    }),
    async generateText() {
      return {
        content: 'ok',
        provider: 'gemini',
        model: 'fake-research-test-model',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
    async generateStructured(req) {
      const raw = handler(req.schemaName);
      return {
        data: req.schema.parse(raw),
        rawContent: JSON.stringify(raw),
        provider: 'gemini',
        model: 'fake-research-test-model',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
  };
}

describe('Research SSRF Guard', () => {
  it('blocks private, loopback, link-local, metadata, and non-HTTP URLs', async () => {
    expect(isBlockedIpAddress('127.0.0.1')).toBe(true);
    expect(isBlockedIpAddress('10.0.0.5')).toBe(true);
    expect(isBlockedIpAddress('172.16.0.1')).toBe(true);
    expect(isBlockedIpAddress('192.168.1.1')).toBe(true);
    expect(isBlockedIpAddress('169.254.169.254')).toBe(true);
    expect(isBlockedIpAddress('::1')).toBe(true);
    expect(isBlockedIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);

    const blockedUrls = [
      'file:///etc/passwd',
      'ftp://example.com/file',
      'http://localhost:5000/api/health',
      'http://127.0.0.1:27017/',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/',
      'http://[::1]:5000/',
      'http://user:pass@example.com/',
    ];

    for (const url of blockedUrls) {
      await expect(validateSafeExternalUrl(url)).rejects.toMatchObject({
        toolCode: 'SSRF_BLOCKED',
      });
    }

    // DNS resolving to private IP must also be blocked
    await expect(
      validateSafeExternalUrl('https://evil-rebind.example.com', async () => [
        { address: '10.0.0.2', family: 4 },
      ]),
    ).rejects.toMatchObject({ toolCode: 'SSRF_BLOCKED' });

    const safe = await validateSafeExternalUrl(
      'https://public.example.com/article',
      async () => [{ address: '93.184.216.34', family: 4 }],
    );
    expect(safe.hostname).toBe('public.example.com');
  });
});

describe('research.fetch_url Tool', () => {
  it('requires research:read scope, HITL approval, blocks unsafe redirects, and extracts bounded text', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('<html><head><style>body{}</style></head><body><script>evil()</script><h1>Hello</h1><p>World &amp; AI</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:5000/internal' },
        }),
      );

    const registry = new ToolRegistry();
    registry.register(
      createFetchUrlTool({
        dnsResolver: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    );

    const engine = new ToolExecutionEngine({
      registry,
      persistence: makeMemoryPersistence(),
    });

    const input = { url: 'https://example.com/page' };
    const approval: VerifiedApprovalBinding = {
      approvalId: 'appr-fetch-1',
      userId: USER_ID,
      taskId: TASK_ID,
      stepIndex: 0,
      toolId: 'research.fetch_url',
      executionId: 'exec-fetch-1',
      inputHash: computeInputHash(input),
      status: 'approved',
      expiresAt: new Date(Date.now() + 60_000),
    };

    // Denied without scope
    await expect(
      engine.execute({
        toolId: 'research.fetch_url',
        input,
        userId: USER_ID,
        userRole: 'user',
        userScopes: [],
        taskId: TASK_ID,
        stepIndex: 0,
        executionId: 'exec-fetch-1',
        approval,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_PERMISSION_DENIED' });

    // Denied without approval (allowExternal: true)
    await expect(
      engine.execute({
        toolId: 'research.fetch_url',
        input,
        userId: USER_ID,
        userRole: 'user',
        userScopes: ['research:read'],
        taskId: TASK_ID,
        stepIndex: 0,
        executionId: 'exec-fetch-1',
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_REQUIRED' });

    // Succeeds with scope + exact approval, strips script/style tags
    const ok = await engine.execute({
      toolId: 'research.fetch_url',
      input,
      userId: USER_ID,
      userRole: 'user',
      userScopes: ['research:read'],
      taskId: TASK_ID,
      stepIndex: 0,
      executionId: 'exec-fetch-1',
      approval,
    });
    expect(ok.status).toBe('completed');
    expect((ok.output as { text: string }).text).toBe('Hello World & AI');

    // Blocks redirect to internal loopback IP
    const redirInput = { url: 'https://example.com/redir' };
    const redirRec = await engine.execute({
      toolId: 'research.fetch_url',
      input: redirInput,
      userId: USER_ID,
      userRole: 'user',
      userScopes: ['research:read'],
      taskId: TASK_ID,
      stepIndex: 1,
      executionId: 'exec-fetch-2',
      approval: {
        ...approval,
        stepIndex: 1,
        executionId: 'exec-fetch-2',
        inputHash: computeInputHash(redirInput),
      },
    });
    expect(redirRec.status).toBe('failed');
    expect(redirRec.errorCode).toBe('SSRF_BLOCKED');
  });
});

describe('ResearchAgent & AgentRegistry', () => {
  it('registers all 5 specialist agents', () => {
    const registry = createDefaultAgentRegistry();
    expect(registry.listRegisteredNames()).toEqual([
      'Research',
      'Development',
      'DataAnalysis',
      'Productivity',
      'Finance',
    ]);
    expect(registry.has('Finance')).toBe(true);
  });

  it('fails honestly with SEARCH_PROVIDER_NOT_CONFIGURED when SEARCH_PROVIDER=none', async () => {
    const registry = new ToolRegistry();
    registry.register(createWebSearchTool(new UnconfiguredSearchProvider('none')));
    const engine = new ToolExecutionEngine({
      registry,
      persistence: makeMemoryPersistence(),
    });

    const queryInput = { query: 'TypeScript 6 features', maxResults: 5 };
    const approval: VerifiedApprovalBinding = {
      approvalId: 'appr-search-1',
      userId: USER_ID,
      taskId: TASK_ID,
      stepIndex: 0,
      toolId: 'research.web_search',
      executionId: 'exec-search-1',
      inputHash: computeInputHash(queryInput),
      status: 'approved',
      expiresAt: new Date(Date.now() + 60_000),
    };

    const agent = new ResearchAgent({ maxQueries: 1 });
    const llm = makeFakeLLM(() => ({ queries: ['TypeScript 6 features'] }));

    const result = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_ID,
      userRole: 'user',
      userScopes: ['research:read'],
      objective: 'Research TypeScript 6 features',
      step: {
        stepIndex: 0,
        title: 'Search TS 6',
        description: 'Look up TS 6 release highlights',
        agent: 'Research',
        toolName: 'research.web_search',
        requiresApproval: true,
        riskLevel: 'medium',
        approvalReason: 'External web search',
        acceptanceCriteria: 'Sources retrieved',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: llm,
      remainingDurationMs: 10_000,
      toolExecutor: engine,
      approval,
    });

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('SEARCH_PROVIDER_NOT_CONFIGURED');
    expect(result.retryable).toBe(false);
  });

  it('refuses execution without research:read scope or HITL approval', async () => {
    const fakeSearch: SearchProvider = {
      name: 'tavily',
      isConfigured: () => true,
      search: vi.fn(),
    };
    const registry = new ToolRegistry();
    registry.register(createWebSearchTool(fakeSearch));
    const engine = new ToolExecutionEngine({
      registry,
      persistence: makeMemoryPersistence(),
    });
    const agent = new ResearchAgent({ maxQueries: 1 });
    const llm = makeFakeLLM(() => ({ queries: ['LangGraph docs'] }));

    const noScope = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_ID,
      userRole: 'user',
      userScopes: [],
      objective: 'Research LangGraph',
      step: {
        stepIndex: 0,
        title: 'Search',
        description: 'Find docs',
        agent: 'Research',
        toolName: 'research.web_search',
        requiresApproval: true,
        riskLevel: 'medium',
        approvalReason: 'External',
        acceptanceCriteria: 'Found',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: llm,
      remainingDurationMs: 10_000,
      toolExecutor: engine,
    });
    expect(noScope.success).toBe(false);
    expect(noScope.errorCode).toBe('TOOL_PERMISSION_DENIED');

    const noApproval = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_ID,
      userRole: 'user',
      userScopes: ['research:read'],
      objective: 'Research LangGraph',
      step: {
        stepIndex: 0,
        title: 'Search',
        description: 'Find docs',
        agent: 'Research',
        toolName: 'research.web_search',
        requiresApproval: true,
        riskLevel: 'medium',
        approvalReason: 'External',
        acceptanceCriteria: 'Found',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: llm,
      remainingDurationMs: 10_000,
      toolExecutor: engine,
    });
    expect(noApproval.success).toBe(false);
    expect(noApproval.errorCode).toBe('TOOL_APPROVAL_REQUIRED');
    expect(fakeSearch.search).not.toHaveBeenCalled();
  });

  it('synthesizes grounded report and strips hallucinated citations (mocked SearchProvider)', async () => {
    const mockSearch: SearchProvider = {
      name: 'tavily',
      isConfigured: () => true,
      async search(req) {
        return {
          provider: 'tavily',
          query: req.query,
          results: [
            {
              title: 'Official LangGraph Docs',
              url: 'https://langchain-ai.github.io/langgraphjs/',
              snippet: 'LangGraph.js builds stateful multi-agent workflows.',
            },
          ],
        };
      },
    };

    const registry = new ToolRegistry();
    registry.register(createWebSearchTool(mockSearch));
    const engine = new ToolExecutionEngine({
      registry,
      persistence: makeMemoryPersistence(),
    });

    const queryInput = { query: 'LangGraph.js overview', maxResults: 5 };
    const approval: VerifiedApprovalBinding = {
      approvalId: 'appr-ok-1',
      userId: USER_ID,
      taskId: TASK_ID,
      stepIndex: 0,
      toolId: 'research.web_search',
      executionId: 'exec-ok-1',
      inputHash: computeInputHash(queryInput),
      status: 'approved',
      expiresAt: new Date(Date.now() + 60_000),
    };

    const llm = makeFakeLLM((schemaName) => {
      if (schemaName === 'ResearchQueryPlan') {
        return { queries: ['LangGraph.js overview'] };
      }
      return {
        summary: 'LangGraph.js enables stateful multi-agent orchestration.',
        keyFindings: ['Supports persistent state and interrupts.'],
        citedUrls: [
          'https://langchain-ai.github.io/langgraphjs/',
          'https://hallucinated.example.com/fake-source',
        ],
        gaps: ['Production deployment benchmarks not returned.'],
      };
    });

    const agent = new ResearchAgent({ maxQueries: 1 });
    const result = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_ID,
      userRole: 'user',
      userScopes: ['research:read'],
      objective: 'Research LangGraph.js',
      step: {
        stepIndex: 0,
        title: 'Research LangGraph.js',
        description: 'Summarize core capabilities',
        agent: 'Research',
        toolName: 'research.web_search',
        requiresApproval: true,
        riskLevel: 'medium',
        approvalReason: 'External search',
        acceptanceCriteria: 'Grounded summary with verified URLs',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: llm,
      remainingDurationMs: 10_000,
      toolExecutor: engine,
      approval,
    });

    expect(result.success).toBe(true);
    const output = result.output as {
      citedUrls: string[];
      unverifiedCitationsRemoved: string[];
      sources: unknown[];
    };
    expect(output.sources).toHaveLength(1);
    expect(output.citedUrls).toEqual([
      'https://langchain-ai.github.io/langgraphjs/',
    ]);
    expect(output.unverifiedCitationsRemoved).toEqual([
      'https://hallucinated.example.com/fake-source',
    ]);
  });
});
