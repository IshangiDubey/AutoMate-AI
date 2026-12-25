import { describe, expect, it } from 'vitest';
import { FinanceAgent } from '../agents/financeAgent.js';
import { createDefaultAgentRegistry } from '../agents/registry.js';
import type { LLMProvider } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import {
  DockerSandboxRunner,
  ToolExecutionEngine,
  ToolRegistry,
  assertValidCurrency,
  computeInputHash,
  createAddTransactionTool,
  createComparePeriodsTool,
  createDefaultToolRegistry,
  createDeleteTransactionTool,
  createGetBudgetStatusTool,
  createGetFinanceSummaryTool,
  createListTransactionsTool,
  createManageBudgetTool,
  createUpdateTransactionTool,
  formatMinorUnits,
  parseAmountToMinorUnits,
  type BudgetRecord,
  type FinanceRepository,
  type ToolExecutionPersistence,
  type ToolExecutionRecord,
  type TransactionRecord,
  type VerifiedApprovalBinding,
} from '../tools/index.js';
import type { SandboxConfig } from '../tools/sandbox/config.js';

const USER_A = '507f1f77bcf86cd799439011';
const USER_B = '507f1f77bcf86cd799439022';
const TASK_ID = '507f1f77bcf86cd7994390aa';
const FULL_SCOPES = ['tools:read', 'finance:read', 'finance:write'];

function createMemoryToolPersistence(): ToolExecutionPersistence {
  const store = new Map<string, ToolExecutionRecord>();
  return {
    async findByIdempotencyKey(key, userId) {
      for (const rec of store.values()) {
        if (rec.idempotencyKey === key && rec.userId === userId) return { ...rec };
      }
      return null;
    },
    async findByExecutionId(id, userId) {
      const rec = store.get(id);
      return rec && rec.userId === userId ? { ...rec } : null;
    },
    async save(record) {
      store.set(record.executionId, { ...record });
      return { ...record };
    },
  };
}

function createMemoryFinanceRepo(): FinanceRepository & {
  transactions: Map<string, TransactionRecord>;
  budgets: Map<string, BudgetRecord>;
} {
  const transactions = new Map<string, TransactionRecord>();
  const budgets = new Map<string, BudgetRecord>();
  let txSeq = 0;
  let budgetSeq = 0;

  return {
    transactions,
    budgets,
    async createTransaction(data) {
      txSeq += 1;
      const id = `507f1f77bcf86cd7994400${txSeq.toString(16).padStart(2, '0')}`;
      const rec: TransactionRecord = {
        id,
        userId: data.userId,
        type: data.type,
        amountMinor: data.amountMinor,
        currency: data.currency.toUpperCase(),
        category: data.category,
        paymentMethod: data.paymentMethod,
        description: data.description ?? '',
        occurredAt: data.occurredAt.toISOString(),
        timezone: data.timezone,
        tags: data.tags ?? [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      transactions.set(id, rec);
      return { ...rec };
    },
    async findTransactionById(userId, transactionId) {
      const rec = transactions.get(transactionId);
      if (!rec || rec.userId !== userId) return null;
      return { ...rec };
    },
    async listTransactions(userId, filters = {}) {
      let result = Array.from(transactions.values()).filter(
        (t) => t.userId === userId,
      );
      if (filters.type) result = result.filter((t) => t.type === filters.type);
      if (filters.category) {
        result = result.filter((t) => t.category === filters.category);
      }
      if (filters.currency) {
        const curr = filters.currency.toUpperCase();
        result = result.filter((t) => t.currency.toUpperCase() === curr);
      }
      if (filters.paymentMethod) {
        result = result.filter((t) => t.paymentMethod === filters.paymentMethod);
      }
      if (filters.from) {
        const fromMs = filters.from.getTime();
        result = result.filter(
          (t) => new Date(t.occurredAt).getTime() >= fromMs,
        );
      }
      if (filters.to) {
        const toMs = filters.to.getTime();
        result = result.filter((t) => new Date(t.occurredAt).getTime() <= toMs);
      }
      if (filters.search?.trim()) {
        const q = filters.search.trim().toLowerCase();
        result = result.filter(
          (t) =>
            t.description.toLowerCase().includes(q) ||
            t.category.toLowerCase().includes(q) ||
            t.tags.some((tag) => tag.toLowerCase().includes(q)),
        );
      }
      result.sort(
        (a, b) =>
          new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime(),
      );
      return result.slice(0, filters.limit ?? 100).map((t) => ({ ...t }));
    },
    async updateTransactionById(userId, transactionId, patch) {
      const rec = transactions.get(transactionId);
      if (!rec || rec.userId !== userId) return null;
      const updated: TransactionRecord = {
        ...rec,
        ...(patch.type !== undefined ? { type: patch.type } : {}),
        ...(patch.amountMinor !== undefined
          ? { amountMinor: patch.amountMinor }
          : {}),
        ...(patch.currency !== undefined
          ? { currency: patch.currency.toUpperCase() }
          : {}),
        ...(patch.category !== undefined ? { category: patch.category } : {}),
        ...(patch.paymentMethod !== undefined
          ? { paymentMethod: patch.paymentMethod }
          : {}),
        ...(patch.description !== undefined
          ? { description: patch.description }
          : {}),
        ...(patch.occurredAt !== undefined
          ? { occurredAt: patch.occurredAt.toISOString() }
          : {}),
        ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        updatedAt: new Date().toISOString(),
      };
      transactions.set(transactionId, updated);
      return { ...updated };
    },
    async deleteTransactionById(userId, transactionId) {
      const rec = transactions.get(transactionId);
      if (!rec || rec.userId !== userId) return false;
      transactions.delete(transactionId);
      return true;
    },
    async upsertBudget(data) {
      const key = `${data.userId}:${data.category}:${data.period}:${data.currency.toUpperCase()}`;
      const existing = budgets.get(key);
      if (existing) {
        const updated: BudgetRecord = {
          ...existing,
          limitMinor: data.limitMinor,
          updatedAt: new Date().toISOString(),
        };
        budgets.set(key, updated);
        return { ...updated };
      }
      budgetSeq += 1;
      const rec: BudgetRecord = {
        id: `507f1f77bcf86cd7994500${budgetSeq.toString(16).padStart(2, '0')}`,
        userId: data.userId,
        category: data.category,
        period: data.period,
        limitMinor: data.limitMinor,
        currency: data.currency.toUpperCase(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      budgets.set(key, rec);
      return { ...rec };
    },
    async listBudgets(userId, filter = {}) {
      let result = Array.from(budgets.values()).filter(
        (b) => b.userId === userId,
      );
      if (filter.period) result = result.filter((b) => b.period === filter.period);
      if (filter.currency) {
        const curr = filter.currency.toUpperCase();
        result = result.filter((b) => b.currency.toUpperCase() === curr);
      }
      return result.map((b) => ({ ...b }));
    },
  };
}

function buildEngine(repository: FinanceRepository) {
  const registry = new ToolRegistry();
  const opts = { repository };
  registry.register(createAddTransactionTool(opts));
  registry.register(createListTransactionsTool(opts));
  registry.register(createUpdateTransactionTool(opts));
  registry.register(createDeleteTransactionTool(opts));
  registry.register(createGetFinanceSummaryTool(opts));
  registry.register(createManageBudgetTool(opts));
  registry.register(createGetBudgetStatusTool(opts));
  registry.register(createComparePeriodsTool(opts));

  return new ToolExecutionEngine({
    registry,
    persistence: createMemoryToolPersistence(),
  });
}

function makeFakeLLM(handler: () => unknown): LLMProvider {
  return {
    getMetadata: () => ({
      provider: 'gemini',
      model: 'fake-finance-test',
      configured: true,
      supportsStructuredOutput: true,
      supportsUsageMetadata: false,
    }),
    async generateText() {
      return {
        content: 'ok',
        provider: 'gemini',
        model: 'fake-finance-test',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
    async generateStructured(req) {
      const raw = handler();
      return {
        data: req.schema.parse(raw),
        rawContent: JSON.stringify(raw),
        provider: 'gemini',
        model: 'fake-finance-test',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
  };
}

function makeApproval(
  userId: string,
  toolId: string,
  input: Record<string, unknown>,
  overrides: Partial<VerifiedApprovalBinding> = {},
): VerifiedApprovalBinding {
  return {
    approvalId: 'appr-finance-1',
    userId,
    taskId: TASK_ID,
    stepIndex: 0,
    toolId,
    executionId: 'exec-finance-approved-1',
    inputHash: computeInputHash(input),
    status: 'approved',
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  };
}

describe('FinanceAgent Money Precision & Validation', () => {
  it('converts decimal strings accurately to minor units without IEEE-754 float errors', () => {
    // Classic float trap: 19.99 * 100 === 1998.9999999999998
    expect(parseAmountToMinorUnits('19.99', 'INR')).toBe(1999);
    expect(parseAmountToMinorUnits('0.10', 'INR') + parseAmountToMinorUnits('0.20', 'INR')).toBe(30);
    expect(parseAmountToMinorUnits('250', 'INR')).toBe(25000);
    expect(parseAmountToMinorUnits('1500', 'JPY')).toBe(1500); // 0 decimals
    expect(parseAmountToMinorUnits('1.234', 'BHD')).toBe(1234); // 3 decimals

    expect(formatMinorUnits(1999, 'INR')).toBe('19.99');
    expect(formatMinorUnits(30, 'INR')).toBe('0.30');
    expect(formatMinorUnits(-505, 'USD')).toBe('-5.05');
    expect(formatMinorUnits(1500, 'JPY')).toBe('1500');
    expect(formatMinorUnits(1234, 'BHD')).toBe('1.234');
  });

  it('rejects negative, zero, malformed, excess-decimal amounts and invalid currencies', () => {
    expect(() => parseAmountToMinorUnits('0', 'INR')).toThrow();
    expect(() => parseAmountToMinorUnits('-50', 'INR')).toThrow();
    expect(() => parseAmountToMinorUnits('12.345', 'INR')).toThrow();
    expect(() => parseAmountToMinorUnits('12.5', 'JPY')).toThrow();
    expect(() => parseAmountToMinorUnits('1.2345', 'BHD')).toThrow();
    expect(() => parseAmountToMinorUnits('abc', 'INR')).toThrow();
    expect(() => assertValidCurrency('ZZZ')).toThrow();
    expect(() => assertValidCurrency('RUPEE')).toThrow();
  });
});

describe('Finance Tools: Calculations, Summaries, Budgets & Comparisons', () => {
  it('computes exact daily/weekly/monthly summaries and refuses to mix currencies', async () => {
    const repo = createMemoryFinanceRepo();
    const engine = buildEngine(repo);

    // INR salary + food + travel + USD expense (must NOT be mixed into INR totals)
    const txInputs = [
      {
        type: 'income',
        amount: '50000.00',
        currency: 'INR',
        category: 'salary',
        paymentMethod: 'bank_transfer',
        description: 'Monthly stipend',
        occurredAt: '2026-05-01T09:00:00+05:30',
        timezone: 'Asia/Kolkata',
      },
      {
        type: 'expense',
        amount: '250.10',
        currency: 'INR',
        category: 'food',
        paymentMethod: 'upi',
        description: 'Lunch',
        occurredAt: '2026-05-10T13:00:00+05:30',
        timezone: 'Asia/Kolkata',
      },
      {
        type: 'expense',
        amount: '149.20',
        currency: 'INR',
        category: 'food',
        paymentMethod: 'cash',
        description: 'Snacks',
        occurredAt: '2026-05-10T18:00:00+05:30',
        timezone: 'Asia/Kolkata',
      },
      {
        type: 'expense',
        amount: '600.70',
        currency: 'INR',
        category: 'travel',
        paymentMethod: 'card',
        description: 'Metro pass',
        occurredAt: '2026-05-09T10:00:00+05:30',
        timezone: 'Asia/Kolkata',
      },
      {
        type: 'expense',
        amount: '20.00',
        currency: 'USD',
        category: 'shopping',
        paymentMethod: 'card',
        description: 'Cloud tool',
        occurredAt: '2026-05-10T12:00:00Z',
        timezone: 'UTC',
      },
    ];

    for (const input of txInputs) {
      const rec = await engine.execute({
        toolId: 'finance.add_transaction',
        input,
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 0,
      });
      expect(rec.status).toBe('completed');
    }

    // Daily summary on 2026-05-10 (INR): 250.10 + 149.20 = 399.30, excludes 1 USD tx
    const daily = await engine.execute({
      toolId: 'finance.get_summary',
      input: {
        window: 'daily',
        currency: 'INR',
        referenceDate: '2026-05-10T12:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 1,
    });
    const dailySummary = (daily.output as { summary: Record<string, unknown> }).summary;
    expect(dailySummary.totalExpenseMinor).toBe(39930);
    expect(dailySummary.totalExpenseFormatted).toBe('399.30');
    expect(dailySummary.totalIncomeMinor).toBe(0);
    expect(dailySummary.netBalanceMinor).toBe(-39930);
    expect(dailySummary.excludedOtherCurrencies).toEqual({ USD: 1 });

    // Weekly summary (Mon 2026-05-04 .. Sun 2026-05-10): food 399.30 + travel 600.70 = 1000.00
    const weekly = await engine.execute({
      toolId: 'finance.get_summary',
      input: {
        window: 'weekly',
        currency: 'INR',
        referenceDate: '2026-05-10T12:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 2,
    });
    const weeklySummary = (weekly.output as { summary: Record<string, unknown> }).summary;
    expect(weeklySummary.totalExpenseMinor).toBe(100000);
    expect(weeklySummary.totalExpenseFormatted).toBe('1000.00');

    // Monthly summary (May 2026): income 50000.00, expense 1000.00, net 49000.00
    const monthly = await engine.execute({
      toolId: 'finance.get_summary',
      input: {
        window: 'monthly',
        currency: 'INR',
        referenceDate: '2026-05-15T12:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 3,
    });
    const monthlySummary = (monthly.output as {
      summary: {
        totalIncomeMinor: number;
        totalExpenseMinor: number;
        netBalanceMinor: number;
        categoryBreakdown: Array<{ category: string; amountMinor: number; sharePercent: number }>;
      };
    }).summary;
    expect(monthlySummary.totalIncomeMinor).toBe(5000000);
    expect(monthlySummary.totalExpenseMinor).toBe(100000);
    expect(monthlySummary.netBalanceMinor).toBe(4900000);
    expect(monthlySummary.categoryBreakdown).toEqual([
      expect.objectContaining({ category: 'travel', amountMinor: 60070, sharePercent: 60.07 }),
      expect.objectContaining({ category: 'food', amountMinor: 39930, sharePercent: 39.93 }),
    ]);
  });

  it('tracks budgets, detects overspending, and compares periods with null delta on zero baseline', async () => {
    const repo = createMemoryFinanceRepo();
    const engine = buildEngine(repo);

    // Seed April and May expenses
    await engine.execute({
      toolId: 'finance.add_transaction',
      input: {
        type: 'expense',
        amount: '300.00',
        currency: 'INR',
        category: 'food',
        occurredAt: '2026-04-12T10:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    await engine.execute({
      toolId: 'finance.add_transaction',
      input: {
        type: 'expense',
        amount: '450.00',
        currency: 'INR',
        category: 'food',
        occurredAt: '2026-05-12T10:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    await engine.execute({
      toolId: 'finance.add_transaction',
      input: {
        type: 'expense',
        amount: '150.00',
        currency: 'INR',
        category: 'education',
        occurredAt: '2026-05-14T10:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });

    // Budget creation requires approval
    const foodBudgetInput = {
      category: 'food',
      period: '2026-05',
      limit: '400.00',
      currency: 'INR',
    };
    await expect(
      engine.execute({
        toolId: 'finance.manage_budget',
        input: foodBudgetInput,
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_REQUIRED' });
    expect(repo.budgets.size).toBe(0);

    const approvedFoodBudget = await engine.execute({
      toolId: 'finance.manage_budget',
      input: foodBudgetInput,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
      executionId: 'exec-budget-1',
      approval: makeApproval(USER_A, 'finance.manage_budget', foodBudgetInput, {
        executionId: 'exec-budget-1',
      }),
    });
    expect(approvedFoodBudget.status).toBe('completed');

    // Overall budget (1000.00 INR)
    const overallBudgetInput = {
      category: 'overall',
      period: '2026-05',
      limit: '1000.00',
      currency: 'INR',
    };
    await engine.execute({
      toolId: 'finance.manage_budget',
      input: overallBudgetInput,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
      executionId: 'exec-budget-2',
      approval: makeApproval(USER_A, 'finance.manage_budget', overallBudgetInput, {
        executionId: 'exec-budget-2',
      }),
    });

    const statusRes = await engine.execute({
      toolId: 'finance.get_budget_status',
      input: { period: '2026-05', currency: 'INR' },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 1,
    });
    const statuses = (statusRes.output as {
      status: {
        statuses: Array<{
          category: string;
          spentMinor: number;
          remainingMinor: number;
          overspentMinor: number;
          isOverBudget: boolean;
          percentUsed: number;
        }>;
      };
    }).status.statuses;

    const food = statuses.find((s) => s.category === 'food')!;
    expect(food.spentMinor).toBe(45000);
    expect(food.remainingMinor).toBe(-5000);
    expect(food.overspentMinor).toBe(5000);
    expect(food.isOverBudget).toBe(true);
    expect(food.percentUsed).toBe(112.5);

    const overall = statuses.find((s) => s.category === 'overall')!;
    expect(overall.spentMinor).toBe(60000);
    expect(overall.remainingMinor).toBe(40000);
    expect(overall.isOverBudget).toBe(false);
    expect(overall.percentUsed).toBe(60);

    // Period comparison: April vs May
    const compareRes = await engine.execute({
      toolId: 'finance.compare_periods',
      input: {
        currency: 'INR',
        periodAFrom: '2026-04-01T00:00:00Z',
        periodATo: '2026-04-30T23:59:59Z',
        periodBFrom: '2026-05-01T00:00:00Z',
        periodBTo: '2026-05-31T23:59:59Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 2,
    });
    const cmp = (compareRes.output as {
      comparison: {
        deltas: { expenseDeltaMinor: number; expensePercentChange: number | null };
        categoryDeltas: Array<{ category: string; deltaMinor: number; percentChange: number | null }>;
      };
    }).comparison;
    expect(cmp.deltas.expenseDeltaMinor).toBe(30000);
    expect(cmp.deltas.expensePercentChange).toBe(100);
    const eduDelta = cmp.categoryDeltas.find((c) => c.category === 'education')!;
    expect(eduDelta.deltaMinor).toBe(15000);
    expect(eduDelta.percentChange).toBeNull(); // Baseline was 0
  });

  it('rejects invalid dates, reversed ranges, and both amount/amountMinor provided together', async () => {
    const repo = createMemoryFinanceRepo();
    const engine = buildEngine(repo);

    // Missing timezone offset
    await expect(
      engine.execute({
        toolId: 'finance.add_transaction',
        input: {
          type: 'expense',
          amount: '100',
          category: 'food',
          occurredAt: '2026-05-10 12:00:00',
        },
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_INPUT_INVALID' });

    // Both amount and amountMinor
    await expect(
      engine.execute({
        toolId: 'finance.add_transaction',
        input: {
          type: 'expense',
          amount: '100',
          amountMinor: 10000,
          category: 'food',
          occurredAt: '2026-05-10T12:00:00Z',
        },
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_INPUT_INVALID' });

    // Reversed compare range (runtime check inside execute -> returned failed record)
    const reversed = await engine.execute({
      toolId: 'finance.compare_periods',
      input: {
        currency: 'INR',
        periodAFrom: '2026-05-31T00:00:00Z',
        periodATo: '2026-05-01T00:00:00Z',
        periodBFrom: '2026-06-01T00:00:00Z',
        periodBTo: '2026-06-30T00:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    expect(reversed.status).toBe('failed');
    expect(reversed.errorCode).toBe('TOOL_INPUT_INVALID');
  });
});

describe('Finance Security: Ownership Isolation, Scopes & HITL Approval', () => {
  it('enforces cross-user isolation and fail-closed finance:read / finance:write scopes', async () => {
    const repo = createMemoryFinanceRepo();
    const engine = buildEngine(repo);

    // User A adds a transaction
    const created = await engine.execute({
      toolId: 'finance.add_transaction',
      input: {
        type: 'expense',
        amount: '750.00',
        category: 'education',
        description: 'User A textbook',
        occurredAt: '2026-05-10T10:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    const txId = (created.output as { transaction: { id: string } }).transaction.id;

    // Missing scopes fail closed
    await expect(
      engine.execute({
        toolId: 'finance.list_transactions',
        input: {},
        userId: USER_A,
        userRole: 'user',
        userScopes: undefined,
        taskId: TASK_ID,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_PERMISSION_DENIED' });

    // Read-only user cannot write
    await expect(
      engine.execute({
        toolId: 'finance.add_transaction',
        input: {
          type: 'expense',
          amount: '50',
          category: 'food',
          occurredAt: '2026-05-10T10:00:00Z',
        },
        userId: USER_A,
        userRole: 'user',
        userScopes: ['finance:read'],
        taskId: TASK_ID,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_PERMISSION_DENIED' });

    // User B cannot see, update, or delete User A's transaction
    const bList = await engine.execute({
      toolId: 'finance.list_transactions',
      input: {},
      userId: USER_B,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    expect((bList.output as { count: number }).count).toBe(0);

    const bUpdate = await engine.execute({
      toolId: 'finance.update_transaction',
      input: { transactionId: txId, amount: '1.00' },
      userId: USER_B,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    expect(bUpdate.status).toBe('failed');
    expect(bUpdate.errorCode).toBe('TOOL_EXECUTION_FAILED');

    const bDelete = await engine.execute({
      toolId: 'finance.delete_transaction',
      input: { transactionId: txId },
      userId: USER_B,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
      executionId: 'exec-b-del',
      approval: makeApproval(USER_B, 'finance.delete_transaction', { transactionId: txId }, {
        executionId: 'exec-b-del',
      }),
    });
    expect(bDelete.status).toBe('failed');
    expect(bDelete.errorCode).toBe('TOOL_EXECUTION_FAILED');
    expect(repo.transactions.has(txId)).toBe(true);
  });

  it('requires valid HITL approval for finance.delete_transaction and rejects missing/expired/mismatched approvals', async () => {
    const repo = createMemoryFinanceRepo();
    const engine = buildEngine(repo);

    const created = await engine.execute({
      toolId: 'finance.add_transaction',
      input: {
        type: 'expense',
        amount: '120.00',
        category: 'food',
        occurredAt: '2026-05-10T10:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    const txId = (created.output as { transaction: { id: string } }).transaction.id;
    const delInput = { transactionId: txId };

    // Missing approval
    await expect(
      engine.execute({
        toolId: 'finance.delete_transaction',
        input: delInput,
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_REQUIRED' });
    expect(repo.transactions.has(txId)).toBe(true);

    // Rejected approval
    await expect(
      engine.execute({
        toolId: 'finance.delete_transaction',
        input: delInput,
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 0,
        executionId: 'exec-rej',
        approval: makeApproval(USER_A, 'finance.delete_transaction', delInput, {
          executionId: 'exec-rej',
          status: 'rejected',
        }),
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });
    expect(repo.transactions.has(txId)).toBe(true);

    // Expired approval
    await expect(
      engine.execute({
        toolId: 'finance.delete_transaction',
        input: delInput,
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 0,
        executionId: 'exec-exp',
        approval: makeApproval(USER_A, 'finance.delete_transaction', delInput, {
          executionId: 'exec-exp',
          expiresAt: new Date(Date.now() - 1000),
        }),
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });
    expect(repo.transactions.has(txId)).toBe(true);

    // Mismatched inputHash
    await expect(
      engine.execute({
        toolId: 'finance.delete_transaction',
        input: delInput,
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 0,
        executionId: 'exec-mismatch',
        approval: makeApproval(USER_A, 'finance.delete_transaction', { transactionId: '507f1f77bcf86cd799449999' }, {
          executionId: 'exec-mismatch',
        }),
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });
    expect(repo.transactions.has(txId)).toBe(true);

    // Valid approval succeeds
    const ok = await engine.execute({
      toolId: 'finance.delete_transaction',
      input: delInput,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
      executionId: 'exec-valid-del',
      approval: makeApproval(USER_A, 'finance.delete_transaction', delInput, {
        executionId: 'exec-valid-del',
      }),
    });
    expect(ok.status).toBe('completed');
    expect(repo.transactions.has(txId)).toBe(false);
  });
});

describe('FinanceAgent Integration, Registry & Honest Failures', () => {
  it('registers all 5 specialist agents and all 8 finance tools in default registries', () => {
    const agentRegistry = createDefaultAgentRegistry();
    expect(agentRegistry.listRegisteredNames()).toEqual([
      'Research',
      'Development',
      'DataAnalysis',
      'Productivity',
      'Finance',
    ]);

    const dummySandboxConfig: SandboxConfig = {
      enabled: false,
      pythonImage: 'python:3.12-alpine',
      nodeImage: 'node:22-alpine',
      timeoutMs: 10_000,
      memoryMb: 256,
      cpus: 0.5,
      pidsLimit: 64,
      tmpfsMb: 64,
      networkMode: 'none',
      user: '65534:65534',
      maxOutputBytes: 65_536,
    };
    const toolRegistry = createDefaultToolRegistry(
      new DockerSandboxRunner({ config: dummySandboxConfig }),
    );
    for (const id of [
      'finance.add_transaction',
      'finance.list_transactions',
      'finance.update_transaction',
      'finance.delete_transaction',
      'finance.get_summary',
      'finance.manage_budget',
      'finance.get_budget_status',
      'finance.compare_periods',
    ]) {
      expect(toolRegistry.has(id)).toBe(true);
    }
  });

  it('asks for clarification without inventing amounts, dates, or payment methods', async () => {
    const repo = createMemoryFinanceRepo();
    const engine = buildEngine(repo);
    const agent = new FinanceAgent();

    const res = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'I bought lunch earlier',
      step: {
        stepIndex: 0,
        title: 'Log lunch expense',
        description: 'Record the user lunch purchase',
        agent: 'Finance',
        toolName: null,
        status: 'pending',
        requiresApproval: false,
        riskLevel: 'low',
        approvalReason: null,
        acceptanceCriteria: 'Finance action executed accurately without fabricated values',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: makeFakeLLM(() => ({
        action: 'needs_clarification',
        missingFields: ['amount', 'occurredAt'],
        question: 'How much did you spend on lunch, in which currency, and when did it occur?',
      })),
      toolExecutor: engine,
      remainingDurationMs: 15_000,
    });

    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('TOOL_INPUT_INVALID');
    expect(res.retryable).toBe(false);
    expect(res.output).toMatchObject({
      needsClarification: true,
      missingFields: ['amount', 'occurredAt'],
    });
    expect(repo.transactions.size).toBe(0);
  });

  it('handles natural-language entry, LLM failures, and MongoDB/repository failures honestly', async () => {
    const repo = createMemoryFinanceRepo();
    const engine = buildEngine(repo);
    const agent = new FinanceAgent();

    // Valid NL entry without paymentMethod -> stored as 'unspecified'
    const okRes = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'I spent ₹250 on food today.',
      step: {
        stepIndex: 0,
        title: 'Record food expense',
        description: 'Record ₹250 expense for food',
        agent: 'Finance',
        toolName: null,
        status: 'pending',
        requiresApproval: false,
        riskLevel: 'low',
        approvalReason: null,
        acceptanceCriteria: 'Finance action executed accurately without fabricated values',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: makeFakeLLM(() => ({
        action: 'add_transaction',
        type: 'expense',
        amount: '250.00',
        currency: 'INR',
        category: 'food',
        description: 'Food',
        occurredAt: '2026-05-10T12:00:00+05:30',
        timezone: 'Asia/Kolkata',
      })),
      toolExecutor: engine,
      remainingDurationMs: 15_000,
    });
    expect(okRes.success).toBe(true);
    const stored = Array.from(repo.transactions.values())[0];
    expect(stored.amountMinor).toBe(25000);
    expect(stored.currency).toBe('INR');
    expect(stored.paymentMethod).toBe('unspecified');

    // LLM failure
    const failingLlm: LLMProvider = {
      ...makeFakeLLM(() => ({})),
      async generateStructured() {
        throw new Error('Gemini API quota exceeded');
      },
    };
    const llmFailRes = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Show my spending',
      step: {
        stepIndex: 1,
        title: 'Get summary',
        description: 'Get monthly summary',
        agent: 'Finance',
        toolName: null,
        status: 'pending',
        requiresApproval: false,
        riskLevel: 'low',
        approvalReason: null,
        acceptanceCriteria: 'Finance action executed accurately without fabricated values',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: failingLlm,
      toolExecutor: engine,
      remainingDurationMs: 15_000,
    });
    expect(llmFailRes.success).toBe(false);
    expect(llmFailRes.error).toContain('Gemini API quota exceeded');

    // Repository / MongoDB failure
    const failingRepo: FinanceRepository = {
      ...repo,
      async createTransaction() {
        throw new Error('MongoNetworkError: connection closed');
      },
    };
    const failingEngine = buildEngine(failingRepo);
    const dbFailRes = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'I spent ₹100 on travel today.',
      step: {
        stepIndex: 2,
        title: 'Record travel expense',
        description: 'Record ₹100 travel',
        agent: 'Finance',
        toolName: null,
        status: 'pending',
        requiresApproval: false,
        riskLevel: 'low',
        approvalReason: null,
        acceptanceCriteria: 'Finance action executed accurately without fabricated values',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: makeFakeLLM(() => ({
        action: 'add_transaction',
        type: 'expense',
        amount: '100',
        currency: 'INR',
        category: 'travel',
        occurredAt: '2026-05-10T12:00:00+05:30',
      })),
      toolExecutor: failingEngine,
      remainingDurationMs: 15_000,
    });
    expect(dbFailRes.success).toBe(false);
    expect(dbFailRes.error).toContain('MongoNetworkError');
  });
});
