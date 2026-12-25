/**
 * Phase 4 verification tests: MongoDB persistence & restart-safe LangGraph checkpointing.
 *
 * Includes:
 *  - Unit checks (no DB required): threadId helpers and fail-closed MongoCheckpointer when disconnected.
 *  - Real MongoDB integration tests (requires reachable MongoDB at `MONGODB_TEST_URI` or
 *    `mongodb://127.0.0.1:27017/automate_ai_phase4_test`). Strictly drops ONLY databases whose
 *    name ends with `_test`. Logs `[NOT RUN — MONGODB UNAVAILABLE]` if unreachable.
 */
import net from 'node:net';
import { Command } from '@langchain/langgraph';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentRegistry } from '../agents/registry.js';
import { FinanceAgent } from '../agents/financeAgent.js';
import type { LLMProvider } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import {
  ApprovalRequestModel,
  BudgetModel,
  LangGraphCheckpointModel,
  LangGraphWriteModel,
  TaskModel,
  ToolExecutionModel,
  UserModel,
} from '../models/index.js';
import {
  MongoCheckpointer,
  MongoTaskPersistence,
  buildCheckpointThreadId,
  buildOrchestratorGraph,
  createInitialUsage,
  parseCheckpointThreadId,
} from '../orchestrator/index.js';
import { OrchestratorService } from '../orchestrator/orchestratorService.js';
import {
  MongoDatasetRepository,
  MongoFinanceRepository,
  MongoProductivityItemRepository,
  MongoProjectArtifactRepository,
  MongoToolExecutionPersistence,
  ToolExecutionEngine,
  ToolRegistry,
  computeInputHash,
  createDeleteTransactionTool,
} from '../tools/index.js';

const TEST_MONGO_URI =
  process.env.MONGODB_TEST_URI ?? 'mongodb://127.0.0.1:27017/automate_ai_phase4_test';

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

function makeFakeLLM(handler: (schemaName: string) => unknown): LLMProvider {
  return {
    getMetadata: () => ({
      provider: 'gemini',
      model: 'fake-phase4',
      configured: true,
      supportsStructuredOutput: true,
      supportsUsageMetadata: false,
    }),
    async generateText() {
      return {
        content: 'ok',
        provider: 'gemini',
        model: 'fake-phase4',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
    async generateStructured(req) {
      const raw = handler(req.schemaName);
      return {
        data: req.schema.parse(raw),
        rawContent: JSON.stringify(raw),
        provider: 'gemini',
        model: 'fake-phase4',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
  };
}

describe('Phase 4 — Checkpointer Identity & Fail-Closed Unit Tests', () => {
  it('builds and parses deterministic user-bound thread IDs safely', () => {
    const userId = '507f1f77bcf86cd799439011';
    const taskId = '507f1f77bcf86cd7994390aa';
    const tid = buildCheckpointThreadId(userId, taskId);
    expect(tid).toBe(`${userId}:${taskId}`);
    expect(parseCheckpointThreadId(tid)).toEqual({ userId, taskId });
    expect(parseCheckpointThreadId('invalid')).toBeNull();
    expect(parseCheckpointThreadId('a:b:c')).toBeNull();
    expect(() => buildCheckpointThreadId('', taskId)).toThrow();
  });

  it('fails closed when MongoDB is disconnected (never falls back to MemorySaver)', async () => {
    if (mongoose.connection.readyState === 1) {
      // Skip only if a shared connection is already open inside the same process
      return;
    }
    const cp = new MongoCheckpointer();
    await expect(
      cp.getTuple({ configurable: { thread_id: 'u1:t1' } }),
    ).rejects.toThrow(/unavailable/i);

    const svc = new OrchestratorService({
      llmProvider: makeFakeLLM(() => ({})),
    });
    await expect(
      svc.startTask({
        userId: '507f1f77bcf86cd799439011',
        objective: 'Should fail closed without MongoDB',
      }),
    ).rejects.toMatchObject({ statusCode: 503 });
  });
});

describe('Phase 4 — Real MongoDB CRUD, Checkpointing & Restart-Safe HITL Recovery', () => {
  let mongoAvailable = false;
  let userAId = '';
  let userBId = '';

  beforeAll(async () => {
    const reachable = await isMongoReachable(TEST_MONGO_URI);
    if (!reachable) {
      console.warn(
        `[NOT RUN — MONGODB UNAVAILABLE] Cannot reach ${TEST_MONGO_URI}. Start MongoDB (e.g. docker compose up -d) to execute live persistence tests.`,
      );
      return;
    }

    await mongoose.connect(TEST_MONGO_URI, {
      serverSelectionTimeoutMS: 5000,
      autoIndex: true,
    });
    const dbName = mongoose.connection.name;
    if (!dbName.endsWith('_test')) {
      await mongoose.disconnect();
      throw new Error(`Refusing to run destructive tests on non-test DB "${dbName}"`);
    }

    await mongoose.connection.dropDatabase();
    await Promise.all([
      UserModel.init(),
      BudgetModel.init(),
      ToolExecutionModel.init(),
      LangGraphCheckpointModel.init(),
      LangGraphWriteModel.init(),
    ]);
    mongoAvailable = true;

    const [a, b] = await Promise.all([
      UserModel.create({
        name: 'User A',
        email: 'phase4-a@example.com',
        passwordHash: 'hash-a',
      }),
      UserModel.create({
        name: 'User B',
        email: 'phase4-b@example.com',
        passwordHash: 'hash-b',
      }),
    ]);
    userAId = String(a._id);
    userBId = String(b._id);
  });

  afterAll(async () => {
    if (mongoAvailable && mongoose.connection.readyState === 1) {
      if (mongoose.connection.name.endsWith('_test')) {
        await mongoose.connection.dropDatabase();
      }
      await mongoose.disconnect();
    }
  });

  it('verifies real MongoDB CRUD, unique indexes, invalid IDs, minor-unit precision, and user isolation across all repositories', async () => {
    if (!mongoAvailable) return;

    // Duplicate email rejected by unique index
    await expect(
      UserModel.create({
        name: 'Dup A',
        email: 'phase4-a@example.com',
        passwordHash: 'hash-dup',
      }),
    ).rejects.toThrow();

    // ProjectArtifact CRUD + isolation
    const artRepo = new MongoProjectArtifactRepository();
    const taskForDocs = await TaskModel.create({
      userId: userAId,
      conversationId: new mongoose.Types.ObjectId(),
      objective: 'Test artifacts',
      status: 'running',
    });
    const savedArt = await artRepo.createNew({
      userId: userAId,
      taskId: String(taskForDocs._id),
      filename: 'hello.py',
      language: 'python',
      content: 'print(1)',
      sizeBytes: 8,
      contentHash: computeInputHash('print(1)'),
      verified: true,
    });
    expect(await artRepo.findById(userAId, savedArt.id)).not.toBeNull();
    expect(await artRepo.findById(userBId, savedArt.id)).toBeNull();
    expect(await artRepo.deleteById(userBId, savedArt.id)).toBe(false);
    expect(await artRepo.deleteById(userAId, savedArt.id)).toBe(true);

    // Dataset CRUD + isolation
    const dsRepo = new MongoDatasetRepository();
    const savedDs = await dsRepo.create({
      userId: userAId,
      name: 'sales.csv',
      format: 'csv',
      sizeBytes: 12,
      contentHash: computeInputHash('x,y\n1,2'),
      rowCount: 1,
      columns: ['x', 'y'],
      columnTypes: { x: 'number', y: 'number' },
      warnings: [],
      content: 'x,y\n1,2',
    });
    expect(await dsRepo.findById(userAId, savedDs.id)).not.toBeNull();
    expect(await dsRepo.findById(userBId, savedDs.id)).toBeNull();
    expect(await dsRepo.deleteById(userBId, savedDs.id)).toBe(false);
    expect(await dsRepo.deleteById(userAId, savedDs.id)).toBe(true);

    // ProductivityItem CRUD + isolation
    const prodRepo = new MongoProductivityItemRepository();
    const savedItem = await prodRepo.create({
      userId: userAId,
      type: 'task',
      title: 'Finish Phase 4',
      priority: 'high',
    });
    expect(await prodRepo.findById(userBId, savedItem.id)).toBeNull();
    const updatedItem = await prodRepo.updateById(userAId, savedItem.id, {
      status: 'completed',
    });
    expect(updatedItem?.status).toBe('completed');
    expect(await prodRepo.deleteById(userAId, savedItem.id)).toBe(true);

    // Finance Transaction & Budget CRUD + minor-unit precision + unique index + isolation
    const finRepo = new MongoFinanceRepository();
    const tx = await finRepo.createTransaction({
      userId: userAId,
      type: 'expense',
      amountMinor: 1999,
      currency: 'INR',
      category: 'food',
      paymentMethod: 'upi',
      description: 'Precision check',
      occurredAt: new Date('2026-05-10T12:00:00Z'),
      timezone: 'Asia/Kolkata',
    });
    expect(tx.amountMinor).toBe(1999);
    expect(await finRepo.findTransactionById(userBId, tx.id)).toBeNull();
    expect(await finRepo.deleteTransactionById(userBId, tx.id)).toBe(false);

    const b1 = await finRepo.upsertBudget({
      userId: userAId,
      category: 'food',
      period: '2026-05',
      limitMinor: 50000,
      currency: 'INR',
    });
    const b2 = await finRepo.upsertBudget({
      userId: userAId,
      category: 'food',
      period: '2026-05',
      limitMinor: 60000,
      currency: 'INR',
    });
    expect(b2.id).toBe(b1.id);
    expect(b2.limitMinor).toBe(60000);
    expect(await finRepo.listBudgets(userBId)).toHaveLength(0);
    expect(await finRepo.deleteTransactionById(userAId, tx.id)).toBe(true);
  });

  it('persists LangGraph checkpoints in MongoDB, isolates users, and resumes HITL approvals across simulated restart', async () => {
    if (!mongoAvailable) return;

    const finRepo = new MongoFinanceRepository();
    const tx = await finRepo.createTransaction({
      userId: userAId,
      type: 'expense',
      amountMinor: 25000,
      currency: 'INR',
      category: 'food',
      paymentMethod: 'unspecified',
      description: 'Delete me after restart',
      occurredAt: new Date('2026-05-10T12:00:00Z'),
      timezone: 'UTC',
    });

    const convId = new mongoose.Types.ObjectId();
    const taskDoc = await TaskModel.create({
      userId: userAId,
      conversationId: convId,
      objective: `Delete transaction ${tx.id}`,
      status: 'queued',
    });
    const taskId = String(taskDoc._id);
    const threadId = buildCheckpointThreadId(userAId, taskId);
    taskDoc.checkpointThreadId = threadId;
    await taskDoc.save();

    const makeGraphDeps = (txIdReturned: string) => {
      const toolRegistry = new ToolRegistry();
      toolRegistry.register(createDeleteTransactionTool({ repository: finRepo }));
      const toolEngine = new ToolExecutionEngine({
        registry: toolRegistry,
        persistence: new MongoToolExecutionPersistence(),
      });
      const agentRegistry = new AgentRegistry();
      agentRegistry.register(new FinanceAgent());
      const llm = makeFakeLLM((schemaName) => {
        if (schemaName === 'IntentDetectionResult') {
          return {
            intent: 'delete_transaction',
            primaryAgent: 'Finance',
            selectedAgents: ['Finance'],
            confidence: 0.99,
            reasoning: 'Delete tx',
            riskFlags: ['destructive_delete'],
          };
        }
        if (schemaName === 'TaskPlanResult') {
          return {
            summary: 'Delete tx',
            steps: [
              {
                title: 'Delete tx',
                description: 'Delete user transaction',
                agent: 'Finance',
                toolName: null,
                requiresApproval: true,
                riskLevel: 'high',
                acceptanceCriteria: 'Deleted only after approval',
              },
            ],
          };
        }
        if (schemaName === 'FinanceAction') {
          return { action: 'delete_transaction', transactionId: txIdReturned };
        }
        throw new Error(`Unexpected schema: ${schemaName}`);
      });

      return {
        llmProvider: llm,
        agentRegistry,
        toolRegistry,
        toolExecutionEngine: toolEngine,
        persistence: new MongoTaskPersistence(),
        checkpointer: new MongoCheckpointer(),
        eventSink: {
          emitTaskCreated: vi.fn(),
          emitTaskPlan: vi.fn(),
          emitStepStarted: vi.fn(),
          emitStepCompleted: vi.fn(),
          emitStepFailed: vi.fn(),
          emitApprovalRequested: vi.fn(),
          emitApprovalResolved: vi.fn(),
          emitTaskCompleted: vi.fn(),
          emitTaskFailed: vi.fn(),
        },
        verifyWithLlm: false,
      };
    };

    // === PROCESS #1: start task -> pause at approval_gate -> checkpoint persisted in MongoDB ===
    const graph1 = buildOrchestratorGraph(makeGraphDeps(tx.id));
    await graph1.invoke(
      {
        taskId,
        userId: userAId,
        userRole: 'user',
        userScopes: ['tools:read', 'finance:read', 'finance:write'],
        requireApprovalForMediumRisk: false,
        defaultCurrency: 'INR',
        conversationId: String(convId),
        objective: `Delete transaction ${tx.id}`,
        preferredAgent: 'Finance',
        budget: {
          maxSteps: 4,
          maxRetriesPerStep: 1,
          maxLlmCalls: 10,
          maxTokens: 10_000,
          maxDurationMs: 30_000,
        },
        usage: createInitialUsage(),
        startedAtMs: Date.now(),
        status: 'queued',
        intentResult: null,
        planSummary: null,
        plan: [],
        currentStepIndex: null,
        stepAttempts: {},
        observations: [],
        pendingApproval: null,
        pendingApprovalRequest: null,
        approvalDecisions: [],
        lastFailureDiagnosis: null,
        lastError: null,
        lastErrorCode: null,
        lastErrorRetryable: false,
        verification: null,
        finalAnswer: null,
        error: null,
        iterationCount: 0,
        maxGraphIterations: 25,
        nextRoute: 'detect_intent',
      },
      {
        configurable: { thread_id: threadId, userId: userAId, taskId },
      },
    );

    // Transaction still exists; checkpoint and approval durably persisted
    expect(await finRepo.findTransactionById(userAId, tx.id)).not.toBeNull();
    const cpCount = await LangGraphCheckpointModel.countDocuments({ threadId, userId: userAId });
    expect(cpCount).toBeGreaterThan(0);
    const writeCount = await LangGraphWriteModel.countDocuments({ threadId, ownerUserId: userAId });
    expect(writeCount).toBeGreaterThan(0);

    const approvalDoc = await ApprovalRequestModel.findOne({ taskId, userId: userAId });
    expect(approvalDoc).not.toBeNull();
    expect(approvalDoc!.toolId).toBe('finance.delete_transaction');
    expect(approvalDoc!.inputHash).toBe(computeInputHash({ transactionId: tx.id }));

    // === SIMULATED SERVER RESTART: brand-new MongoCheckpointer & compiled graph ===
    const freshCheckpointer = new MongoCheckpointer();
    // Cross-user access to checkpoint MUST fail/return undefined
    await expect(
      freshCheckpointer.getTuple({
        configurable: { thread_id: threadId, userId: userBId, taskId },
      }),
    ).rejects.toThrow(/ownership mismatch/i);

    const graph2 = buildOrchestratorGraph({
      ...makeGraphDeps(tx.id),
      checkpointer: freshCheckpointer,
    });
    const restored = await graph2.getState({
      configurable: { thread_id: threadId, userId: userAId, taskId },
    });
    expect(restored?.next?.length).toBeGreaterThan(0);

    // Resume via OrchestratorService with atomic approval transition
    const svc = new OrchestratorService({
      ...makeGraphDeps(tx.id),
      checkpointer: freshCheckpointer,
    });
    await svc.submitApprovalDecision({
      userId: userAId,
      approvalId: String(approvalDoc!._id),
      decision: 'approved',
    });

    // Duplicate approval submission MUST fail with 409 Conflict
    await expect(
      svc.submitApprovalDecision({
        userId: userAId,
        approvalId: String(approvalDoc!._id),
        decision: 'approved',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    await svc.drainActiveTasks(10_000);

    const updatedTask = await TaskModel.findById(taskId);
    expect(updatedTask!.status).toBe('completed');
    expect(await finRepo.findTransactionById(userAId, tx.id)).toBeNull();

    // Verify completed task cannot be resumed again
    await expect(
      svc.submitApprovalDecision({
        userId: userAId,
        approvalId: String(approvalDoc!._id),
        decision: 'approved',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // Cross-user cleanup MUST NOT delete User A's checkpoints
    await freshCheckpointer.deleteOwnedThread(threadId, userBId);
    expect(await LangGraphCheckpointModel.countDocuments({ threadId, userId: userAId })).toBeGreaterThan(0);

    // Reject path across restart
    const tx2 = await finRepo.createTransaction({
      userId: userAId,
      type: 'expense',
      amountMinor: 1000,
      currency: 'INR',
      category: 'food',
      paymentMethod: 'cash',
      description: 'Keep me on reject',
      occurredAt: new Date('2026-05-10T12:00:00Z'),
      timezone: 'UTC',
    });
    const task2 = await TaskModel.create({
      userId: userAId,
      conversationId: convId,
      objective: `Delete ${tx2.id}`,
      status: 'queued',
    });
    const tid2 = buildCheckpointThreadId(userAId, String(task2._id));
    task2.checkpointThreadId = tid2;
    await task2.save();

    const gRej1 = buildOrchestratorGraph(makeGraphDeps(tx2.id));
    await gRej1.invoke(
      {
        taskId: String(task2._id),
        userId: userAId,
        userRole: 'user',
        userScopes: ['tools:read', 'finance:read', 'finance:write'],
        requireApprovalForMediumRisk: false,
        defaultCurrency: 'INR',
        conversationId: String(convId),
        objective: `Delete ${tx2.id}`,
        preferredAgent: 'Finance',
        budget: {
          maxSteps: 4,
          maxRetriesPerStep: 1,
          maxLlmCalls: 10,
          maxTokens: 10_000,
          maxDurationMs: 30_000,
        },
        usage: createInitialUsage(),
        startedAtMs: Date.now(),
        status: 'queued',
        intentResult: null,
        planSummary: null,
        plan: [],
        currentStepIndex: null,
        stepAttempts: {},
        observations: [],
        pendingApproval: null,
        pendingApprovalRequest: null,
        approvalDecisions: [],
        lastFailureDiagnosis: null,
        lastError: null,
        lastErrorCode: null,
        lastErrorRetryable: false,
        verification: null,
        finalAnswer: null,
        error: null,
        iterationCount: 0,
        maxGraphIterations: 25,
        nextRoute: 'detect_intent',
      },
      {
        configurable: { thread_id: tid2, userId: userAId, taskId: String(task2._id) },
      },
    );
    const rejAppr = await ApprovalRequestModel.findOne({ taskId: task2._id, userId: userAId });
    const gRej2 = buildOrchestratorGraph({
      ...makeGraphDeps(tx2.id),
      checkpointer: new MongoCheckpointer(),
    });
    const rejResult = await gRej2.invoke(
      new Command({
        resume: {
          approvalId: String(rejAppr!._id),
          stepIndex: rejAppr!.stepIndex,
          toolId: rejAppr!.toolId,
          executionId: rejAppr!.executionId,
          inputHash: rejAppr!.inputHash,
          decision: 'rejected',
          note: 'No',
        },
      }),
      {
        configurable: { thread_id: tid2, userId: userAId, taskId: String(task2._id) },
      },
    );
    expect(rejResult.status).toBe('failed');
    expect(await finRepo.findTransactionById(userAId, tx2.id)).not.toBeNull();
  }, 30_000);

  it('prevents concurrent duplicate approval submissions and blocks resuming cancelled tasks', async () => {
    if (!mongoAvailable) return;

    const finRepo = new MongoFinanceRepository();
    const tx = await finRepo.createTransaction({
      userId: userAId,
      type: 'expense',
      amountMinor: 5000,
      currency: 'INR',
      category: 'food',
      paymentMethod: 'cash',
      description: 'Concurrent approval guard',
      occurredAt: new Date('2026-05-11T12:00:00Z'),
      timezone: 'UTC',
    });

    const convId = new mongoose.Types.ObjectId();
    const taskDoc = await TaskModel.create({
      userId: userAId,
      conversationId: convId,
      objective: `Delete concurrent ${tx.id}`,
      status: 'queued',
    });
    const taskId = String(taskDoc._id);
    const tid = buildCheckpointThreadId(userAId, taskId);
    taskDoc.checkpointThreadId = tid;
    await taskDoc.save();

    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDeleteTransactionTool({ repository: finRepo }));
    const toolEngine = new ToolExecutionEngine({
      registry: toolRegistry,
      persistence: new MongoToolExecutionPersistence(),
    });
    const agentRegistry = new AgentRegistry();
    agentRegistry.register(new FinanceAgent());
    const llm = makeFakeLLM((schemaName) => {
      if (schemaName === 'IntentDetectionResult') {
        return {
          intent: 'delete_transaction',
          primaryAgent: 'Finance',
          selectedAgents: ['Finance'],
          confidence: 0.99,
          reasoning: 'Delete tx',
          riskFlags: ['destructive_delete'],
        };
      }
      if (schemaName === 'TaskPlanResult') {
        return {
          summary: 'Delete tx',
          steps: [
            {
              title: 'Delete tx',
              description: 'Delete user transaction',
              agent: 'Finance',
              toolName: null,
              requiresApproval: true,
              riskLevel: 'high',
              acceptanceCriteria: 'Deleted only after approval',
            },
          ],
        };
      }
      if (schemaName === 'FinanceAction') {
        return { action: 'delete_transaction', transactionId: tx.id };
      }
      throw new Error(`Unexpected schema: ${schemaName}`);
    });

    const sharedDeps = {
      llmProvider: llm,
      agentRegistry,
      toolRegistry,
      toolExecutionEngine: toolEngine,
      persistence: new MongoTaskPersistence(),
      checkpointer: new MongoCheckpointer(),
      eventSink: {
        emitTaskCreated: vi.fn(),
        emitTaskPlan: vi.fn(),
        emitStepStarted: vi.fn(),
        emitStepCompleted: vi.fn(),
        emitStepFailed: vi.fn(),
        emitApprovalRequested: vi.fn(),
        emitApprovalResolved: vi.fn(),
        emitTaskCompleted: vi.fn(),
        emitTaskFailed: vi.fn(),
      },
      verifyWithLlm: false,
    };

    const g = buildOrchestratorGraph(sharedDeps);
    const gRes = await g.invoke(
      {
        taskId,
        userId: userAId,
        userRole: 'user',
        userScopes: ['tools:read', 'finance:read', 'finance:write'],
        requireApprovalForMediumRisk: false,
        defaultCurrency: 'INR',
        conversationId: String(convId),
        objective: `Delete concurrent ${tx.id}`,
        preferredAgent: 'Finance',
        budget: {
          maxSteps: 4,
          maxRetriesPerStep: 1,
          maxLlmCalls: 10,
          maxTokens: 10_000,
          maxDurationMs: 30_000,
        },
        usage: createInitialUsage(),
        startedAtMs: Date.now(),
        status: 'queued',
        intentResult: null,
        planSummary: null,
        plan: [],
        currentStepIndex: null,
        stepAttempts: {},
        observations: [],
        pendingApproval: null,
        pendingApprovalRequest: null,
        approvalDecisions: [],
        lastFailureDiagnosis: null,
        lastError: null,
        lastErrorCode: null,
        lastErrorRetryable: false,
        verification: null,
        finalAnswer: null,
        error: null,
        iterationCount: 0,
        maxGraphIterations: 25,
        nextRoute: 'detect_intent',
      },
      {
        configurable: { thread_id: tid, userId: userAId, taskId },
      },
    );

    const approvalDoc = await ApprovalRequestModel.findOne({ taskId, userId: userAId });
    expect(
      approvalDoc,
      JSON.stringify({
        status: gRes.status,
        error: gRes.error,
        lastError: gRes.lastError,
        lastErrorCode: gRes.lastErrorCode,
        pendingApproval: gRes.pendingApproval,
      }),
    ).not.toBeNull();

    const svc = new OrchestratorService(sharedDeps);

    // Fire two identical approval decisions simultaneously — exactly one may win
    const results = await Promise.allSettled([
      svc.submitApprovalDecision({
        userId: userAId,
        approvalId: String(approvalDoc!._id),
        decision: 'approved',
      }),
      svc.submitApprovalDecision({
        userId: userAId,
        approvalId: String(approvalDoc!._id),
        decision: 'approved',
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      statusCode: 409,
    });
    await svc.drainActiveTasks(10_000);
    expect(await finRepo.findTransactionById(userAId, tx.id)).toBeNull();

    // Cancelled task with a pending approval MUST NOT resume
    const cancelledTask = await TaskModel.create({
      userId: userAId,
      conversationId: convId,
      objective: 'Already cancelled task',
      status: 'cancelled',
      checkpointThreadId: buildCheckpointThreadId(userAId, new mongoose.Types.ObjectId().toHexString()),
    });
    const cancelledApproval = await ApprovalRequestModel.create({
      taskId: cancelledTask._id,
      userId: userAId,
      stepIndex: 0,
      actionType: 'finance.delete_transaction',
      toolId: 'finance.delete_transaction',
      executionId: `exec-canc-${Date.now()}`,
      inputHash: computeInputHash({ transactionId: tx.id }),
      riskLevel: 'high',
      summary: 'Cancelled task approval',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000),
    });
    await expect(
      svc.submitApprovalDecision({
        userId: userAId,
        approvalId: String(cancelledApproval._id),
        decision: 'approved',
      }),
    ).rejects.toMatchObject({ statusCode: 409 });
  }, 30_000);
});
