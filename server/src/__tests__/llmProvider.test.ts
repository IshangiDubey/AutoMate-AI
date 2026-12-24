import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildChatGoogleGenerativeAIOptions } from '../llm/geminiProvider.js';
import {
  GeminiProvider,
  LLMError,
  accumulateUsage,
  createLLMProvider,
  createUnavailableUsage,
  extractJsonCandidate,
  normalizeUsageMetadata,
  parseAndValidateJson,
  type LLMProvider,
  type LLMProviderBuilder,
  type LLMProviderName,
} from '../llm/index.js';

describe('LLM Usage Metadata', () => {
  it('distinguishes unavailable usage (null) from genuinely reported zero (0)', () => {
    const unavailable = normalizeUsageMetadata(null);
    expect(unavailable).toEqual({
      availability: 'unavailable',
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
    });

    const zeroReported = normalizeUsageMetadata({
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
    });
    expect(zeroReported.availability).toBe('available');
    expect(zeroReported.inputTokens).toBe(0);
    expect(zeroReported.outputTokens).toBe(0);
    expect(zeroReported.totalTokens).toBe(0);
  });

  it('normalizes Gemini usageMetadata shape and detects partial availability', () => {
    const partial = normalizeUsageMetadata({
      promptTokenCount: 120,
      candidatesTokenCount: 30,
    });
    expect(partial.availability).toBe('partial');
    expect(partial.inputTokens).toBe(120);
    expect(partial.outputTokens).toBe(30);
    expect(partial.totalTokens).toBeNull();
  });

  it('accumulates usage without conflating unavailable with zero', () => {
    const avail = normalizeUsageMetadata({
      input_tokens: 100,
      output_tokens: 50,
      total_tokens: 150,
    });
    const unavail = createUnavailableUsage();

    const mixed = accumulateUsage(avail, unavail);
    expect(mixed.availability).toBe('partial');
    expect(mixed.inputTokens).toBe(100);
    expect(mixed.outputTokens).toBe(50);
    expect(mixed.totalTokens).toBe(150);

    const bothUnavail = accumulateUsage(unavail, unavail);
    expect(bothUnavail.availability).toBe('unavailable');
    expect(bothUnavail.totalTokens).toBeNull();
  });
});

describe('Structured JSON Parsing & Validation', () => {
  const planSchema = z.object({
    intent: z.string().min(1),
    steps: z.array(z.string()).min(1),
  });

  it('parses plain JSON and fenced markdown JSON blocks', () => {
    const plain = parseAndValidateJson(
      '{"intent":"build","steps":["design","code"]}',
      planSchema,
      'gemini',
      'gemini-2.5-flash',
    );
    expect(plain.intent).toBe('build');
    expect(plain.steps).toHaveLength(2);

    const fenced = '```json\n{"intent":"research","steps":["search"]}\n```';
    expect(extractJsonCandidate(fenced)).toBe(
      '{"intent":"research","steps":["search"]}',
    );
    const parsed = parseAndValidateJson(
      fenced,
      planSchema,
      'gemini',
      'gemini-2.5-flash',
    );
    expect(parsed.intent).toBe('research');
  });

  it('throws typed LLMError on empty, malformed, or schema-invalid JSON', () => {
    expect(() =>
      parseAndValidateJson('', planSchema, 'gemini', 'gemini-2.5-flash'),
    ).toThrowError(LLMError);

    try {
      parseAndValidateJson('{not-json', planSchema, 'gemini', 'gemini-2.5-flash');
      expect.fail('Expected INVALID_STRUCTURED_OUTPUT error');
    } catch (err) {
      expect(err).toBeInstanceOf(LLMError);
      expect((err as LLMError).llmCode).toBe('INVALID_STRUCTURED_OUTPUT');
      expect((err as LLMError).retryable).toBe(true);
    }

    try {
      parseAndValidateJson(
        '{"intent":"","steps":[]}',
        planSchema,
        'gemini',
        'gemini-2.5-flash',
      );
      expect.fail('Expected schema validation error');
    } catch (err) {
      expect(err).toBeInstanceOf(LLMError);
      expect((err as LLMError).llmCode).toBe('INVALID_STRUCTURED_OUTPUT');
    }
  });
});

describe('LLMProvider Factory & Switching', () => {
  it('returns GeminiProvider for gemini config and throws PROVIDER_UNSUPPORTED for unimplemented providers', () => {
    const provider = createLLMProvider({
      provider: 'gemini',
      geminiModel: 'gemini-2.5-flash',
      timeoutMs: 5000,
      maxOutputTokens: 1024,
    });

    expect(provider.getMetadata().provider).toBe('gemini');
    expect(provider.getMetadata().configured).toBe(false);

    expect(() =>
      createLLMProvider({ provider: 'openai' }),
    ).toThrowError(LLMError);

    try {
      createLLMProvider({ provider: 'anthropic' });
      expect.fail('Expected PROVIDER_UNSUPPORTED error');
    } catch (err) {
      expect((err as LLMError).llmCode).toBe('PROVIDER_UNSUPPORTED');
      expect((err as LLMError).statusCode).toBe(501);
    }
  });

  it('supports swapping to another registered provider through the LLMProvider interface', async () => {
    const fakeProvider: LLMProvider = {
      getMetadata: () => ({
        provider: 'openai',
        model: 'test-model',
        configured: true,
        supportsStructuredOutput: true,
        supportsUsageMetadata: false,
      }),
      generateText: async () => ({
        content: 'hello from fake openai',
        provider: 'openai',
        model: 'test-model',
        finishReason: 'stop',
        latencyMs: 12,
        usage: createUnavailableUsage(),
      }),
      generateStructured: async (req) => ({
        data: req.schema.parse({ ok: true }),
        rawContent: '{"ok":true}',
        provider: 'openai',
        model: 'test-model',
        finishReason: 'stop',
        latencyMs: 12,
        usage: createUnavailableUsage(),
      }),
    };

    const customRegistry = new Map<LLMProviderName, LLMProviderBuilder>([
      ['openai', () => fakeProvider],
    ]);

    const resolved = createLLMProvider({ provider: 'openai' }, customRegistry);
    const res = await resolved.generateText({
      messages: [{ role: 'user', content: 'ping' }],
    });
    expect(res.provider).toBe('openai');
    expect(res.content).toBe('hello from fake openai');
    expect(res.usage.availability).toBe('unavailable');
  });
});

describe('GeminiProvider Runtime Behavior & Error Handling', () => {
  it('throws PROVIDER_NOT_CONFIGURED when GEMINI_API_KEY is missing', async () => {
    const provider = new GeminiProvider({
      apiKey: undefined,
      model: 'gemini-2.5-flash',
      defaultTimeoutMs: 5000,
      defaultMaxOutputTokens: 1024,
    });

    await expect(
      provider.generateText({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toMatchObject({
      llmCode: 'PROVIDER_NOT_CONFIGURED',
      statusCode: 503,
      retryable: false,
    });
  });

  it('returns text response with normalized token usage metadata', async () => {
    const invoke = vi.fn().mockResolvedValue({
      content: 'Task completed',
      usage_metadata: { input_tokens: 40, output_tokens: 15, total_tokens: 55 },
      response_metadata: { finishReason: 'STOP' },
    });

    const provider = new GeminiProvider(
      {
        apiKey: 'fake-key-for-unit-test',
        model: 'gemini-2.5-flash',
        defaultTimeoutMs: 5000,
        defaultMaxOutputTokens: 1024,
      },
      () => ({ invoke }),
    );

    const res = await provider.generateText({
      messages: [
        { role: 'system', content: 'Be helpful.' },
        { role: 'user', content: 'Say hi' },
      ],
    });

    expect(res.content).toBe('Task completed');
    expect(res.finishReason).toBe('STOP');
    expect(res.usage).toMatchObject({
      availability: 'available',
      inputTokens: 40,
      outputTokens: 15,
      totalTokens: 55,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('enforces timeouts and returns typed TIMEOUT error', async () => {
    const provider = new GeminiProvider(
      {
        apiKey: 'fake-key-for-unit-test',
        model: 'gemini-2.5-flash',
        defaultTimeoutMs: 50,
        defaultMaxOutputTokens: 1024,
      },
      () => ({
        invoke: (_input, options) =>
          new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => {
              reject(new Error('Aborted'));
            });
          }),
      }),
    );

    await expect(
      provider.generateText({
        messages: [{ role: 'user', content: 'slow query' }],
        timeoutMs: 30,
      }),
    ).rejects.toMatchObject({
      llmCode: 'TIMEOUT',
      statusCode: 504,
      retryable: true,
    });
  });

  it('maps rate-limit errors cleanly and redacts API keys from error messages', async () => {
    const secret = 'SUPER_SECRET_TEST_KEY_12345';

    const rateLimitProvider = new GeminiProvider(
      {
        apiKey: secret,
        model: 'gemini-2.5-flash',
        defaultTimeoutMs: 5000,
        defaultMaxOutputTokens: 1024,
      },
      () => ({
        invoke: vi.fn().mockRejectedValue(
          Object.assign(new Error(`Quota exceeded for key ${secret}`), {
            status: 429,
          }),
        ),
      }),
    );

    try {
      await rateLimitProvider.generateText({
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect.fail('Expected RATE_LIMITED error');
    } catch (err) {
      expect(err).toBeInstanceOf(LLMError);
      expect((err as LLMError).llmCode).toBe('RATE_LIMITED');
      expect((err as LLMError).retryable).toBe(true);
      expect((err as LLMError).message).not.toContain(secret);
      expect((err as LLMError).message).toContain('[REDACTED]');
    }
  });

  it('validates structured output against Zod schema', async () => {
    const schema = z.object({
      summary: z.string(),
      confidence: z.number().min(0).max(1),
    });

    const provider = new GeminiProvider(
      {
        apiKey: 'fake-key-for-unit-test',
        model: 'gemini-2.5-flash',
        defaultTimeoutMs: 5000,
        defaultMaxOutputTokens: 1024,
      },
      () => ({
        invoke: vi.fn().mockResolvedValue({
          content: '```json\n{"summary":"All good","confidence":0.9}\n```',
          usage_metadata: undefined,
          response_metadata: {},
        }),
      }),
    );

    const res = await provider.generateStructured({
      messages: [{ role: 'user', content: 'evaluate' }],
      schema,
      schemaName: 'EvaluationResult',
    });

    expect(res.data).toEqual({ summary: 'All good', confidence: 0.9 });
    expect(res.usage.availability).toBe('unavailable');
    expect(res.usage.totalTokens).toBeNull();
  });

  it('configures ChatGoogleGenerativeAI with json: true (not modelKwargs) in JSON mode', () => {
    const jsonOptions = buildChatGoogleGenerativeAIOptions({
      apiKey: 'fake-key-for-unit-test',
      model: 'gemini-2.5-flash',
      maxOutputTokens: 1024,
      jsonMode: true,
    });
    expect(jsonOptions).toMatchObject({
      json: true,
      maxRetries: 0,
      maxOutputTokens: 1024,
    });
    expect('modelKwargs' in jsonOptions).toBe(false);

    const textOptions = buildChatGoogleGenerativeAIOptions({
      apiKey: 'fake-key-for-unit-test',
      model: 'gemini-2.5-flash',
      maxOutputTokens: 1024,
      jsonMode: false,
    });
    expect('json' in textOptions).toBe(false);

    const modelInstance = new ChatGoogleGenerativeAI(jsonOptions) as unknown as {
      json?: boolean;
    };
    expect(modelInstance.json).toBe(true);
  });
});
