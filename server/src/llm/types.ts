import type { z } from 'zod';
import { AppError } from '../utils/errors.js';

export type LLMProviderName = 'gemini' | 'openai' | 'anthropic' | 'ollama';

export type LLMMessageRole = 'system' | 'user' | 'assistant';

export interface LLMMessage {
  role: LLMMessageRole;
  content: string;
}

/**
 * Token usage metadata returned by an LLM provider.
 *
 * `null` explicitly means the provider did not report that field, which is
 * distinct from a genuinely reported `0`.
 */
export interface LLMUsageMetadata {
  availability: 'available' | 'partial' | 'unavailable';
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  raw?: Record<string, unknown>;
}

export interface LLMTextRequest {
  messages: LLMMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  metadata?: Record<string, unknown>;
}

export interface LLMStructuredRequest<TSchema extends z.ZodTypeAny>
  extends LLMTextRequest {
  schema: TSchema;
  schemaName: string;
  schemaDescription?: string;
}

export interface LLMTextResponse {
  content: string;
  provider: LLMProviderName;
  model: string;
  finishReason: string | null;
  latencyMs: number;
  usage: LLMUsageMetadata;
}

export interface LLMStructuredResponse<TData> {
  data: TData;
  rawContent: string;
  provider: LLMProviderName;
  model: string;
  finishReason: string | null;
  latencyMs: number;
  usage: LLMUsageMetadata;
}

export interface LLMProviderMetadata {
  provider: LLMProviderName;
  model: string;
  configured: boolean;
  supportsStructuredOutput: boolean;
  supportsUsageMetadata: boolean;
}

export type LLMErrorCode =
  | 'PROVIDER_NOT_CONFIGURED'
  | 'PROVIDER_UNSUPPORTED'
  | 'AUTHENTICATION_ERROR'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'INVALID_STRUCTURED_OUTPUT'
  | 'NETWORK_ERROR'
  | 'CANCELLED'
  | 'PROVIDER_ERROR';

export interface LLMErrorOptions {
  code: LLMErrorCode;
  provider: LLMProviderName;
  model?: string;
  statusCode?: number;
  retryable?: boolean;
  details?: unknown;
  cause?: unknown;
}

export class LLMError extends AppError {
  public readonly llmCode: LLMErrorCode;
  public readonly provider: LLMProviderName;
  public readonly model?: string;
  public readonly retryable: boolean;

  constructor(message: string, options: LLMErrorOptions) {
    super(
      message,
      options.statusCode ?? 502,
      options.code,
      options.details,
      true,
    );
    this.llmCode = options.code;
    this.provider = options.provider;
    this.model = options.model;
    this.retryable = options.retryable ?? false;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export interface LLMProvider {
  getMetadata(): LLMProviderMetadata;
  generateText(request: LLMTextRequest): Promise<LLMTextResponse>;
  generateStructured<TSchema extends z.ZodTypeAny>(
    request: LLMStructuredRequest<TSchema>,
  ): Promise<LLMStructuredResponse<z.output<TSchema>>>;
}
