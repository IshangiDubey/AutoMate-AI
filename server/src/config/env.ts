import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config();

const booleanFromEnv = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((value) => value === 'true' || value === '1');

const optionalNonEmptyString = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

const envSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(5000),
    CLIENT_ORIGIN: z
      .string()
      .trim()
      .default('http://localhost:5173')
      .refine(
        (value) => {
          const origins = value
            .split(',')
            .map((origin) => origin.trim())
            .filter(Boolean);
          return (
            origins.length > 0 &&
            origins.every((origin) => {
              try {
                const parsed = new URL(origin);
                return parsed.protocol === 'http:' || parsed.protocol === 'https:';
              } catch {
                return false;
              }
            })
          );
        },
        {
          message:
            'CLIENT_ORIGIN must be a valid HTTP(S) URL or comma-separated list of URLs',
        },
      ),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    RATE_LIMIT_WINDOW_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .default(15 * 60 * 1000),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(100),
    JSON_BODY_LIMIT: z.string().trim().default('1mb'),
    LLM_PROVIDER: z
      .enum(['gemini', 'openai', 'anthropic', 'ollama'])
      .default('gemini'),
    GEMINI_API_KEY: optionalNonEmptyString,
    GEMINI_MODEL: z.string().trim().min(1).default('gemini-2.5-flash'),
    LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
    LLM_MAX_OUTPUT_TOKENS: z.coerce
      .number()
      .int()
      .min(1)
      .max(65_536)
      .default(4096),
    MONGODB_URI: optionalNonEmptyString,
    JWT_SECRET: optionalNonEmptyString,
    JWT_EXPIRES_IN: z.string().trim().default('7d'),
    AUTH_COOKIE_NAME: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{3,64}$/, 'AUTH_COOKIE_NAME must be alphanumeric/dash/underscore')
      .default('automate_token'),
    DOCKER_SANDBOX_ENABLED: booleanFromEnv,
    SANDBOX_PYTHON_IMAGE: z.string().trim().min(1).default('python:3.12-alpine'),
    SANDBOX_NODE_IMAGE: z.string().trim().min(1).default('node:22-alpine'),
    SANDBOX_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(15_000),
    SANDBOX_MEMORY_MB: z.coerce.number().int().min(64).max(1024).default(256),
    SANDBOX_CPUS: z.coerce.number().min(0.1).max(2).default(0.5),
    SANDBOX_PIDS_LIMIT: z.coerce.number().int().min(16).max(256).default(64),
    SANDBOX_TMPFS_MB: z.coerce.number().int().min(16).max(256).default(64),
    SANDBOX_NETWORK_MODE: z.enum(['none']).default('none'),
    SANDBOX_USER: z
      .string()
      .trim()
      .default('65534:65534')
      .refine(
        (value) => !/^(0|root)(:.*)?$/i.test(value),
        { message: 'SANDBOX_USER must be a non-root user (never 0 or root)' },
      ),
    SANDBOX_MAX_OUTPUT_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(1_048_576)
      .default(65_536),
    SEARCH_PROVIDER: z.enum(['none', 'tavily', 'serpapi']).default('none'),
    SEARCH_API_KEY: optionalNonEmptyString,
    RESEARCH_FETCH_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(5 * 1024 * 1024)
      .default(512 * 1024),
    RESEARCH_MAX_QUERIES: z.coerce.number().int().min(1).max(5).default(3),
    ARTIFACT_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(1_048_576)
      .default(100 * 1024),
    CODING_MAX_DEBUG_ITERATIONS: z.coerce.number().int().min(0).max(3).default(2),
    MAX_DATASET_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(20 * 1024 * 1024)
      .default(5 * 1024 * 1024),
    MAX_DATASET_ROWS: z.coerce
      .number()
      .int()
      .min(10)
      .max(200_000)
      .default(50_000),
    TASK_MAX_STEPS: z.coerce.number().int().min(1).max(16).default(8),
    TASK_MAX_RETRIES_PER_STEP: z.coerce.number().int().min(0).max(5).default(2),
    TASK_MAX_LLM_CALLS: z.coerce.number().int().min(1).max(50).default(20),
    TASK_MAX_TOKENS: z.coerce.number().int().min(500).max(200_000).default(50_000),
    TASK_MAX_DURATION_MS: z.coerce
      .number()
      .int()
      .min(5_000)
      .max(300_000)
      .default(120_000),
    TASK_APPROVAL_TTL_MS: z.coerce
      .number()
      .int()
      .min(10_000)
      .max(24 * 60 * 60 * 1000)
      .default(30 * 60 * 1000),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production') {
      if (!data.JWT_SECRET || data.JWT_SECRET.length < 32) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_SECRET'],
          message: 'JWT_SECRET must be at least 32 characters in production',
        });
      }
      if (!data.MONGODB_URI) {
        ctx.addIssue({
          code: 'custom',
          path: ['MONGODB_URI'],
          message: 'MONGODB_URI is required in production',
        });
      }
    } else if (data.JWT_SECRET && data.JWT_SECRET.length < 16) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_SECRET'],
        message: 'JWT_SECRET must be at least 16 characters when provided',
      });
    }
  });

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  const formattedIssues = parsedEnv.error.issues
    .map((issue) => `  - ${issue.path.join('.') || 'env'}: ${issue.message}`)
    .join('\n');
  console.error(`Invalid environment configuration:\n${formattedIssues}`);
  process.exit(1);
}

export const env = Object.freeze(parsedEnv.data);

export const allowedOrigins = env.CLIENT_ORIGIN.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

export function getPublicConfigSummary() {
  return {
    environment: env.NODE_ENV,
    llmProvider: env.LLM_PROVIDER,
    llmModel: env.LLM_PROVIDER === 'gemini' ? env.GEMINI_MODEL : null,
    llmProviderConfigured:
      env.LLM_PROVIDER === 'gemini' ? Boolean(env.GEMINI_API_KEY) : false,
    databaseConfigured: Boolean(env.MONGODB_URI),
    dockerSandboxEnabled: env.DOCKER_SANDBOX_ENABLED,
  };
}
