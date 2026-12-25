/**
 * Phase 5 verification tests: User.preferences.defaultCurrency & PATCH /api/auth/preferences.
 *
 * - Unit tests verify FinanceAgent propagates context.defaultCurrency (USD/EUR/default INR)
 *   and preserves explicit currencies (GBP) without silent conversion.
 * - Live MongoDB + HTTP tests verify default 'INR', uppercase normalization, validation of
 *   invalid codes, PATCH /api/auth/preferences, GET /api/auth/me, and /api/finance default
 *   currency resolution against `automate_ai_phase5_test` (dropped after tests).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FinanceAgent } from '../agents/financeAgent.js';
import { createApp } from '../app.js';
import type { LLMProvider } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import { UserModel } from '../models/index.js';
import {
  ToolExecutionEngine,
  ToolRegistry,
  createAddTransactionTool,
  createManageBudgetTool,
  type FinanceRepository,
  type ToolExecutionPersistence,
  type ToolExecutionRecord,
  type TransactionRecord,
} from '../tools/index.js';
import { signAccessToken } from '../utils/jwt.js';

const TEST_MONGO_URI =
  process.env.MONGODB_TEST_URI ?? 'mongodb://127.0.0.1:27017/automate_ai_phase5_test';

function isMongoReachable(uri: string, timeoutMs = 1500): Promise<boolean> {
  let host = '127.0.0.1';
  let port = 27017;
  try {
    const parsed = new URL(uri);
    host = parsed.hostname || host;
    port = parsed.port ? Number(parsed.port) : 27017;
  } catch {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: timeoutMs }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function makeFakeLLM(payload: unknown): LLMProvider {
  return {
    getMetadata: () => ({
      provider: 'gemini',
      model: 'fake-phase5',
      configured: true,
      supportsStructuredOutput: true,
      supportsUsageMetadata: false,
    }),
    async generateText() {
      return {
        content: 'ok',
        provider: 'gemini',
        model: 'fake-phase5',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
    async generateStructured(req) {
      return {
        data: req.schema.parse(payload),
        rawContent: JSON.stringify(payload),
        provider: 'gemini',
        model: 'fake-phase5',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
  };
}

function createMemoryToolPersistence(): ToolExecutionPersistence {
  const store = new Map<string, ToolExecutionRecord>();
  return {
    async findByIdempotencyKey(key, userId) {
      for (const r of store.values()) {
        if (r.idempotencyKey === key && r.userId === userId) return { ...r };
      }
      return null;
    },
    async findByExecutionId(id, userId) {
      const r = store.get(id);
      return r && r.userId === userId ? { ...r } : null;
    },
    async save(record) {
      store.set(record.executionId, { ...record });
      return { ...record };
    },
  };
}

describe('Phase 5 — FinanceAgent defaultCurrency Propagation (Unit Tests)', () => {
  const makeHarness = () => {
    const saved: TransactionRecord[] = [];
    const repo: FinanceRepository = {
      async createTransaction(data) {
        const rec: TransactionRecord = {
          id: `507f1f77bcf86cd79944000${saved.length + 1}`,
          userId: data.userId,
          type: data.type,
          amountMinor: data.amountMinor,
          currency: data.currency,
          category: data.category,
          paymentMethod: data.paymentMethod,
          description: data.description ?? '',
          occurredAt: data.occurredAt.toISOString(),
          timezone: data.timezone,
          tags: data.tags ?? [],
        };
        saved.push(rec);
        return rec;
      },
      async findTransactionById() {
        return null;
      },
      async listTransactions() {
        return saved;
      },
      async updateTransactionById() {
        return null;
      },
      async deleteTransactionById() {
        return false;
      },
      async upsertBudget() {
        throw new Error('unused');
      },
      async listBudgets() {
        return [];
      },
    };
    const registry = new ToolRegistry();
    registry.register(createAddTransactionTool({ repository: repo }));
    registry.register(createManageBudgetTool({ repository: repo }));
    const engine = new ToolExecutionEngine({
      registry,
      persistence: createMemoryToolPersistence(),
    });
    return { saved, engine };
  };

  it('uses context.defaultCurrency when omitted, preserves explicit currency without conversion, and defaults to INR when missing', async () => {
    const { saved, engine } = makeHarness();
    const agent = new FinanceAgent();
    const baseStep = (stepIndex: number) => ({
      stepIndex,
      title: 'Record expense',
      description: 'Add expense',
      agent: 'Finance' as const,
      toolName: null,
      requiresApproval: false,
      riskLevel: 'low' as const,
      approvalReason: null,
      acceptanceCriteria: 'Saved with correct currency',
      status: 'pending' as const,
    });

    // 1. User prefers USD, omits currency -> saved as USD
    const usdRes = await agent.executeStep({
      taskId: '507f1f77bcf86cd7994390aa',
      userId: '507f1f77bcf86cd799439011',
      userRole: 'user',
      userScopes: ['finance:read', 'finance:write'],
      defaultCurrency: 'USD',
      objective: 'Spent 12.50 on lunch',
      step: baseStep(0),
      attempt: 1,
      previousObservations: [],
      llmProvider: makeFakeLLM({
        action: 'add_transaction',
        type: 'expense',
        amount: '12.50',
        category: 'food',
        occurredAt: '2026-05-10T12:00:00Z',
      }),
      toolExecutor: engine,
      remainingDurationMs: 10_000,
    });
    expect(usdRes.success).toBe(true);
    expect(saved[0].currency).toBe('USD');
    expect(saved[0].amountMinor).toBe(1250);

    // 2. User prefers USD, explicitly states GBP -> stored as GBP (no silent conversion)
    const gbpRes = await agent.executeStep({
      taskId: '507f1f77bcf86cd7994390aa',
      userId: '507f1f77bcf86cd799439011',
      userRole: 'user',
      userScopes: ['finance:read', 'finance:write'],
      defaultCurrency: 'USD',
      objective: 'Spent £20 on book',
      step: baseStep(1),
      attempt: 1,
      previousObservations: [],
      llmProvider: makeFakeLLM({
        action: 'add_transaction',
        type: 'expense',
        amount: '20.00',
        currency: 'GBP',
        category: 'education',
        occurredAt: '2026-05-10T13:00:00Z',
      }),
      toolExecutor: engine,
      remainingDurationMs: 10_000,
    });
    expect(gbpRes.success).toBe(true);
    expect(saved[1].currency).toBe('GBP');
    expect(saved[1].amountMinor).toBe(2000);

    // 3. Missing preference -> defaults to INR
    const inrRes = await agent.executeStep({
      taskId: '507f1f77bcf86cd7994390aa',
      userId: '507f1f77bcf86cd799439011',
      userRole: 'user',
      userScopes: ['finance:read', 'finance:write'],
      objective: 'Spent 250 on food',
      step: baseStep(2),
      attempt: 1,
      previousObservations: [],
      llmProvider: makeFakeLLM({
        action: 'add_transaction',
        type: 'expense',
        amount: '250.00',
        category: 'food',
        occurredAt: '2026-05-10T14:00:00Z',
      }),
      toolExecutor: engine,
      remainingDurationMs: 10_000,
    });
    expect(inrRes.success).toBe(true);
    expect(saved[2].currency).toBe('INR');
    expect(saved[2].amountMinor).toBe(25000);
  });
});

describe('Phase 5 — PATCH /api/auth/preferences & Finance Route Default Currency (Live MongoDB)', () => {
  let mongoAvailable = false;
  let server: Server | null = null;
  let baseUrl = '';
  let userId = '';
  let token = '';

  beforeAll(async () => {
    const reachable = await isMongoReachable(TEST_MONGO_URI);
    if (!reachable) {
      console.warn(
        `[NOT RUN — MONGODB UNAVAILABLE] Cannot reach ${TEST_MONGO_URI} for Phase 5 live tests.`,
      );
      return;
    }

    await mongoose.connect(TEST_MONGO_URI, {
      serverSelectionTimeoutMS: 5000,
      autoIndex: true,
    });
    if (!mongoose.connection.name.endsWith('_test')) {
      await mongoose.disconnect();
      throw new Error('Refusing to run tests on non-test database');
    }
    await mongoose.connection.dropDatabase();
    mongoAvailable = true;

    const user = await UserModel.create({
      name: 'Prefs User',
      email: 'phase5@example.com',
      passwordHash: 'hash',
    });
    userId = String(user._id);
    token = signAccessToken({
      sub: userId,
      email: 'phase5@example.com',
      name: 'Prefs User',
      role: 'user',
      scopes: ['tools:read', 'finance:read', 'finance:write'],
    });

    server = createServer(createApp());
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server!.close((err) => (err ? reject(err) : resolve())),
      );
    }
    if (mongoAvailable && mongoose.connection.readyState === 1) {
      if (mongoose.connection.name.endsWith('_test')) {
        await mongoose.connection.dropDatabase();
      }
      await mongoose.disconnect();
    }
  });

  const authHeaders = () => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  it('defaults to INR, validates currency codes, persists preferences, and applies them on /api/finance', async () => {
    if (!mongoAvailable) return;

    // 1. Default currency is INR on new user
    const me1 = await fetch(`${baseUrl}/api/auth/me`, { headers: authHeaders() });
    expect(me1.status).toBe(200);
    const me1Json = (await me1.json()) as {
      user: { preferences: { defaultCurrency: string; requireApprovalForMediumRisk: boolean } };
    };
    expect(me1Json.user.preferences.defaultCurrency).toBe('INR');

    // 2. Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultCurrency: 'USD' }),
    });
    expect(unauth.status).toBe(401);

    // 3. Invalid currency codes & empty body -> 400
    for (const badBody of [
      {},
      { defaultCurrency: 'ZZZ' },
      { defaultCurrency: 'RUPEE' },
      { defaultCurrency: '12' },
    ]) {
      const badRes = await fetch(`${baseUrl}/api/auth/preferences`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify(badBody),
      });
      expect(badRes.status).toBe(400);
    }

    // 4. Lowercase 'eur' normalized to 'EUR' & persisted
    const patchRes = await fetch(`${baseUrl}/api/auth/preferences`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({
        defaultCurrency: 'eur',
        requireApprovalForMediumRisk: true,
        defaultAgent: 'Finance',
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      user: {
        preferences: {
          defaultCurrency: string;
          requireApprovalForMediumRisk: boolean;
          defaultAgent: string;
        };
      };
    };
    expect(patchJson.user.preferences).toMatchObject({
      defaultCurrency: 'EUR',
      requireApprovalForMediumRisk: true,
      defaultAgent: 'Finance',
    });

    // 5. POST /api/finance/transactions omitting currency inherits EUR
    const txRes = await fetch(`${baseUrl}/api/finance/transactions`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        type: 'expense',
        amount: '15.50',
        category: 'food',
        occurredAt: '2026-05-10T12:00:00Z',
      }),
    });
    expect(txRes.status).toBe(201);
    const txJson = (await txRes.json()) as {
      transaction: { currency: string; amountMinor: number };
    };
    expect(txJson.transaction.currency).toBe('EUR');
    expect(txJson.transaction.amountMinor).toBe(1550);

    // 6. PUT /api/finance/budgets omitting currency inherits EUR
    const bRes = await fetch(`${baseUrl}/api/finance/budgets`, {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({
        category: 'food',
        period: '2026-05',
        limit: '200.00',
      }),
    });
    expect(bRes.status).toBe(200);
    const bJson = (await bRes.json()) as { budget: { currency: string; limitMinor: number } };
    expect(bJson.budget.currency).toBe('EUR');
    expect(bJson.budget.limitMinor).toBe(20000);
  });
});
