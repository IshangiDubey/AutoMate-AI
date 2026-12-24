import { env } from '../config/env.js';
import { GeminiProvider } from './geminiProvider.js';
import { LLMError, type LLMProvider, type LLMProviderName } from './types.js';

export interface ProviderFactoryConfig {
  provider: LLMProviderName;
  geminiApiKey?: string;
  geminiModel?: string;
  timeoutMs?: number;
  maxOutputTokens?: number;
}

export type LLMProviderBuilder = (config: ProviderFactoryConfig) => LLMProvider;

const providerRegistry = new Map<LLMProviderName, LLMProviderBuilder>([
  [
    'gemini',
    (config) =>
      new GeminiProvider({
        apiKey: config.geminiApiKey,
        model: config.geminiModel ?? env.GEMINI_MODEL,
        defaultTimeoutMs: config.timeoutMs ?? env.LLM_TIMEOUT_MS,
        defaultMaxOutputTokens:
          config.maxOutputTokens ?? env.LLM_MAX_OUTPUT_TOKENS,
      }),
  ],
]);

export function registerLLMProvider(
  name: LLMProviderName,
  builder: LLMProviderBuilder,
): void {
  providerRegistry.set(name, builder);
}

export function createLLMProvider(
  config: ProviderFactoryConfig = {
    provider: env.LLM_PROVIDER,
    geminiApiKey: env.GEMINI_API_KEY,
    geminiModel: env.GEMINI_MODEL,
    timeoutMs: env.LLM_TIMEOUT_MS,
    maxOutputTokens: env.LLM_MAX_OUTPUT_TOKENS,
  },
  customRegistry: Map<LLMProviderName, LLMProviderBuilder> = providerRegistry,
): LLMProvider {
  const builder = customRegistry.get(config.provider);

  if (!builder) {
    throw new LLMError(
      `LLM provider "${config.provider}" is not implemented yet. Register a provider adapter or set LLM_PROVIDER=gemini.`,
      {
        code: 'PROVIDER_UNSUPPORTED',
        provider: config.provider,
        statusCode: 501,
        retryable: false,
      },
    );
  }

  return builder(config);
}

let defaultProviderInstance: LLMProvider | null = null;

export function getLLMProvider(): LLMProvider {
  if (!defaultProviderInstance) {
    defaultProviderInstance = createLLMProvider();
  }
  return defaultProviderInstance;
}

export function resetDefaultLLMProvider(): void {
  defaultProviderInstance = null;
}
