import { z } from 'zod';
import {
  BUDGET_CATEGORIES,
  FINANCE_CATEGORIES,
  FINANCE_TRANSACTION_TYPES,
  PAYMENT_METHODS,
} from '../../../models/index.js';
import { ToolError, type ToolDefinition } from '../../types.js';
import { isoDateWithTimezoneSchema, objectIdSchema } from '../productivity/productivityTools.js';
import {
  compareFinancePeriods,
  computeBudgetStatus,
  computeFinanceSummary,
  getWindowRange,
  type FinanceRepository,
} from './financeRepository.js';
import {
  assertValidCurrency,
  formatMinorUnits,
  parseAmountToMinorUnits,
} from './money.js';

export const currencyCodeSchema = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .refine((v) => /^[A-Z]{3}$/.test(v), 'Currency must be a 3-letter ISO 4217 code');

export const periodSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Period must be formatted as YYYY-MM');

export const addTransactionSchema = z
  .object({
    type: z.enum(FINANCE_TRANSACTION_TYPES),
    amount: z.union([z.string().trim().min(1), z.number().positive()]).optional(),
    amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    currency: currencyCodeSchema.default('INR'),
    category: z.enum(FINANCE_CATEGORIES),
    paymentMethod: z.enum(PAYMENT_METHODS).default('unspecified'),
    description: z.string().trim().max(500).default(''),
    occurredAt: isoDateWithTimezoneSchema,
    timezone: z.string().trim().min(1).max(64).default('UTC'),
    tags: z.array(z.string().trim().min(1).max(40)).max(15).default([]),
  })
  .refine(
    (d) => (d.amount !== undefined) !== (d.amountMinor !== undefined),
    { message: 'Provide exactly one of "amount" or "amountMinor".' },
  );

export const listTransactionsSchema = z.object({
  type: z.enum(FINANCE_TRANSACTION_TYPES).optional(),
  category: z.enum(FINANCE_CATEGORIES).optional(),
  currency: currencyCodeSchema.optional(),
  paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  search: z.string().trim().max(100).optional(),
  from: isoDateWithTimezoneSchema.optional(),
  to: isoDateWithTimezoneSchema.optional(),
  limit: z.number().int().min(1).max(500).default(100),
});

export const updateTransactionSchema = z.object({
  transactionId: objectIdSchema,
  type: z.enum(FINANCE_TRANSACTION_TYPES).optional(),
  amount: z.union([z.string().trim().min(1), z.number().positive()]).optional(),
  amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  currency: currencyCodeSchema.optional(),
  category: z.enum(FINANCE_CATEGORIES).optional(),
  paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  description: z.string().trim().max(500).optional(),
  occurredAt: isoDateWithTimezoneSchema.optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
});

export const deleteTransactionSchema = z.object({
  transactionId: objectIdSchema,
});

export const getFinanceSummarySchema = z.object({
  window: z.enum(['daily', 'weekly', 'monthly']).default('monthly'),
  currency: currencyCodeSchema.default('INR'),
  referenceDate: isoDateWithTimezoneSchema.optional(),
});

export const manageBudgetSchema = z
  .object({
    category: z.enum(BUDGET_CATEGORIES),
    period: periodSchema,
    limit: z.union([z.string().trim().min(1), z.number().positive()]).optional(),
    limitMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    currency: currencyCodeSchema.default('INR'),
  })
  .refine(
    (d) => (d.limit !== undefined) !== (d.limitMinor !== undefined),
    { message: 'Provide exactly one of "limit" or "limitMinor".' },
  );

export const getBudgetStatusSchema = z.object({
  period: periodSchema,
  currency: currencyCodeSchema.default('INR'),
});

export const comparePeriodsSchema = z.object({
  currency: currencyCodeSchema.default('INR'),
  periodAFrom: isoDateWithTimezoneSchema,
  periodATo: isoDateWithTimezoneSchema,
  periodBFrom: isoDateWithTimezoneSchema,
  periodBTo: isoDateWithTimezoneSchema,
});

export interface FinanceToolsOptions {
  repository: FinanceRepository;
}

export function createAddTransactionTool(
  options: FinanceToolsOptions,
): ToolDefinition<typeof addTransactionSchema> {
  return {
    id: 'finance.add_transaction',
    name: 'Record Financial Transaction',
    description:
      'Records a manual personal income or expense entry using exact integer minor currency units (e.g. paise for INR). Never connects to banks or initiates payments.',
    inputSchema: addTransactionSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['finance:write'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const currency = assertValidCurrency(input.currency);
      const amountMinor =
        input.amountMinor !== undefined
          ? input.amountMinor
          : parseAmountToMinorUnits(input.amount!, currency);

      const created = await options.repository.createTransaction({
        userId: context.userId,
        type: input.type,
        amountMinor,
        currency,
        category: input.category,
        paymentMethod: input.paymentMethod,
        description: input.description,
        occurredAt: new Date(input.occurredAt),
        timezone: input.timezone,
        tags: input.tags,
      });

      const formatted = formatMinorUnits(created.amountMinor, created.currency);
      return {
        success: true,
        outputSummary: `Recorded ${created.type} of ${created.currency} ${formatted} (${created.category}, payment: ${created.paymentMethod}).`,
        output: {
          transaction: {
            ...created,
            amountFormatted: formatted,
          },
        },
        exitCode: 0,
      };
    },
  };
}

export function createListTransactionsTool(
  options: FinanceToolsOptions,
): ToolDefinition<typeof listTransactionsSchema> {
  return {
    id: 'finance.list_transactions',
    name: 'List & Filter Transactions',
    description:
      'Lists and filters the user’s manual income and expense transactions.',
    inputSchema: listTransactionsSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['finance:read'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      if (input.currency) assertValidCurrency(input.currency);
      const from = input.from ? new Date(input.from) : undefined;
      const to = input.to ? new Date(input.to) : undefined;
      if (from && to && from.getTime() > to.getTime()) {
        throw new ToolError('"from" date must be earlier than or equal to "to".', {
          code: 'TOOL_INPUT_INVALID',
          statusCode: 400,
          retryable: false,
        });
      }

      const items = await options.repository.listTransactions(context.userId, {
        type: input.type,
        category: input.category,
        currency: input.currency,
        paymentMethod: input.paymentMethod,
        search: input.search,
        from,
        to,
        limit: input.limit,
      });

      return {
        success: true,
        outputSummary: `Found ${items.length} transaction(s).`,
        output: {
          count: items.length,
          transactions: items.map((t) => ({
            ...t,
            amountFormatted: formatMinorUnits(t.amountMinor, t.currency),
          })),
        },
        exitCode: 0,
      };
    },
  };
}

export function createUpdateTransactionTool(
  options: FinanceToolsOptions,
): ToolDefinition<typeof updateTransactionSchema> {
  return {
    id: 'finance.update_transaction',
    name: 'Update Transaction',
    description: 'Updates a user-owned manual transaction record.',
    inputSchema: updateTransactionSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['finance:write'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const existing = await options.repository.findTransactionById(
        context.userId,
        input.transactionId,
      );
      if (!existing) {
        throw new ToolError('Transaction not found.', {
          code: 'TOOL_EXECUTION_FAILED',
          statusCode: 404,
          retryable: false,
        });
      }

      const targetCurrency = input.currency
        ? assertValidCurrency(input.currency)
        : existing.currency;

      const patch: Parameters<FinanceRepository['updateTransactionById']>[2] = {};
      if (input.type !== undefined) patch.type = input.type;
      if (input.currency !== undefined) patch.currency = targetCurrency;
      if (input.amountMinor !== undefined && input.amount !== undefined) {
        throw new ToolError('Provide only one of "amount" or "amountMinor".', {
          code: 'TOOL_INPUT_INVALID',
          statusCode: 400,
          retryable: false,
        });
      }
      if (input.amountMinor !== undefined) patch.amountMinor = input.amountMinor;
      if (input.amount !== undefined) {
        patch.amountMinor = parseAmountToMinorUnits(input.amount, targetCurrency);
      }
      if (input.category !== undefined) patch.category = input.category;
      if (input.paymentMethod !== undefined) patch.paymentMethod = input.paymentMethod;
      if (input.description !== undefined) patch.description = input.description;
      if (input.occurredAt !== undefined) patch.occurredAt = new Date(input.occurredAt);
      if (input.timezone !== undefined) patch.timezone = input.timezone;
      if (input.tags !== undefined) patch.tags = input.tags;

      const updated = await options.repository.updateTransactionById(
        context.userId,
        input.transactionId,
        patch,
      );
      if (!updated) {
        throw new ToolError('Transaction not found.', {
          code: 'TOOL_EXECUTION_FAILED',
          statusCode: 404,
          retryable: false,
        });
      }

      return {
        success: true,
        outputSummary: `Updated transaction "${updated.id}" (${updated.currency} ${formatMinorUnits(updated.amountMinor, updated.currency)}).`,
        output: {
          transaction: {
            ...updated,
            amountFormatted: formatMinorUnits(updated.amountMinor, updated.currency),
          },
        },
        exitCode: 0,
      };
    },
  };
}

export function createDeleteTransactionTool(
  options: FinanceToolsOptions,
): ToolDefinition<typeof deleteTransactionSchema> {
  return {
    id: 'finance.delete_transaction',
    name: 'Delete Transaction',
    description:
      'Permanently deletes a user-owned transaction record. Requires explicit human approval.',
    inputSchema: deleteTransactionSchema,
    riskLevel: 'high',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['finance:write'],
      requiresApproval: true,
      requiresSandbox: false,
      allowExternal: false,
      destructive: true,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const deleted = await options.repository.deleteTransactionById(
        context.userId,
        input.transactionId,
      );
      if (!deleted) {
        throw new ToolError('Transaction not found.', {
          code: 'TOOL_EXECUTION_FAILED',
          statusCode: 404,
          retryable: false,
        });
      }

      return {
        success: true,
        outputSummary: `Deleted transaction "${input.transactionId}".`,
        output: { transactionId: input.transactionId, deleted: true },
        exitCode: 0,
      };
    },
  };
}

export function createGetFinanceSummaryTool(
  options: FinanceToolsOptions,
): ToolDefinition<typeof getFinanceSummarySchema> {
  return {
    id: 'finance.get_summary',
    name: 'Finance Summary',
    description:
      'Calculates deterministic daily, weekly, or monthly income, expense, net balance, and category breakdown strictly per currency.',
    inputSchema: getFinanceSummarySchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['finance:read'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const currency = assertValidCurrency(input.currency);
      const refDate = input.referenceDate ? new Date(input.referenceDate) : new Date();
      const range = getWindowRange(input.window, refDate);
      const all = await options.repository.listTransactions(context.userId, {
        from: range.from,
        to: range.to,
        limit: 500,
      });

      const summary = computeFinanceSummary(all, {
        currency,
        window: input.window,
        from: range.from,
        to: range.to,
      });

      return {
        success: true,
        outputSummary: `${input.window} summary (${currency}): income ${summary.totalIncomeFormatted}, expenses ${summary.totalExpenseFormatted}, net ${summary.netBalanceFormatted}.`,
        output: { summary },
        exitCode: 0,
      };
    },
  };
}

export function createManageBudgetTool(
  options: FinanceToolsOptions,
): ToolDefinition<typeof manageBudgetSchema> {
  return {
    id: 'finance.manage_budget',
    name: 'Create or Update Budget',
    description:
      'Creates or updates a monthly category or overall budget limit in integer minor units. Requires explicit human approval.',
    inputSchema: manageBudgetSchema,
    riskLevel: 'high',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['finance:write'],
      requiresApproval: true,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const currency = assertValidCurrency(input.currency);
      const limitMinor =
        input.limitMinor !== undefined
          ? input.limitMinor
          : parseAmountToMinorUnits(input.limit!, currency);

      const budget = await options.repository.upsertBudget({
        userId: context.userId,
        category: input.category,
        period: input.period,
        limitMinor,
        currency,
      });

      return {
        success: true,
        outputSummary: `Set ${budget.period} ${budget.category} budget to ${budget.currency} ${formatMinorUnits(budget.limitMinor, budget.currency)}.`,
        output: {
          budget: {
            ...budget,
            limitFormatted: formatMinorUnits(budget.limitMinor, budget.currency),
          },
        },
        exitCode: 0,
      };
    },
  };
}

export function createGetBudgetStatusTool(
  options: FinanceToolsOptions,
): ToolDefinition<typeof getBudgetStatusSchema> {
  return {
    id: 'finance.get_budget_status',
    name: 'Get Budget Status',
    description:
      'Computes deterministic budget usage, remaining amount, and overspending strictly from stored transactions.',
    inputSchema: getBudgetStatusSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['finance:read'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const currency = assertValidCurrency(input.currency);
      const [yearStr, monthStr] = input.period.split('-');
      const year = Number(yearStr);
      const monthIdx = Number(monthStr) - 1;
      const from = new Date(Date.UTC(year, monthIdx, 1, 0, 0, 0, 0));
      const to = new Date(Date.UTC(year, monthIdx + 1, 0, 23, 59, 59, 999));

      const [budgets, transactions] = await Promise.all([
        options.repository.listBudgets(context.userId, {
          period: input.period,
          currency,
        }),
        options.repository.listTransactions(context.userId, {
          currency,
          from,
          to,
          limit: 500,
        }),
      ]);

      const status = computeBudgetStatus(budgets, transactions, input.period, currency);

      return {
        success: true,
        outputSummary: `Computed budget status for ${input.period} (${currency}) across ${status.statuses.length} budget(s).`,
        output: { status },
        exitCode: 0,
      };
    },
  };
}

export function createComparePeriodsTool(
  options: FinanceToolsOptions,
): ToolDefinition<typeof comparePeriodsSchema> {
  return {
    id: 'finance.compare_periods',
    name: 'Compare Spending Periods',
    description:
      'Deterministically compares income, expenses, net balance, and category spending across two explicit date ranges.',
    inputSchema: comparePeriodsSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['finance:read'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const currency = assertValidCurrency(input.currency);
      const aFrom = new Date(input.periodAFrom);
      const aTo = new Date(input.periodATo);
      const bFrom = new Date(input.periodBFrom);
      const bTo = new Date(input.periodBTo);

      if (aFrom.getTime() > aTo.getTime() || bFrom.getTime() > bTo.getTime()) {
        throw new ToolError('Period start date must be <= period end date.', {
          code: 'TOOL_INPUT_INVALID',
          statusCode: 400,
          retryable: false,
        });
      }

      const from = new Date(Math.min(aFrom.getTime(), bFrom.getTime()));
      const to = new Date(Math.max(aTo.getTime(), bTo.getTime()));
      const transactions = await options.repository.listTransactions(context.userId, {
        currency,
        from,
        to,
        limit: 500,
      });

      const comparison = compareFinancePeriods(transactions, {
        currency,
        periodA: { from: aFrom, to: aTo },
        periodB: { from: bFrom, to: bTo },
      });

      return {
        success: true,
        outputSummary: `Compared ${currency} periods: expense delta ${comparison.deltas.expenseDeltaFormatted}.`,
        output: { comparison },
        exitCode: 0,
      };
    },
  };
}
