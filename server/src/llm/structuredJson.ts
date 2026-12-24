import type { z } from 'zod';
import { LLMError, type LLMProviderName } from './types.js';

const FENCED_JSON_REGEX = /```(?:json)?\s*([\s\S]*?)```/i;

/**
 * Extracts a JSON string from raw model output, supporting both plain JSON
 * and markdown-fenced ```json ... ``` blocks.
 */
export function extractJsonCandidate(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return '';
  }

  const fencedMatch = FENCED_JSON_REGEX.exec(trimmed);
  if (fencedMatch && fencedMatch[1]) {
    return fencedMatch[1].trim();
  }

  return trimmed;
}

/**
 * Parses JSON text and validates it strictly against a Zod schema.
 */
export function parseAndValidateJson<TSchema extends z.ZodTypeAny>(
  rawText: string,
  schema: TSchema,
  provider: LLMProviderName,
  model: string,
): z.output<TSchema> {
  const candidate = extractJsonCandidate(rawText);

  if (!candidate) {
    throw new LLMError('Model returned empty content where JSON was expected.', {
      code: 'INVALID_STRUCTURED_OUTPUT',
      provider,
      model,
      statusCode: 502,
      retryable: true,
    });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(candidate);
  } catch (err) {
    throw new LLMError('Model output was not valid JSON.', {
      code: 'INVALID_STRUCTURED_OUTPUT',
      provider,
      model,
      statusCode: 502,
      retryable: true,
      details: {
        parseError: err instanceof Error ? err.message : 'Unknown JSON parse error',
      },
      cause: err,
    });
  }

  const validation = schema.safeParse(parsedJson);
  if (!validation.success) {
    throw new LLMError('Model JSON output failed schema validation.', {
      code: 'INVALID_STRUCTURED_OUTPUT',
      provider,
      model,
      statusCode: 502,
      retryable: true,
      details: validation.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }

  return validation.data;
}
