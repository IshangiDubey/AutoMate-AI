import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireScope } from '../middleware/auth.js';
import { requireDatabase } from '../middleware/requireDb.js';
import { validateRequest } from '../middleware/validate.js';
import {
  BUDGET_CATEGORIES,
  FINANCE_CATEGORIES,
  FINANCE_TRANSACTION_TYPES,
  PAYMENT_METHODS,
  UserModel,
} from '../models/index.js';
import {
  MongoFinanceRepository,
  assertValidCurrency,
  compareFinancePeriods,
  computeBudgetStatus,
  computeFinanceSummary,
  currencyCodeSchema,
  formatMinorUnits,
  getWindowRange,
  isoDateWithTimezoneSchema,
  parseAmountToMinorUnits,
  periodSchema,
} from '../tools/index.js';
import { NotFoundError, ValidationError } from '../utils/errors.js';

const router = Router();
const repository = new MongoFinanceRepository();

const objectIdParamSchema = z.object({
  id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid transaction ID format'),
});

const createTransactionBodySchema = z
  .object({
    type: z.enum(FINANCE_TRANSACTION_TYPES),
    amount: z.union([z.string().trim().min(1), z.number().positive()]).optional(),
    amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    currency: currencyCodeSchema.optional(),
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

const updateTransactionBodySchema = z.object({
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

const listTransactionsQuerySchema = z.object({
  type: z.enum(FINANCE_TRANSACTION_TYPES).optional(),
  category: z.enum(FINANCE_CATEGORIES).optional(),
  currency: currencyCodeSchema.optional(),
  paymentMethod: z.enum(PAYMENT_METHODS).optional(),
  search: z.string().trim().max(100).optional(),
  from: isoDateWithTimezoneSchema.optional(),
  to: isoDateWithTimezoneSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const summaryQuerySchema = z.object({
  window: z.enum(['daily', 'weekly', 'monthly']).default('monthly'),
  currency: currencyCodeSchema.optional(),
  referenceDate: isoDateWithTimezoneSchema.optional(),
});

const compareQuerySchema = z.object({
  currency: currencyCodeSchema.optional(),
  periodAFrom: isoDateWithTimezoneSchema,
  periodATo: isoDateWithTimezoneSchema,
  periodBFrom: isoDateWithTimezoneSchema,
  periodBTo: isoDateWithTimezoneSchema,
});

const listBudgetsQuerySchema = z.object({
  period: periodSchema.optional(),
  currency: currencyCodeSchema.optional(),
});

const upsertBudgetBodySchema = z
  .object({
    category: z.enum(BUDGET_CATEGORIES),
    period: periodSchema,
    limit: z.union([z.string().trim().min(1), z.number().positive()]).optional(),
    limitMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    currency: currencyCodeSchema.optional(),
  })
  .refine(
    (d) => (d.limit !== undefined) !== (d.limitMinor !== undefined),
    { message: 'Provide exactly one of "limit" or "limitMinor".' },
  );

const budgetStatusQuerySchema = z.object({
  period: periodSchema,
  currency: currencyCodeSchema.optional(),
});

async function resolveDefaultCurrency(userId: string): Promise<string> {
  const userDoc = await UserModel.findById(userId)
    .select('preferences.defaultCurrency')
    .lean<{ preferences?: { defaultCurrency?: string } } | null>();
  const raw = userDoc?.preferences?.defaultCurrency;
  return typeof raw === 'string' && /^[A-Z]{3}$/.test(raw.trim().toUpperCase())
    ? raw.trim().toUpperCase()
    : 'INR';
}

function getMonthRange(period: string): { from: Date; to: Date } {
  const [yearStr, monthStr] = period.split('-');
  const year = Number(yearStr);
  const monthIdx = Number(monthStr) - 1;
  return {
    from: new Date(Date.UTC(year, monthIdx, 1, 0, 0, 0, 0)),
    to: new Date(Date.UTC(year, monthIdx + 1, 0, 23, 59, 59, 999)),
  };
}

router.use(requireDatabase, requireAuth);

router.get(
  '/summary',
  requireScope('finance:read'),
  validateRequest({ query: summaryQuerySchema }),
  async (req, res) => {
    const query = (res.locals.validated?.query ?? {
      window: 'monthly',
    }) as z.infer<typeof summaryQuerySchema>;

    const currency = assertValidCurrency(
      query.currency ?? (await resolveDefaultCurrency(req.user!.id)),
    );
    const refDate = query.referenceDate ? new Date(query.referenceDate) : new Date();
    const range = getWindowRange(query.window, refDate);
    const items = await repository.listTransactions(req.user!.id, {
      from: range.from,
      to: range.to,
      limit: 500,
    });
    const summary = computeFinanceSummary(items, {
      currency,
      window: query.window,
      from: range.from,
      to: range.to,
    });

    res.status(200).json({ success: true, summary });
  },
);

router.get(
  '/compare',
  requireScope('finance:read'),
  validateRequest({ query: compareQuerySchema }),
  async (req, res) => {
    const query = res.locals.validated!.query as z.infer<typeof compareQuerySchema>;
    const currency = assertValidCurrency(
      query.currency ?? (await resolveDefaultCurrency(req.user!.id)),
    );
    const aFrom = new Date(query.periodAFrom);
    const aTo = new Date(query.periodATo);
    const bFrom = new Date(query.periodBFrom);
    const bTo = new Date(query.periodBTo);

    if (aFrom.getTime() > aTo.getTime() || bFrom.getTime() > bTo.getTime()) {
      throw new ValidationError('Period start date must be <= period end date.');
    }

    const from = new Date(Math.min(aFrom.getTime(), bFrom.getTime()));
    const to = new Date(Math.max(aTo.getTime(), bTo.getTime()));
    const transactions = await repository.listTransactions(req.user!.id, {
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

    res.status(200).json({ success: true, comparison });
  },
);

router.get(
  '/budgets/status',
  requireScope('finance:read'),
  validateRequest({ query: budgetStatusQuerySchema }),
  async (req, res) => {
    const query = res.locals.validated!.query as z.infer<
      typeof budgetStatusQuerySchema
    >;
    const currency = assertValidCurrency(
      query.currency ?? (await resolveDefaultCurrency(req.user!.id)),
    );
    const range = getMonthRange(query.period);

    const [budgets, transactions] = await Promise.all([
      repository.listBudgets(req.user!.id, {
        period: query.period,
        currency,
      }),
      repository.listTransactions(req.user!.id, {
        currency,
        from: range.from,
        to: range.to,
        limit: 500,
      }),
    ]);

    const status = computeBudgetStatus(budgets, transactions, query.period, currency);
    res.status(200).json({ success: true, status });
  },
);

router.get(
  '/budgets',
  requireScope('finance:read'),
  validateRequest({ query: listBudgetsQuerySchema }),
  async (req, res) => {
    const query = (res.locals.validated?.query ?? {}) as z.infer<
      typeof listBudgetsQuerySchema
    >;
    const currency = query.currency
      ? assertValidCurrency(query.currency)
      : undefined;

    const budgets = await repository.listBudgets(req.user!.id, {
      period: query.period,
      currency,
    });

    res.status(200).json({
      success: true,
      budgets: budgets.map((b) => ({
        ...b,
        limitFormatted: formatMinorUnits(b.limitMinor, b.currency),
      })),
    });
  },
);

router.put(
  '/budgets',
  requireScope('finance:write'),
  validateRequest({ body: upsertBudgetBodySchema }),
  async (req, res) => {
    const body = res.locals.validated!.body as z.infer<
      typeof upsertBudgetBodySchema
    >;
    const currency = assertValidCurrency(
      body.currency ?? (await resolveDefaultCurrency(req.user!.id)),
    );
    const limitMinor =
      body.limitMinor !== undefined
        ? body.limitMinor
        : parseAmountToMinorUnits(body.limit!, currency);

    const budget = await repository.upsertBudget({
      userId: req.user!.id,
      category: body.category,
      period: body.period,
      limitMinor,
      currency,
    });

    res.status(200).json({
      success: true,
      budget: {
        ...budget,
        limitFormatted: formatMinorUnits(budget.limitMinor, budget.currency),
      },
    });
  },
);

router.get(
  '/transactions',
  requireScope('finance:read'),
  validateRequest({ query: listTransactionsQuerySchema }),
  async (req, res) => {
    const query = (res.locals.validated?.query ?? {}) as z.infer<
      typeof listTransactionsQuerySchema
    >;
    const currency = query.currency
      ? assertValidCurrency(query.currency)
      : undefined;
    const from = query.from ? new Date(query.from) : undefined;
    const to = query.to ? new Date(query.to) : undefined;
    if (from && to && from.getTime() > to.getTime()) {
      throw new ValidationError('"from" date must be earlier than or equal to "to".');
    }

    const transactions = await repository.listTransactions(req.user!.id, {
      type: query.type,
      category: query.category,
      currency,
      paymentMethod: query.paymentMethod,
      search: query.search,
      from,
      to,
      limit: query.limit,
    });

    res.status(200).json({
      success: true,
      transactions: transactions.map((t) => ({
        ...t,
        amountFormatted: formatMinorUnits(t.amountMinor, t.currency),
      })),
    });
  },
);

router.post(
  '/transactions',
  requireScope('finance:write'),
  validateRequest({ body: createTransactionBodySchema }),
  async (req, res) => {
    const body = res.locals.validated!.body as z.infer<
      typeof createTransactionBodySchema
    >;
    const currency = assertValidCurrency(
      body.currency ?? (await resolveDefaultCurrency(req.user!.id)),
    );
    const amountMinor =
      body.amountMinor !== undefined
        ? body.amountMinor
        : parseAmountToMinorUnits(body.amount!, currency);

    const created = await repository.createTransaction({
      userId: req.user!.id,
      type: body.type,
      amountMinor,
      currency,
      category: body.category,
      paymentMethod: body.paymentMethod,
      description: body.description,
      occurredAt: new Date(body.occurredAt),
      timezone: body.timezone,
      tags: body.tags,
    });

    res.status(201).json({
      success: true,
      transaction: {
        ...created,
        amountFormatted: formatMinorUnits(created.amountMinor, created.currency),
      },
    });
  },
);

router.get(
  '/transactions/:id',
  requireScope('finance:read'),
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;
    const tx = await repository.findTransactionById(req.user!.id, id);
    if (!tx) {
      throw new NotFoundError('Transaction not found.');
    }

    res.status(200).json({
      success: true,
      transaction: {
        ...tx,
        amountFormatted: formatMinorUnits(tx.amountMinor, tx.currency),
      },
    });
  },
);

router.patch(
  '/transactions/:id',
  requireScope('finance:write'),
  validateRequest({
    params: objectIdParamSchema,
    body: updateTransactionBodySchema,
  }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;
    const body = res.locals.validated!.body as z.infer<
      typeof updateTransactionBodySchema
    >;

    if (body.amount !== undefined && body.amountMinor !== undefined) {
      throw new ValidationError('Provide only one of "amount" or "amountMinor".');
    }

    const existing = await repository.findTransactionById(req.user!.id, id);
    if (!existing) {
      throw new NotFoundError('Transaction not found.');
    }

    const targetCurrency = body.currency
      ? assertValidCurrency(body.currency)
      : existing.currency;

    const patch: Parameters<typeof repository.updateTransactionById>[2] = {};
    if (body.type !== undefined) patch.type = body.type;
    if (body.currency !== undefined) patch.currency = targetCurrency;
    if (body.amountMinor !== undefined) patch.amountMinor = body.amountMinor;
    if (body.amount !== undefined) {
      patch.amountMinor = parseAmountToMinorUnits(body.amount, targetCurrency);
    }
    if (body.category !== undefined) patch.category = body.category;
    if (body.paymentMethod !== undefined) patch.paymentMethod = body.paymentMethod;
    if (body.description !== undefined) patch.description = body.description;
    if (body.occurredAt !== undefined) patch.occurredAt = new Date(body.occurredAt);
    if (body.timezone !== undefined) patch.timezone = body.timezone;
    if (body.tags !== undefined) patch.tags = body.tags;

    const updated = await repository.updateTransactionById(
      req.user!.id,
      id,
      patch,
    );
    if (!updated) {
      throw new NotFoundError('Transaction not found.');
    }

    res.status(200).json({
      success: true,
      transaction: {
        ...updated,
        amountFormatted: formatMinorUnits(updated.amountMinor, updated.currency),
      },
    });
  },
);

router.delete(
  '/transactions/:id',
  requireScope('finance:write'),
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;
    const deleted = await repository.deleteTransactionById(req.user!.id, id);
    if (!deleted) {
      throw new NotFoundError('Transaction not found.');
    }

    res.status(200).json({
      success: true,
      message: 'Transaction deleted.',
    });
  },
);

export default router;
