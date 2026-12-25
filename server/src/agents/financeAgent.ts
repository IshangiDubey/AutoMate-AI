import { z } from 'zod';
import { accumulateUsage, createUnavailableUsage } from '../llm/usage.js';
import {
  BUDGET_CATEGORIES,
  FINANCE_CATEGORIES,
  FINANCE_TRANSACTION_TYPES,
  PAYMENT_METHODS,
} from '../models/index.js';
import { ToolError } from '../tools/types.js';
import {
  buildApprovalPauseResult,
  type AgentCapabilities,
  type AgentExecutionContext,
  type AgentStepResult,
  type SpecialistAgent,
} from './types.js';

const financeActionPlanSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('add_transaction'),
    type: z.enum(FINANCE_TRANSACTION_TYPES),
    amount: z.union([z.string().trim().min(1), z.number().positive()]).optional(),
    amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    currency: z.string().trim().min(3).max(3).optional(),
    category: z.enum(FINANCE_CATEGORIES),
    paymentMethod: z.enum(PAYMENT_METHODS).default('unspecified'),
    description: z.string().trim().max(500).default(''),
    occurredAt: z.string().trim().min(1),
    timezone: z.string().trim().min(1).max(64).default('UTC'),
    tags: z.array(z.string().trim().min(1).max(40)).max(15).default([]),
  }),
  z.object({
    action: z.literal('list_transactions'),
    type: z.enum(FINANCE_TRANSACTION_TYPES).optional(),
    category: z.enum(FINANCE_CATEGORIES).optional(),
    currency: z.string().trim().min(3).max(3).optional(),
    paymentMethod: z.enum(PAYMENT_METHODS).optional(),
    search: z.string().trim().max(100).optional(),
    from: z.string().trim().optional(),
    to: z.string().trim().optional(),
    limit: z.number().int().min(1).max(500).default(100),
  }),
  z.object({
    action: z.literal('update_transaction'),
    transactionId: z.string().trim().min(1),
    type: z.enum(FINANCE_TRANSACTION_TYPES).optional(),
    amount: z.union([z.string().trim().min(1), z.number().positive()]).optional(),
    amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    currency: z.string().trim().min(3).max(3).optional(),
    category: z.enum(FINANCE_CATEGORIES).optional(),
    paymentMethod: z.enum(PAYMENT_METHODS).optional(),
    description: z.string().trim().max(500).optional(),
    occurredAt: z.string().trim().optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
  }),
  z.object({
    action: z.literal('delete_transaction'),
    transactionId: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal('get_summary'),
    window: z.enum(['daily', 'weekly', 'monthly']).default('monthly'),
    currency: z.string().trim().min(3).max(3).optional(),
    referenceDate: z.string().trim().optional(),
  }),
  z.object({
    action: z.literal('manage_budget'),
    category: z.enum(BUDGET_CATEGORIES),
    period: z.string().trim().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    limit: z.union([z.string().trim().min(1), z.number().positive()]).optional(),
    limitMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    currency: z.string().trim().min(3).max(3).optional(),
  }),
  z.object({
    action: z.literal('get_budget_status'),
    period: z.string().trim().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    currency: z.string().trim().min(3).max(3).optional(),
  }),
  z.object({
    action: z.literal('compare_periods'),
    currency: z.string().trim().min(3).max(3).optional(),
    periodAFrom: z.string().trim().min(1),
    periodATo: z.string().trim().min(1),
    periodBFrom: z.string().trim().min(1),
    periodBTo: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal('needs_clarification'),
    missingFields: z.array(z.string().trim().min(1)).min(1),
    question: z.string().trim().min(1).max(500),
  }),
]);

type FinanceToolAction = Exclude<
  z.output<typeof financeActionPlanSchema>['action'],
  'needs_clarification'
>;

const ACTION_TO_TOOL_ID: Record<FinanceToolAction, string> = {
  add_transaction: 'finance.add_transaction',
  list_transactions: 'finance.list_transactions',
  update_transaction: 'finance.update_transaction',
  delete_transaction: 'finance.delete_transaction',
  get_summary: 'finance.get_summary',
  manage_budget: 'finance.manage_budget',
  get_budget_status: 'finance.get_budget_status',
  compare_periods: 'finance.compare_periods',
};

/**
 * Specialised Personal Finance / Expense Agent (`'Finance'`).
 *
 * - Manual personal-finance tracking only: never connects to bank accounts,
 *   initiates payments, or gives investment advice.
 * - Converts natural-language instructions into validated structured actions via
 *   the provider-agnostic `LLMProvider` interface.
 * - Refuses to invent amounts, dates, transaction types, or payment methods:
 *   returns `needs_clarification` when essential details are missing.
 * - Executes EVERY action strictly through `ToolExecutionEngine` with user
 *   scopes (`finance:read` / `finance:write`), ownership checks, exact minor-unit
 *   integer math, and HITL approval for `delete_transaction` and `manage_budget`.
 */
export class FinanceAgent implements SpecialistAgent {
  public readonly name = 'Finance' as const;

  getCapabilities(): AgentCapabilities {
    return {
      name: this.name,
      description:
        'Manual personal expense and income tracking with exact integer minor-unit arithmetic (e.g. paise for INR), ISO 4217 currency separation, deterministic daily/weekly/monthly summaries, budget tracking, period comparisons, and approval-gated sensitive actions.',
      supportedRiskLevels: ['low', 'medium', 'high'],
      requiresSandbox: false,
    };
  }

  async executeStep(context: AgentExecutionContext): Promise<AgentStepResult> {
    if (!context.toolExecutor) {
      return {
        success: false,
        outputSummary: 'Tool execution engine is unavailable for FinanceAgent.',
        error:
          'FinanceAgent requires ToolExecutionEngine to execute finance tools.',
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: false,
      };
    }

    let totalUsage = createUnavailableUsage();
    const defaultCurrency =
      typeof context.defaultCurrency === 'string' &&
      context.defaultCurrency.trim().length === 3
        ? context.defaultCurrency.trim().toUpperCase()
        : 'INR';

    // 1. Parse instruction into a validated structured action (or clarification)
    let plannedAction: z.output<typeof financeActionPlanSchema>;
    try {
      const planRes = await context.llmProvider.generateStructured({
        messages: [
          {
            role: 'system',
            content: [
              'Convert the user instruction into ONE structured personal-finance action JSON object.',
              'Valid actions: add_transaction, list_transactions, update_transaction, delete_transaction, get_summary, manage_budget, get_budget_status, compare_periods, needs_clarification.',
              'This is MANUAL personal-finance tracking ONLY. Never connect to banks, initiate payments, or give investment advice.',
              'NEVER invent amounts, dates, transaction IDs, currencies, or payment methods.',
              'Default paymentMethod to "unspecified" when not explicitly stated by the user.',
              `Default currency to "${defaultCurrency}" ONLY when the user did not mention another currency. NEVER silently convert currencies.`,
              'If essential details are missing (e.g. amount, transaction type, or occurredAt date for add_transaction; transactionId for update/delete; limit or period for manage_budget), return action="needs_clarification" listing missingFields and a concise question.',
              'All dates/timestamps MUST include an explicit ISO-8601 timezone offset (Z or ±HH:MM).',
              'Prefer decimal string amounts (e.g. "250.50") to preserve exact minor currency units.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: JSON.stringify({
              objective: context.objective,
              stepTitle: context.step.title,
              stepDescription: context.step.description,
              toolInput: context.step.toolInput ?? null,
            }),
          },
        ],
        schema: financeActionPlanSchema,
        schemaName: 'FinanceAction',
        temperature: 0,
        timeoutMs: Math.min(context.remainingDurationMs, 20_000),
        signal: context.signal,
      });
      totalUsage = accumulateUsage(totalUsage, planRes.usage);
      plannedAction = planRes.data;
    } catch (err) {
      return {
        success: false,
        outputSummary: 'Failed to translate instruction into a valid finance action.',
        error:
          err instanceof Error
            ? err.message
            : 'Invalid structured finance action.',
        errorCode: 'TOOL_INPUT_INVALID',
        retryable: false,
        usage: totalUsage,
      };
    }

    // 2. If essential details are missing, return honest clarification request
    if (plannedAction.action === 'needs_clarification') {
      return {
        success: false,
        outputSummary: `Clarification needed (${plannedAction.missingFields.join(', ')}): ${plannedAction.question}`,
        output: {
          needsClarification: true,
          missingFields: plannedAction.missingFields,
          question: plannedAction.question,
        },
        error: plannedAction.question,
        errorCode: 'TOOL_INPUT_INVALID',
        retryable: false,
        usage: totalUsage,
      };
    }

    const toolId = ACTION_TO_TOOL_ID[plannedAction.action];
    const { action, ...rawToolInput } = plannedAction;
    const actionsUsingDefaultCurrency = new Set<FinanceToolAction>([
      'add_transaction',
      'get_summary',
      'manage_budget',
      'get_budget_status',
      'compare_periods',
    ]);
    const toolInput =
      actionsUsingDefaultCurrency.has(action) &&
      !('currency' in rawToolInput && rawToolInput.currency)
        ? { ...rawToolInput, currency: defaultCurrency }
        : rawToolInput;

    // 3. Execute strictly via ToolExecutionEngine (Zod, scopes, ownership, approval, exact math)
    try {
      const record = await context.toolExecutor.execute({
        toolId,
        input: toolInput,
        userId: context.userId,
        userRole: context.userRole,
        userScopes: context.userScopes,
        taskId: context.taskId,
        stepIndex: context.step.stepIndex,
        executionId:
          context.approval?.toolId === toolId && context.approval.executionId
            ? context.approval.executionId
            : undefined,
        idempotencyKey: `${context.taskId}:step:${context.step.stepIndex}:attempt:${context.attempt}:${toolId}`,
        timeoutMs: Math.min(context.remainingDurationMs, 10_000),
        signal: context.signal,
        approval: context.approval?.toolId === toolId ? context.approval : null,
        requireApprovalForMediumRisk: context.requireApprovalForMediumRisk,
        allowApprovalPause: context.allowApprovalPause,
      });

      if (record.status === 'awaiting_approval') {
        return buildApprovalPauseResult(record, totalUsage);
      }

      if (record.status !== 'completed') {
        return {
          success: false,
          outputSummary:
            record.outputSummary ?? `Tool "${toolId}" did not complete.`,
          error:
            record.error ??
            `Tool "${toolId}" finished with status "${record.status}".`,
          errorCode: record.errorCode ?? 'TOOL_EXECUTION_FAILED',
          retryable: record.retryable,
          usage: totalUsage,
          toolName: toolId,
        };
      }

      return {
        success: true,
        outputSummary: record.outputSummary ?? `Executed ${toolId}.`,
        output: {
          action: plannedAction.action,
          toolId,
          executionId: record.executionId,
          data: record.output,
        },
        usage: totalUsage,
        toolName: toolId,
      };
    } catch (err) {
      const toolErr = err instanceof ToolError ? err : null;
      const msg =
        err instanceof Error ? err.message : 'Finance tool execution failed.';
      return {
        success: false,
        outputSummary: msg,
        error: msg,
        errorCode: toolErr?.toolCode ?? 'TOOL_EXECUTION_FAILED',
        retryable: toolErr?.retryable ?? false,
        usage: totalUsage,
        toolName: toolId,
      };
    }
  }
}
