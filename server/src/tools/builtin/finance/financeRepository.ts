import {
  BudgetModel,
  TransactionModel,
  type BudgetCategory,
  type FinanceCategory,
  type FinanceTransactionType,
  type PaymentMethod,
} from '../../../models/index.js';
import { formatMinorUnits } from './money.js';

export interface TransactionRecord {
  id: string;
  userId: string;
  type: FinanceTransactionType;
  amountMinor: number;
  currency: string;
  category: FinanceCategory;
  paymentMethod: PaymentMethod;
  description: string;
  occurredAt: string;
  timezone: string;
  tags: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface BudgetRecord {
  id: string;
  userId: string;
  category: BudgetCategory;
  period: string;
  limitMinor: number;
  currency: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CreateTransactionData {
  userId: string;
  type: FinanceTransactionType;
  amountMinor: number;
  currency: string;
  category: FinanceCategory;
  paymentMethod: PaymentMethod;
  description?: string;
  occurredAt: Date;
  timezone: string;
  tags?: string[];
}

export interface UpdateTransactionData {
  type?: FinanceTransactionType;
  amountMinor?: number;
  currency?: string;
  category?: FinanceCategory;
  paymentMethod?: PaymentMethod;
  description?: string;
  occurredAt?: Date;
  timezone?: string;
  tags?: string[];
}

export interface TransactionListFilters {
  type?: FinanceTransactionType;
  category?: FinanceCategory;
  currency?: string;
  paymentMethod?: PaymentMethod;
  search?: string;
  from?: Date;
  to?: Date;
  limit?: number;
}

export interface FinanceRepository {
  createTransaction(data: CreateTransactionData): Promise<TransactionRecord>;
  findTransactionById(
    userId: string,
    transactionId: string,
  ): Promise<TransactionRecord | null>;
  listTransactions(
    userId: string,
    filters?: TransactionListFilters,
  ): Promise<TransactionRecord[]>;
  updateTransactionById(
    userId: string,
    transactionId: string,
    patch: UpdateTransactionData,
  ): Promise<TransactionRecord | null>;
  deleteTransactionById(userId: string, transactionId: string): Promise<boolean>;
  upsertBudget(data: {
    userId: string;
    category: BudgetCategory;
    period: string;
    limitMinor: number;
    currency: string;
  }): Promise<BudgetRecord>;
  listBudgets(
    userId: string,
    filter?: { period?: string; currency?: string },
  ): Promise<BudgetRecord[]>;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toTransactionRecord(doc: Record<string, unknown>): TransactionRecord {
  return {
    id: String(doc._id),
    userId: String(doc.userId),
    type: doc.type as FinanceTransactionType,
    amountMinor: Number(doc.amountMinor),
    currency: String(doc.currency),
    category: doc.category as FinanceCategory,
    paymentMethod: doc.paymentMethod as PaymentMethod,
    description: typeof doc.description === 'string' ? doc.description : '',
    occurredAt:
      doc.occurredAt instanceof Date
        ? doc.occurredAt.toISOString()
        : String(doc.occurredAt),
    timezone: typeof doc.timezone === 'string' ? doc.timezone : 'UTC',
    tags: Array.isArray(doc.tags) ? doc.tags.map(String) : [],
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : undefined,
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : undefined,
  };
}

function toBudgetRecord(doc: Record<string, unknown>): BudgetRecord {
  return {
    id: String(doc._id),
    userId: String(doc.userId),
    category: doc.category as BudgetCategory,
    period: String(doc.period),
    limitMinor: Number(doc.limitMinor),
    currency: String(doc.currency),
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : undefined,
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : undefined,
  };
}

export class MongoFinanceRepository implements FinanceRepository {
  async createTransaction(
    data: CreateTransactionData,
  ): Promise<TransactionRecord> {
    const created = await TransactionModel.create({
      ...data,
      description: data.description ?? '',
      tags: data.tags ?? [],
    });
    return toTransactionRecord(
      created.toObject() as unknown as Record<string, unknown>,
    );
  }

  async findTransactionById(
    userId: string,
    transactionId: string,
  ): Promise<TransactionRecord | null> {
    const doc = await TransactionModel.findOne({
      _id: transactionId,
      userId,
    }).lean();
    return doc ? toTransactionRecord(doc as Record<string, unknown>) : null;
  }

  async listTransactions(
    userId: string,
    filters: TransactionListFilters = {},
  ): Promise<TransactionRecord[]> {
    const query: Record<string, unknown> = { userId };
    if (filters.type) query.type = filters.type;
    if (filters.category) query.category = filters.category;
    if (filters.currency) query.currency = filters.currency.toUpperCase();
    if (filters.paymentMethod) query.paymentMethod = filters.paymentMethod;
    if (filters.from || filters.to) {
      const range: Record<string, Date> = {};
      if (filters.from) range.$gte = filters.from;
      if (filters.to) range.$lte = filters.to;
      query.occurredAt = range;
    }
    if (filters.search?.trim()) {
      const safe = new RegExp(escapeRegex(filters.search.trim()), 'i');
      query.$or = [{ description: safe }, { tags: safe }, { category: safe }];
    }

    const limit = Math.min(500, Math.max(1, filters.limit ?? 100));
    const docs = await TransactionModel.find(query)
      .sort({ occurredAt: -1, createdAt: -1 })
      .limit(limit)
      .lean();
    return docs.map((d) => toTransactionRecord(d as Record<string, unknown>));
  }

  async updateTransactionById(
    userId: string,
    transactionId: string,
    patch: UpdateTransactionData,
  ): Promise<TransactionRecord | null> {
    const updated = await TransactionModel.findOneAndUpdate(
      { _id: transactionId, userId },
      { $set: patch },
      { returnDocument: 'after' },
    ).lean();
    return updated
      ? toTransactionRecord(updated as Record<string, unknown>)
      : null;
  }

  async deleteTransactionById(
    userId: string,
    transactionId: string,
  ): Promise<boolean> {
    const deleted = await TransactionModel.findOneAndDelete({
      _id: transactionId,
      userId,
    }).lean();
    return Boolean(deleted);
  }

  async upsertBudget(data: {
    userId: string;
    category: BudgetCategory;
    period: string;
    limitMinor: number;
    currency: string;
  }): Promise<BudgetRecord> {
    const saved = await BudgetModel.findOneAndUpdate(
      {
        userId: data.userId,
        category: data.category,
        period: data.period,
        currency: data.currency.toUpperCase(),
      },
      {
        $set: { limitMinor: data.limitMinor },
        $setOnInsert: {
          userId: data.userId,
          category: data.category,
          period: data.period,
          currency: data.currency.toUpperCase(),
        },
      },
      { upsert: true, returnDocument: 'after' },
    ).lean();
    return toBudgetRecord(saved as Record<string, unknown>);
  }

  async listBudgets(
    userId: string,
    filter: { period?: string; currency?: string } = {},
  ): Promise<BudgetRecord[]> {
    const query: Record<string, unknown> = { userId };
    if (filter.period) query.period = filter.period;
    if (filter.currency) query.currency = filter.currency.toUpperCase();
    const docs = await BudgetModel.find(query)
      .sort({ period: -1, category: 1 })
      .limit(100)
      .lean();
    return docs.map((d) => toBudgetRecord(d as Record<string, unknown>));
  }
}

export function getWindowRange(
  window: 'daily' | 'weekly' | 'monthly',
  referenceDate: Date,
): { from: Date; to: Date } {
  const y = referenceDate.getUTCFullYear();
  const m = referenceDate.getUTCMonth();
  const d = referenceDate.getUTCDate();

  if (window === 'daily') {
    const from = new Date(Date.UTC(y, m, d, 0, 0, 0, 0));
    const to = new Date(Date.UTC(y, m, d, 23, 59, 59, 999));
    return { from, to };
  }

  if (window === 'weekly') {
    const dayOfWeek = referenceDate.getUTCDay(); // 0=Sun..6=Sat
    const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    const from = new Date(Date.UTC(y, m, d + diffToMonday, 0, 0, 0, 0));
    const to = new Date(Date.UTC(y, m, d + diffToMonday + 6, 23, 59, 59, 999));
    return { from, to };
  }

  const from = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0));
  const to = new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999));
  return { from, to };
}

export function computeFinanceSummary(
  transactions: TransactionRecord[],
  options: {
    currency: string;
    window: 'daily' | 'weekly' | 'monthly';
    from: Date;
    to: Date;
  },
) {
  const currency = options.currency.toUpperCase();
  const fromMs = options.from.getTime();
  const toMs = options.to.getTime();

  let totalIncomeMinor = 0;
  let totalExpenseMinor = 0;
  let transactionCount = 0;
  const excludedOtherCurrencies: Record<string, number> = {};
  const expenseByCategoryMinor: Record<string, number> = {};
  const byPaymentMethodMinor: Record<string, number> = {};

  for (const tx of transactions) {
    const txMs = new Date(tx.occurredAt).getTime();
    if (!Number.isFinite(txMs) || txMs < fromMs || txMs > toMs) {
      continue;
    }

    // Never silently mix or convert currencies
    if (tx.currency.toUpperCase() !== currency) {
      excludedOtherCurrencies[tx.currency] =
        (excludedOtherCurrencies[tx.currency] ?? 0) + 1;
      continue;
    }

    transactionCount += 1;
    if (tx.type === 'income') {
      totalIncomeMinor += tx.amountMinor;
    } else {
      totalExpenseMinor += tx.amountMinor;
      expenseByCategoryMinor[tx.category] =
        (expenseByCategoryMinor[tx.category] ?? 0) + tx.amountMinor;
    }

    byPaymentMethodMinor[tx.paymentMethod] =
      (byPaymentMethodMinor[tx.paymentMethod] ?? 0) + tx.amountMinor;
  }

  const netBalanceMinor = totalIncomeMinor - totalExpenseMinor;

  const categoryBreakdown = Object.entries(expenseByCategoryMinor)
    .sort(([, a], [, b]) => b - a)
    .map(([category, amountMinor]) => ({
      category,
      amountMinor,
      amountFormatted: formatMinorUnits(amountMinor, currency),
      sharePercent:
        totalExpenseMinor > 0
          ? Math.round((amountMinor / totalExpenseMinor) * 10_000) / 100
          : 0,
    }));

  return {
    currency,
    window: options.window,
    fromIso: options.from.toISOString(),
    toIso: options.to.toISOString(),
    transactionCount,
    totalIncomeMinor,
    totalIncomeFormatted: formatMinorUnits(totalIncomeMinor, currency),
    totalExpenseMinor,
    totalExpenseFormatted: formatMinorUnits(totalExpenseMinor, currency),
    netBalanceMinor,
    netBalanceFormatted: formatMinorUnits(netBalanceMinor, currency),
    categoryBreakdown,
    byPaymentMethodMinor,
    excludedOtherCurrencies,
  };
}

export function computeBudgetStatus(
  budgets: BudgetRecord[],
  transactions: TransactionRecord[],
  period: string,
  currency: string,
) {
  const targetCurrency = currency.toUpperCase();
  const [yearStr, monthStr] = period.split('-');
  const year = Number(yearStr);
  const monthIdx = Number(monthStr) - 1;
  const startMs = Date.UTC(year, monthIdx, 1, 0, 0, 0, 0);
  const endMs = Date.UTC(year, monthIdx + 1, 0, 23, 59, 59, 999);

  const relevantExpenses = transactions.filter((tx) => {
    if (tx.type !== 'expense' || tx.currency.toUpperCase() !== targetCurrency) {
      return false;
    }
    const ms = new Date(tx.occurredAt).getTime();
    return Number.isFinite(ms) && ms >= startMs && ms <= endMs;
  });

  const matchingBudgets = budgets.filter(
    (b) => b.period === period && b.currency.toUpperCase() === targetCurrency,
  );

  return {
    period,
    currency: targetCurrency,
    statuses: matchingBudgets.map((budget) => {
      const spentMinor = relevantExpenses
        .filter((tx) =>
          budget.category === 'overall' ? true : tx.category === budget.category,
        )
        .reduce((acc, tx) => acc + tx.amountMinor, 0);

      const remainingMinor = budget.limitMinor - spentMinor;
      const isOverBudget = spentMinor > budget.limitMinor;
      const overspentMinor = isOverBudget ? spentMinor - budget.limitMinor : 0;
      const percentUsed =
        Math.round((spentMinor / budget.limitMinor) * 10_000) / 100;

      return {
        budgetId: budget.id,
        category: budget.category,
        limitMinor: budget.limitMinor,
        limitFormatted: formatMinorUnits(budget.limitMinor, targetCurrency),
        spentMinor,
        spentFormatted: formatMinorUnits(spentMinor, targetCurrency),
        remainingMinor,
        remainingFormatted: formatMinorUnits(remainingMinor, targetCurrency),
        overspentMinor,
        overspentFormatted: formatMinorUnits(overspentMinor, targetCurrency),
        percentUsed,
        isOverBudget,
      };
    }),
  };
}

function safePercentDelta(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / previous) * 10_000) / 100;
}

export function compareFinancePeriods(
  transactions: TransactionRecord[],
  options: {
    currency: string;
    periodA: { from: Date; to: Date };
    periodB: { from: Date; to: Date };
  },
) {
  const summaryA = computeFinanceSummary(transactions, {
    currency: options.currency,
    window: 'monthly',
    from: options.periodA.from,
    to: options.periodA.to,
  });
  const summaryB = computeFinanceSummary(transactions, {
    currency: options.currency,
    window: 'monthly',
    from: options.periodB.from,
    to: options.periodB.to,
  });

  const catMapA = new Map(
    summaryA.categoryBreakdown.map((c) => [c.category, c.amountMinor]),
  );
  const catMapB = new Map(
    summaryB.categoryBreakdown.map((c) => [c.category, c.amountMinor]),
  );
  const allCats = Array.from(new Set([...catMapA.keys(), ...catMapB.keys()])).sort();

  const categoryDeltas = allCats.map((category) => {
    const a = catMapA.get(category) ?? 0;
    const b = catMapB.get(category) ?? 0;
    return {
      category,
      periodAMinor: a,
      periodBMinor: b,
      deltaMinor: b - a,
      deltaFormatted: formatMinorUnits(b - a, options.currency.toUpperCase()),
      percentChange: safePercentDelta(b, a),
    };
  });

  return {
    currency: options.currency.toUpperCase(),
    periodA: summaryA,
    periodB: summaryB,
    deltas: {
      incomeDeltaMinor: summaryB.totalIncomeMinor - summaryA.totalIncomeMinor,
      incomePercentChange: safePercentDelta(
        summaryB.totalIncomeMinor,
        summaryA.totalIncomeMinor,
      ),
      expenseDeltaMinor: summaryB.totalExpenseMinor - summaryA.totalExpenseMinor,
      expenseDeltaFormatted: formatMinorUnits(
        summaryB.totalExpenseMinor - summaryA.totalExpenseMinor,
        options.currency.toUpperCase(),
      ),
      expensePercentChange: safePercentDelta(
        summaryB.totalExpenseMinor,
        summaryA.totalExpenseMinor,
      ),
      netDeltaMinor: summaryB.netBalanceMinor - summaryA.netBalanceMinor,
    },
    categoryDeltas,
  };
}
