import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import type { z } from 'zod';
import { parseAndValidateJson } from './structuredJson.js';
import {
  LLMError,
  type LLMMessage,
  type LLMProvider,
  type LLMProviderMetadata,
  type LLMStructuredRequest,
  type LLMStructuredResponse,
  type LLMTextRequest,
  type LLMTextResponse,
} from './types.js';
import { normalizeUsageMetadata } from './usage.js';

export interface GeminiProviderConfig {
  apiKey?: string;
  model: string;
  defaultTimeoutMs: number;
  defaultMaxOutputTokens: number;
}

export interface InvocableChatModel {
  invoke(
    input: BaseMessage[],
    options?: { signal?: AbortSignal },
  ): Promise<{
    content: unknown;
    usage_metadata?: unknown;
    response_metadata?: Record<string, unknown>;
  }>;
}

export type GeminiModelFactory = (params: {
  apiKey: string;
  model: string;
  temperature?: number;
  maxOutputTokens: number;
  jsonMode?: boolean;
}) => InvocableChatModel;

function toLangChainMessages(messages: LLMMessage[]): BaseMessage[] {
  return messages.map((msg) => {
    switch (msg.role) {
      case 'system':
        return new SystemMessage(msg.content);
      case 'assistant':
        return new AIMessage(msg.content);
      default:
        return new HumanMessage(msg.content);
    }
  });
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part) {
          return String((part as { text: unknown }).text ?? '');
        }
        return '';
      })
      .join('');
  }

  return '';
}

function sanitizeErrorMessage(message: string, apiKey?: string): string {
  if (!apiKey) return message;
  return message.split(apiKey).join('[REDACTED]');
}

export interface GeminiModelFactoryParams {
  apiKey: string;
  model: string;
  temperature?: number;
  maxOutputTokens: number;
  jsonMode?: boolean;
}

export function buildChatGoogleGenerativeAIOptions(
  params: GeminiModelFactoryParams,
) {
  return {
    apiKey: params.apiKey,
    model: params.model,
    temperature: params.temperature,
    maxOutputTokens: params.maxOutputTokens,
    maxRetries: 0,
    ...(params.jsonMode ? { json: true } : {}),
  };
}

function defaultModelFactory(
  params: GeminiModelFactoryParams,
): InvocableChatModel {
  return new ChatGoogleGenerativeAI(
    buildChatGoogleGenerativeAIOptions(params),
  ) as unknown as InvocableChatModel;
}

export class GeminiProvider implements LLMProvider {
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputTokens: number;
  private readonly modelFactory: GeminiModelFactory;

  constructor(
    config: GeminiProviderConfig,
    modelFactory: GeminiModelFactory = defaultModelFactory,
  ) {
    this.apiKey = config.apiKey?.trim() || undefined;
    this.model = config.model;
    this.defaultTimeoutMs = config.defaultTimeoutMs;
    this.defaultMaxOutputTokens = config.defaultMaxOutputTokens;
    this.modelFactory = modelFactory;
  }

  getMetadata(): LLMProviderMetadata {
    return {
      provider: 'gemini',
      model: this.model,
      configured: Boolean(this.apiKey),
      supportsStructuredOutput: true,
      supportsUsageMetadata: true,
    };
  }

  async generateText(request: LLMTextRequest): Promise<LLMTextResponse> {
    return this.invokeInternal(request, false);
  }

  async generateStructured<TSchema extends z.ZodTypeAny>(
    request: LLMStructuredRequest<TSchema>,
  ): Promise<LLMStructuredResponse<z.output<TSchema>>> {
    const schemaHint = [
      `Respond ONLY with a single valid JSON object matching schema "${request.schemaName}".`,
      request.schemaDescription ? `Schema description: ${request.schemaDescription}` : null,
      'Do not include markdown commentary or text outside the JSON value.',
    ]
      .filter(Boolean)
      .join(' ');

    const messages: LLMMessage[] = [
      { role: 'system', content: schemaHint },
      ...request.messages,
    ];

    const response = await this.invokeInternal(
      { ...request, messages },
      true,
    );

    const validatedData = parseAndValidateJson(
      response.content,
      request.schema,
      'gemini',
      this.model,
    );

    return {
      data: validatedData,
      rawContent: response.content,
      provider: response.provider,
      model: response.model,
      finishReason: response.finishReason,
      latencyMs: response.latencyMs,
      usage: response.usage,
    };
  }

  private assertConfigured(): string {
    if (!this.apiKey) {
      throw new LLMError(
        'Gemini provider is not configured. Set GEMINI_API_KEY in server environment variables.',
        {
          code: 'PROVIDER_NOT_CONFIGURED',
          provider: 'gemini',
          model: this.model,
          statusCode: 503,
          retryable: false,
        },
      );
    }
    return this.apiKey;
  }

  private async invokeInternal(
    request: LLMTextRequest,
    jsonMode: boolean,
  ): Promise<LLMTextResponse> {
    const apiKey = this.assertConfigured();
    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const maxOutputTokens =
      request.maxOutputTokens ?? this.defaultMaxOutputTokens;

    const model = this.modelFactory({
      apiKey,
      model: this.model,
      temperature: request.temperature,
      maxOutputTokens,
      jsonMode,
    });

    const controller = new AbortController();
    let timedOut = false;
    let cancelledByCaller = false;

    const onCallerAbort = () => {
      cancelledByCaller = true;
      controller.abort(request.signal?.reason);
    };

    if (request.signal) {
      if (request.signal.aborted) {
        throw new LLMError('LLM request was cancelled before execution.', {
          code: 'CANCELLED',
          provider: 'gemini',
          model: this.model,
          statusCode: 499,
          retryable: false,
        });
      }
      request.signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('LLM request timed out'));
    }, timeoutMs);

    const startedAt = Date.now();

    try {
      const result = await model.invoke(toLangChainMessages(request.messages), {
        signal: controller.signal,
      });

      const latencyMs = Date.now() - startedAt;
      const content = extractTextContent(result.content);
      const responseMeta = result.response_metadata ?? {};
      const finishReason =
        typeof responseMeta.finishReason === 'string'
          ? responseMeta.finishReason
          : typeof responseMeta.finish_reason === 'string'
            ? responseMeta.finish_reason
            : null;

      const rawUsage =
        result.usage_metadata ??
        responseMeta.usageMetadata ??
        responseMeta.tokenUsage ??
        null;

      return {
        content,
        provider: 'gemini',
        model: this.model,
        finishReason,
        latencyMs,
        usage: normalizeUsageMetadata(rawUsage),
      };
    } catch (err) {
      if (err instanceof LLMError) {
        throw err;
      }

      if (timedOut) {
        throw new LLMError(
          `Gemini request timed out after ${timeoutMs}ms.`,
          {
            code: 'TIMEOUT',
            provider: 'gemini',
            model: this.model,
            statusCode: 504,
            retryable: true,
            cause: err,
          },
        );
      }

      if (cancelledByCaller) {
        throw new LLMError('Gemini request was cancelled.', {
          code: 'CANCELLED',
          provider: 'gemini',
          model: this.model,
          statusCode: 499,
          retryable: false,
          cause: err,
        });
      }

      throw this.mapProviderError(err, apiKey);
    } finally {
      clearTimeout(timer);
      if (request.signal) {
        request.signal.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  private mapProviderError(err: unknown, apiKey: string): LLMError {
    const rawMessage =
      err instanceof Error ? err.message : 'Unknown Gemini provider error';
    const message = sanitizeErrorMessage(rawMessage, apiKey);
    const status =
      typeof err === 'object' && err !== null && 'status' in err
        ? Number((err as { status?: unknown }).status)
        : undefined;
    const lower = message.toLowerCase();

    if (
      status === 401 ||
      status === 403 ||
      lower.includes('api key') ||
      lower.includes('unauthorized') ||
      lower.includes('permission denied')
    ) {
      return new LLMError(
        `Gemini authentication failed: ${message}`,
        {
          code: 'AUTHENTICATION_ERROR',
          provider: 'gemini',
          model: this.model,
          statusCode: 502,
          retryable: false,
          cause: err,
        },
      );
    }

    if (
      status === 429 ||
      lower.includes('rate limit') ||
      lower.includes('quota') ||
      lower.includes('resource exhausted')
    ) {
      return new LLMError(`Gemini rate limit exceeded: ${message}`, {
        code: 'RATE_LIMITED',
        provider: 'gemini',
        model: this.model,
        statusCode: 429,
        retryable: true,
        cause: err,
      });
    }

    if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('abort')) {
      return new LLMError(`Gemini request timed out: ${message}`, {
        code: 'TIMEOUT',
        provider: 'gemini',
        model: this.model,
        statusCode: 504,
        retryable: true,
        cause: err,
      });
    }

    if (
      lower.includes('fetch failed') ||
      lower.includes('econnreset') ||
      lower.includes('enotfound') ||
      lower.includes('network')
    ) {
      return new LLMError(`Gemini network error: ${message}`, {
        code: 'NETWORK_ERROR',
        provider: 'gemini',
        model: this.model,
        statusCode: 503,
        retryable: true,
        cause: err,
      });
    }

    return new LLMError(`Gemini provider error: ${message}`, {
      code: 'PROVIDER_ERROR',
      provider: 'gemini',
      model: this.model,
      statusCode: 502,
      retryable: false,
      cause: err,
    });
  }
}
