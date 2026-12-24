import type { LLMUsageMetadata } from './types.js';

function asNonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.trunc(value);
}

export function createUnavailableUsage(): LLMUsageMetadata {
  return {
    availability: 'unavailable',
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
  };
}

/**
 * Normalizes provider-reported token usage from LangChain `usage_metadata`,
 * Gemini `usageMetadata`, or `tokenUsage` shapes.
 *
 * Preserves numeric `0` as a reported value and `null` when unavailable.
 */
export function normalizeUsageMetadata(raw: unknown): LLMUsageMetadata {
  if (!raw || typeof raw !== 'object') {
    return createUnavailableUsage();
  }

  const record = raw as Record<string, unknown>;

  const inputTokens =
    asNonNegativeInt(record.input_tokens) ??
    asNonNegativeInt(record.promptTokenCount) ??
    asNonNegativeInt(record.promptTokens);

  const outputTokens =
    asNonNegativeInt(record.output_tokens) ??
    asNonNegativeInt(record.candidatesTokenCount) ??
    asNonNegativeInt(record.completionTokens);

  const totalTokens =
    asNonNegativeInt(record.total_tokens) ??
    asNonNegativeInt(record.totalTokenCount) ??
    asNonNegativeInt(record.totalTokens);

  const presentCount = [inputTokens, outputTokens, totalTokens].filter(
    (v) => v !== null,
  ).length;

  if (presentCount === 0) {
    return createUnavailableUsage();
  }

  return {
    availability: presentCount === 3 ? 'available' : 'partial',
    inputTokens,
    outputTokens,
    totalTokens,
    raw: record,
  };
}

/**
 * Sums two usage snapshots without conflating `null` (unavailable) with `0`.
 */
export function accumulateUsage(
  a: LLMUsageMetadata,
  b: LLMUsageMetadata,
): LLMUsageMetadata {
  const sumNullable = (x: number | null, y: number | null): number | null => {
    if (x === null && y === null) return null;
    if (x === null) return y;
    if (y === null) return x;
    return x + y;
  };

  const inputTokens = sumNullable(a.inputTokens, b.inputTokens);
  const outputTokens = sumNullable(a.outputTokens, b.outputTokens);
  const totalTokens = sumNullable(a.totalTokens, b.totalTokens);

  const presentCount = [inputTokens, outputTokens, totalTokens].filter(
    (v) => v !== null,
  ).length;

  if (presentCount === 0) {
    return createUnavailableUsage();
  }

  const hadMissingData =
    a.availability !== 'available' ||
    b.availability !== 'available' ||
    presentCount < 3;

  return {
    availability: hadMissingData ? 'partial' : 'available',
    inputTokens,
    outputTokens,
    totalTokens,
  };
}
