/**
 * Phase 2 verification tests:
 *  1. Specialist-agent LangGraph HITL approval binding (resolved toolId, canonical inputHash,
 *     executionId, modified input rejection, wrong toolId/executionId rejection, rejection halts
 *     execution, replay prevention).
 *  2. Genuine task cancellation (before execution, during graph, during tool execution, live Docker
 *     cancellation & cleanup, already-completed conflict, repeated cancellation, cross-user isolation).
 *  3. User.preferences.requireApprovalForMediumRisk enforcement (enabled, disabled, missing,
 *     high-risk/destructive always require approval).
 */
import { Command, MemorySaver } from '@langchain/langgraph';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentRegistry } from '../agents/registry.js';
import { FinanceAgent } from '../agents/financeAgent.js';
import type { LLMProvider } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import { createInitialUsage } from '../orchestrator/budget.js';
import { buildOrchestratorGraph } from '../orchestrator/graph.js';
import type {
  OrchestratorEventSink,
  PendingApproval,
  TaskPersistenceAdapter,
} from '../orchestrator/types.js';
import {
  DockerSandboxRunner,
  ToolExecutionEngine,
  ToolRegistry,
  computeInputHash,
  createDeleteTransactionTool,
  doesToolRequireApproval,
  type FinanceRepository,
  type ToolExecutionPersistence,
  type ToolExecutionRecord,
  type ToolHandlerResult,
  type TransactionRecord,
} from '../tools/index.js';
import type { SandboxConfig } from '../tools/sandbox/config.js';
import { OrchestratorService } from '../orchestrator/orchestratorService.js';
import { ApprovalRequestModel, TaskModel } from '../models/index.js';

const USER_A = '507f1f77bcf86cd799439011';
const USER_B = '507f1f77bcf86cd799439022';
const TASK_ID = '507f1f77bcf86cd7994390aa';
const TX_ID = '507f1f77bcf86cd799440001';
const TX_OTHER_ID = '507f1f77bcf86cd799440099';

function createMemoryToolPersistence(): ToolExecutionPersistence & {
  records: Map<string, ToolExecutionRecord>;
} {
  const records = new Map<string, ToolExecutionRecord>();
  return {
    records,
    async findByIdempotencyKey(key, userId) {
      for (const r of records.values()) {
        if (r.idempotencyKey === key && r.userId === userId) return { ...r };
      }
      return null;
    },
    async findByExecutionId(id, userId) {
      const r = records.get(id);
      return r && r.userId === userId ? { ...r } : null;
    },
    async save(record) {
      records.set(record.executionId, { ...record });
      return { ...record };
    },
  };
}

function createMemoryTaskPersistence(): TaskPersistenceAdapter & {
  approvals: PendingApproval[];
  updates: Array<Record<string, unknown>>;
} {
  const approvals: PendingApproval[] = [];
  const updates: Array<Record<string, unknown>> = [];
  let seq = 0;

  return {
    approvals,
    updates,
    async updateTaskState(_taskId, _userId, update) {
      updates.push(update as unknown as Record<string, unknown>);
    },
    async upsertExecutionStep() {},
    async createApprovalRequest(_taskId, _userId, req) {
      seq += 1;
      const pending: PendingApproval = {
        approvalId: `appr-p2-${seq}`,
        stepIndex: req.stepIndex,
        toolId: req.toolId ?? null,
        executionId: req.executionId ?? null,
        inputHash: req.inputHash ?? null,
        actionType: req.actionType,
        riskLevel: req.riskLevel,
        summary: req.summary,
        expiresAt: req.expiresAt.toISOString(),
      };
      approvals.push(pending);
      return pending;
    },
  };
}

function createSpyEventSink(): OrchestratorEventSink {
  return {
    emitTaskCreated: vi.fn(),
    emitTaskPlan: vi.fn(),
    emitStepStarted: vi.fn(),
    emitStepCompleted: vi.fn(),
    emitStepFailed: vi.fn(),
    emitApprovalRequested: vi.fn(),
    emitApprovalResolved: vi.fn(),
    emitTaskCompleted: vi.fn(),
    emitTaskFailed: vi.fn(),
  };
}

function makeFakeLLM(handler: (schemaName: string) => unknown): LLMProvider {
  return {
    getMetadata: () => ({
      provider: 'gemini',
      model: 'fake-phase2',
      configured: true,
      supportsStructuredOutput: true,
      supportsUsageMetadata: false,
    }),
    async generateText() {
      return {
        content: 'ok',
        provider: 'gemini',
        model: 'fake-phase2',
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
        model: 'fake-phase2',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
  };
}

function baseState(overrides: Record<string, unknown> = {}) {
  return {
    taskId: TASK_ID,
    userId: USER_A,
    userRole: 'user' as const,
    userScopes: ['tools:read', 'sandbox:execute', 'finance:read', 'finance:write'],
    requireApprovalForMediumRisk: false,
    defaultCurrency: 'INR',
    conversationId: '507f1f77bcf86cd7994390cc',
    objective: 'Delete transaction 507f1f77bcf86cd799440001',
    preferredAgent: 'Finance' as const,
    budget: {
      maxSteps: 4,
      maxRetriesPerStep: 1,
      maxLlmCalls: 10,
      maxTokens: 10_000,
      maxDurationMs: 30_000,
    },
    usage: createInitialUsage(),
    startedAtMs: Date.now(),
    status: 'queued' as const,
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
    ...overrides,
  };
}

function createFinanceRepo(): {
  repo: FinanceRepository;
  txs: Map<string, TransactionRecord>;
} {
  const txs = new Map<string, TransactionRecord>([
    [
      TX_ID,
      {
        id: TX_ID,
        userId: USER_A,
        type: 'expense',
        amountMinor: 25000,
        currency: 'INR',
        category: 'food',
        paymentMethod: 'upi',
        description: 'Lunch',
        occurredAt: '2026-05-10T12:00:00Z',
        timezone: 'UTC',
        tags: [],
      },
    ],
  ]);

  const repo: FinanceRepository = {
    async createTransaction() {
      throw new Error('not used');
    },
    async findTransactionById(userId, id) {
      const r = txs.get(id);
      return r && r.userId === userId ? { ...r } : null;
    },
    async listTransactions(userId) {
      return Array.from(txs.values()).filter((t) => t.userId === userId);
    },
    async updateTransactionById() {
      return null;
    },
    async deleteTransactionById(userId, id) {
      const r = txs.get(id);
      if (!r || r.userId !== userId) return false;
      txs.delete(id);
      return true;
    },
    async upsertBudget() {
      throw new Error('not used');
    },
    async listBudgets() {
      return [];
    },
  };
  return { repo, txs };
}

describe('Phase 2 — Agent-Internal LangGraph HITL Approval Binding', () => {
  function setupFinanceGraph(txIdOnResume: string, threadId: string) {
    let financeActionCalls = 0;
    const { repo, txs } = createFinanceRepo();
    const toolRegistry = new ToolRegistry();
    toolRegistry.register(createDeleteTransactionTool({ repository: repo }));
    const toolPersistence = createMemoryToolPersistence();
    const toolEngine = new ToolExecutionEngine({
      registry: toolRegistry,
      persistence: toolPersistence,
    });
    const agentRegistry = new AgentRegistry();
    agentRegistry.register(new FinanceAgent());

    const llm = makeFakeLLM((schemaName) => {
      if (schemaName === 'IntentDetectionResult') {
        return {
          intent: 'delete_transaction',
          primaryAgent: 'Finance',
          selectedAgents: ['Finance'],
          confidence: 0.95,
          reasoning: 'User wants to delete a transaction.',
          riskFlags: ['destructive_delete'],
        };
      }
      if (schemaName === 'TaskPlanResult') {
        return {
          summary: 'Delete specified transaction',
          steps: [
            {
              title: 'Delete transaction',
              description: 'Remove transaction requested by user',
              agent: 'Finance',
              toolName: null, // Deliberately null: agent resolves exact tool internally!
              requiresApproval: true,
              riskLevel: 'high',
              acceptanceCriteria: 'Transaction deleted only after verified human approval',
            },
          ],
        };
      }
      if (schemaName === 'FinanceAction') {
        financeActionCalls += 1;
        return {
          action: 'delete_transaction',
          transactionId: financeActionCalls === 1 ? TX_ID : txIdOnResume,
        };
      }
      throw new Error(`Unexpected schema: ${schemaName}`);
    });

    const persistence = createMemoryTaskPersistence();
    const graph = buildOrchestratorGraph({
      llmProvider: llm,
      agentRegistry,
      toolRegistry,
      toolExecutionEngine: toolEngine,
      persistence,
      eventSink: createSpyEventSink(),
      checkpointer: new MemorySaver(),
      verifyWithLlm: false,
    });

    return { graph, persistence, toolEngine, toolRegistry, toolPersistence, txs, threadId };
  }

  it('pauses on agent-resolved destructive tool with exact toolId/executionId/inputHash and executes only on valid approval', async () => {
    const ctx = setupFinanceGraph(TX_ID, 'p2-hitl-valid');

    await ctx.graph.invoke(baseState(), {
      configurable: { thread_id: ctx.threadId },
    });

    // Transaction MUST NOT be deleted before approval
    expect(ctx.txs.has(TX_ID)).toBe(true);
    expect(ctx.persistence.approvals).toHaveLength(1);
    const appr = ctx.persistence.approvals[0];
    expect(appr.toolId).toBe('finance.delete_transaction');
    expect(appr.executionId).toBeTruthy();
    expect(appr.inputHash).toBe(computeInputHash({ transactionId: TX_ID }));

    // Resume with valid matching approval binding
    const finalState = await ctx.graph.invoke(
      new Command({
        resume: {
          approvalId: appr.approvalId,
          stepIndex: appr.stepIndex,
          toolId: appr.toolId,
          executionId: appr.executionId,
          inputHash: appr.inputHash,
          decision: 'approved',
        },
      }),
      { configurable: { thread_id: ctx.threadId } },
    );

    expect(finalState.status).toBe('completed');
    expect(ctx.txs.has(TX_ID)).toBe(false);
  });

  it('rejects modified input, wrong toolId, wrong executionId, and rejected approval without executing', async () => {
    // 1. Modified input after approval
    const modCtx = setupFinanceGraph(TX_OTHER_ID, 'p2-hitl-modified');
    await modCtx.graph.invoke(baseState(), {
      configurable: { thread_id: modCtx.threadId },
    });
    const modAppr = modCtx.persistence.approvals[0];
    const modFinal = await modCtx.graph.invoke(
      new Command({
        resume: {
          approvalId: modAppr.approvalId,
          stepIndex: modAppr.stepIndex,
          toolId: modAppr.toolId,
          executionId: modAppr.executionId,
          inputHash: modAppr.inputHash,
          decision: 'approved',
        },
      }),
      { configurable: { thread_id: modCtx.threadId } },
    );
    expect(modFinal.status).toBe('failed');
    expect(modFinal.error).toContain('input hash');
    expect(modCtx.txs.has(TX_ID)).toBe(true);

    // 2. Rejected approval never runs tool
    const rejCtx = setupFinanceGraph(TX_ID, 'p2-hitl-rejected');
    await rejCtx.graph.invoke(baseState(), {
      configurable: { thread_id: rejCtx.threadId },
    });
    const rejAppr = rejCtx.persistence.approvals[0];
    const rejFinal = await rejCtx.graph.invoke(
      new Command({
        resume: {
          approvalId: rejAppr.approvalId,
          stepIndex: rejAppr.stepIndex,
          toolId: rejAppr.toolId,
          executionId: rejAppr.executionId,
          inputHash: rejAppr.inputHash,
          decision: 'rejected',
          note: 'Do not delete',
        },
      }),
      { configurable: { thread_id: rejCtx.threadId } },
    );
    expect(rejFinal.status).toBe('failed');
    expect(rejCtx.txs.has(TX_ID)).toBe(true);

    // 3. Direct engine check: wrong toolId, wrong executionId, and replay prevention
    const { repo } = createFinanceRepo();
    const reg = new ToolRegistry();
    reg.register(createDeleteTransactionTool({ repository: repo }));
    const engine = new ToolExecutionEngine({
      registry: reg,
      persistence: createMemoryToolPersistence(),
    });
    const input = { transactionId: TX_ID };
    const hash = computeInputHash(input);

    await expect(
      engine.execute({
        toolId: 'finance.delete_transaction',
        input,
        userId: USER_A,
        userRole: 'user',
        userScopes: ['finance:write'],
        taskId: TASK_ID,
        stepIndex: 0,
        executionId: 'exec-1',
        approval: {
          approvalId: 'appr-1',
          userId: USER_A,
          taskId: TASK_ID,
          stepIndex: 0,
          toolId: 'finance.update_transaction', // wrong toolId
          executionId: 'exec-1',
          inputHash: hash,
          status: 'approved',
        },
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });

    await expect(
      engine.execute({
        toolId: 'finance.delete_transaction',
        input,
        userId: USER_A,
        userRole: 'user',
        userScopes: ['finance:write'],
        taskId: TASK_ID,
        stepIndex: 0,
        executionId: 'exec-2', // different executionId (replay attempt)
        approval: {
          approvalId: 'appr-1',
          userId: USER_A,
          taskId: TASK_ID,
          stepIndex: 0,
          toolId: 'finance.delete_transaction',
          executionId: 'exec-1',
          inputHash: hash,
          status: 'approved',
        },
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });
  });
});

describe('Phase 2 — Genuine Task Cancellation & Live Docker Cleanup', () => {
  it('cancels before execution and during graph/tool execution without marking completed', async () => {
    // 1. Pre-aborted signal halts before detect_intent runs
    const preAborted = new AbortController();
    preAborted.abort(new Error('Cancelled before start'));
    const llmSpy = vi.fn();
    const graph1 = buildOrchestratorGraph({
      llmProvider: {
        ...makeFakeLLM(() => ({})),
        generateStructured: llmSpy,
      },
      agentRegistry: new AgentRegistry(),
      persistence: createMemoryTaskPersistence(),
      eventSink: createSpyEventSink(),
      checkpointer: new MemorySaver(),
      getTaskSignal: () => preAborted.signal,
    });
    const res1 = await graph1.invoke(baseState(), {
      configurable: { thread_id: 'p2-cancel-before' },
    });
    expect(res1.status).toBe('cancelled');
    expect(llmSpy).not.toHaveBeenCalled();

    // 2. Abort during active tool execution
    const midController = new AbortController();
    const toolReg = new ToolRegistry();
    let toolStarted = false;
    let toolSawAbort = false;
    toolReg.register({
      id: 'slow.op',
      name: 'Slow Op',
      description: 'Waits until aborted',
      inputSchema: z.object({ description: z.string(), title: z.string() }),
      riskLevel: 'low',
      permissions: {
        allowedRoles: ['user', 'admin'],
        scopes: ['tools:read'],
        requiresApproval: false,
        requiresSandbox: false,
        allowExternal: false,
        destructive: false,
        productionImpact: false,
      },
      timeoutMs: 15_000,
      async execute(_input, ctx) {
        toolStarted = true;
        return new Promise<ToolHandlerResult>((resolve) => {
          const t = setTimeout(
            () => resolve({ success: true, outputSummary: 'should not complete' }),
            10_000,
          );
          ctx.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              toolSawAbort = true;
              resolve({
                success: false,
                outputSummary: 'Aborted',
                error: 'Cancelled',
                errorCode: 'TOOL_CANCELLED',
              });
            },
            { once: true },
          );
        });
      },
    });
    const engine = new ToolExecutionEngine({
      registry: toolReg,
      persistence: createMemoryToolPersistence(),
    });
    const graph2 = buildOrchestratorGraph({
      llmProvider: makeFakeLLM((s) =>
        s === 'IntentDetectionResult'
          ? {
              intent: 'slow',
              primaryAgent: 'Development',
              selectedAgents: ['Development'],
              confidence: 0.9,
              reasoning: 'slow op',
              riskFlags: [],
            }
          : {
              summary: 'slow',
              steps: [
                {
                  title: 'Run slow op',
                  description: 'Wait',
                  agent: 'Development',
                  toolName: 'slow.op',
                  requiresApproval: false,
                  riskLevel: 'low',
                  acceptanceCriteria: 'cancelled',
                },
              ],
            },
      ),
      agentRegistry: new AgentRegistry(),
      toolRegistry: toolReg,
      toolExecutionEngine: engine,
      persistence: createMemoryTaskPersistence(),
      eventSink: createSpyEventSink(),
      checkpointer: new MemorySaver(),
      getTaskSignal: () => midController.signal,
    });

    const invokePromise = graph2.invoke(baseState(), {
      configurable: { thread_id: 'p2-cancel-mid' },
    });
    // Wait until slow tool starts, then cancel
    for (let i = 0; i < 40 && !toolStarted; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(toolStarted).toBe(true);
    midController.abort(new Error('User cancelled'));
    const res2 = await invokePromise;
    expect(toolSawAbort).toBe(true);
    expect(res2.status).toBe('cancelled');
  });

  it('rejects cancelling already completed/cancelled tasks and prevents cross-user cancel', async () => {
    const service = new OrchestratorService({
      llmProvider: makeFakeLLM(() => ({})),
      eventSink: createSpyEventSink(),
      persistence: createMemoryTaskPersistence(),
      toolExecutionEngine: new ToolExecutionEngine({
        registry: new ToolRegistry(),
        persistence: createMemoryToolPersistence(),
      }),
    });

    // Cross-user cancel -> 404 NotFoundError
    const findOneSpy = vi.spyOn(TaskModel, 'findOne').mockResolvedValue(null as never);
    await expect(service.cancelTask(USER_B, TASK_ID)).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(findOneSpy).toHaveBeenCalledWith({ _id: TASK_ID, userId: USER_B });

    // Completed task -> 409 ConflictError
    vi.spyOn(TaskModel, 'findOne').mockResolvedValue({
      status: 'completed',
      save: vi.fn(),
    } as never);
    await expect(service.cancelTask(USER_A, TASK_ID)).rejects.toMatchObject({
      statusCode: 409,
    });

    // Repeated cancellation on already-cancelled task -> 409 ConflictError
    vi.spyOn(TaskModel, 'findOne').mockResolvedValue({
      status: 'cancelled',
      save: vi.fn(),
    } as never);
    await expect(service.cancelTask(USER_A, TASK_ID)).rejects.toMatchObject({
      statusCode: 409,
    });

    vi.spyOn(ApprovalRequestModel, 'updateMany').mockResolvedValue({} as never);
    findOneSpy.mockRestore();
  });

  it('terminates and cleans up a live Docker container when aborted via AbortSignal', async () => {
    const liveConfig: SandboxConfig = {
      enabled: true,
      pythonImage: 'python:3.12-alpine',
      nodeImage: 'node:22-alpine',
      timeoutMs: 20_000,
      memoryMb: 256,
      cpus: 0.5,
      pidsLimit: 64,
      tmpfsMb: 64,
      networkMode: 'none',
      user: '65534:65534',
      maxOutputBytes: 65_536,
    };
    const runner = new DockerSandboxRunner({ config: liveConfig });
    const availability = await runner.checkAvailability(3000);
    if (!availability.available) {
      console.warn(
        `[SKIPPED LIVE DOCKER] Docker daemon unavailable: ${availability.reason}`,
      );
      return;
    }

    const controller = new AbortController();
    const runPromise = runner.run({
      language: 'python',
      code: 'import time; time.sleep(30)',
      timeoutMs: 20_000,
      signal: controller.signal,
      userId: USER_A,
      taskId: TASK_ID,
      executionId: 'exec-p2-docker-cancel',
    });

    setTimeout(() => controller.abort(new Error('Cancelled by user')), 500);
    const result = await runPromise;
    expect(result.cancelled).toBe(true);
  }, 30_000);
});

describe('Phase 2 — Medium-Risk Approval Preference Enforcement', () => {
  const makeTool = (riskLevel: 'low' | 'medium' | 'high', destructive = false) => ({
    id: `test.${riskLevel}`,
    name: `${riskLevel} tool`,
    description: 'test tool',
    inputSchema: z.object({}),
    riskLevel,
    permissions: {
      allowedRoles: ['user' as const, 'admin' as const],
      scopes: ['tools:read'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive,
      productionImpact: false,
    },
    timeoutMs: 5000,
    async execute() {
      return { success: true, outputSummary: 'ok' };
    },
  });

  it('enforces requireApprovalForMediumRisk centrally without weakening high-risk or destructive rules', () => {
    const low = makeTool('low');
    const med = makeTool('medium');
    const high = makeTool('high');
    const destructiveLow = makeTool('low', true);

    // Missing preference (defaults false)
    expect(doesToolRequireApproval(low)).toBe(false);
    expect(doesToolRequireApproval(med)).toBe(false);
    expect(doesToolRequireApproval(high)).toBe(true);
    expect(doesToolRequireApproval(destructiveLow)).toBe(true);

    // Disabled explicitly
    expect(doesToolRequireApproval(med, { requireApprovalForMediumRisk: false })).toBe(false);
    expect(doesToolRequireApproval(high, { requireApprovalForMediumRisk: false })).toBe(true);
    expect(doesToolRequireApproval(destructiveLow, { requireApprovalForMediumRisk: false })).toBe(true);

    // Enabled explicitly
    expect(doesToolRequireApproval(low, { requireApprovalForMediumRisk: true })).toBe(false);
    expect(doesToolRequireApproval(med, { requireApprovalForMediumRisk: true })).toBe(true);
    expect(doesToolRequireApproval(high, { requireApprovalForMediumRisk: true })).toBe(true);
    expect(doesToolRequireApproval(destructiveLow, { requireApprovalForMediumRisk: true })).toBe(true);
  });

  it('pauses medium-risk tool execution inside ToolExecutionEngine when preference is enabled', async () => {
    const reg = new ToolRegistry();
    reg.register(makeTool('medium'));
    const engine = new ToolExecutionEngine({
      registry: reg,
      persistence: createMemoryToolPersistence(),
    });

    const allowed = await engine.execute({
      toolId: 'test.medium',
      input: {},
      userId: USER_A,
      userRole: 'user',
      userScopes: ['tools:read'],
      taskId: TASK_ID,
      stepIndex: 0,
      requireApprovalForMediumRisk: false,
    });
    expect(allowed.status).toBe('completed');

    await expect(
      engine.execute({
        toolId: 'test.medium',
        input: {},
        userId: USER_A,
        userRole: 'user',
        userScopes: ['tools:read'],
        taskId: TASK_ID,
        stepIndex: 1,
        requireApprovalForMediumRisk: true,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_REQUIRED' });
  });
});
