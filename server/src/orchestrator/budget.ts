import type { LLMUsageMetadata } from '../llm/types.js';
import type { TaskBudget, TaskUsage } from './types.js';

export const HARD_BUDGET_CEILINGS: Readonly<TaskBudget> = Object.freeze({
  maxSteps: 16,
  maxRetriesPerStep: 5,
  maxLlmCalls: 50,
  maxTokens: 200_000,
  maxDurationMs: 300_000,
});

export const DEFAULT_TASK_BUDGET: Readonly<TaskBudget> = Object.freeze({
  maxSteps: 8,
  maxRetriesPerStep: 2,
  maxLlmCalls: 20,
  maxTokens: 50_000,
  maxDurationMs: 120_000,
});

export type BudgetExceededCode =
  | 'MAX_STEPS_EXCEEDED'
  | 'MAX_LLM_CALLS_EXCEEDED'
  | 'MAX_TOKENS_EXCEEDED'
  | 'MAX_DURATION_EXCEEDED';

export interface BudgetCheckResult {
  withinBudget: boolean;
  code?: BudgetExceededCode;
  reason?: string;
}

export function normalizeBudget(
  overrides?: Partial<TaskBudget>,
  base: TaskBudget = DEFAULT_TASK_BUDGET,
): TaskBudget {
  const clamp = (value: number | undefined, fallback: number, min: number, max: number) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(value)));
  };

  return {
    maxSteps: clamp(overrides?.maxSteps, base.maxSteps, 1, HARD_BUDGET_CEILINGS.maxSteps),
    maxRetriesPerStep: clamp(
      overrides?.maxRetriesPerStep,
      base.maxRetriesPerStep,
      0,
      HARD_BUDGET_CEILINGS.maxRetriesPerStep,
    ),
    maxLlmCalls: clamp(
      overrides?.maxLlmCalls,
      base.maxLlmCalls,
      1,
      HARD_BUDGET_CEILINGS.maxLlmCalls,
    ),
    maxTokens: clamp(overrides?.maxTokens, base.maxTokens, 500, HARD_BUDGET_CEILINGS.maxTokens),
    maxDurationMs: clamp(
      overrides?.maxDurationMs,
      base.maxDurationMs,
      5_000,
      HARD_BUDGET_CEILINGS.maxDurationMs,
    ),
  };
}

export function createInitialUsage(): TaskUsage {
  return {
    stepsExecuted: 0,
    retriesUsed: 0,
    llmCalls: 0,
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    usageAvailability: 'unavailable',
    durationMs: 0,
  };
}

function addNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  if (a === null) return b;
  if (b === null) return a;
  return a + b;
}

/**
 * Adds a single LLM call's token usage to cumulative task usage without
 * conflating `null` (unavailable) with genuinely reported `0`.
 */
export function recordLlmUsage(
  current: TaskUsage,
  delta: LLMUsageMetadata,
): TaskUsage {
  const inputTokens = addNullable(current.inputTokens, delta.inputTokens);
  const outputTokens = addNullable(current.outputTokens, delta.outputTokens);
  const totalTokens = addNullable(current.totalTokens, delta.totalTokens);

  const presentCount = [inputTokens, outputTokens, totalTokens].filter(
    (v) => v !== null,
  ).length;

  let usageAvailability: TaskUsage['usageAvailability'];
  if (presentCount === 0) {
    usageAvailability = 'unavailable';
  } else if (
    current.llmCalls > 0 &&
    current.usageAvailability !== 'available'
  ) {
    usageAvailability = 'partial';
  } else if (delta.availability !== 'available' || presentCount < 3) {
    usageAvailability = 'partial';
  } else {
    usageAvailability = 'available';
  }

  return {
    ...current,
    llmCalls: current.llmCalls + 1,
    inputTokens,
    outputTokens,
    totalTokens,
    usageAvailability,
  };
}

export function checkBudget(
  budget: TaskBudget,
  usage: TaskUsage,
  startedAtMs: number,
  nowMs: number = Date.now(),
): BudgetCheckResult {
  const elapsedMs = Math.max(0, nowMs - startedAtMs);

  if (elapsedMs >= budget.maxDurationMs) {
    return {
      withinBudget: false,
      code: 'MAX_DURATION_EXCEEDED',
      reason: `Task exceeded max execution time (${elapsedMs}ms >= ${budget.maxDurationMs}ms).`,
    };
  }

  if (usage.stepsExecuted >= budget.maxSteps) {
    return {
      withinBudget: false,
      code: 'MAX_STEPS_EXCEEDED',
      reason: `Task reached max executable steps limit (${usage.stepsExecuted} >= ${budget.maxSteps}).`,
    };
  }

  if (usage.llmCalls >= budget.maxLlmCalls) {
    return {
      withinBudget: false,
      code: 'MAX_LLM_CALLS_EXCEEDED',
      reason: `Task reached max LLM calls limit (${usage.llmCalls} >= ${budget.maxLlmCalls}).`,
    };
  }

  if (usage.totalTokens !== null && usage.totalTokens >= budget.maxTokens) {
    return {
      withinBudget: false,
      code: 'MAX_TOKENS_EXCEEDED',
      reason: `Task reached max token budget (${usage.totalTokens} >= ${budget.maxTokens}).`,
    };
  }

  return { withinBudget: true };
}

export function canRetryStep(
  attemptsMade: number,
  maxRetriesPerStep: number,
  retryable: boolean,
): boolean {
  if (!retryable) return false;
  // First execution is attempt 1; retriesUsed = attemptsMade - 1
  return attemptsMade <= maxRetriesPerStep;
}

export function computeRemainingDurationMs(
  budget: TaskBudget,
  startedAtMs: number,
  nowMs: number = Date.now(),
): number {
  return Math.max(0, budget.maxDurationMs - Math.max(0, nowMs - startedAtMs));
}
