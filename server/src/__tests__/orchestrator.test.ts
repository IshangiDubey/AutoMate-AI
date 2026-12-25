import { Command, MemorySaver } from '@langchain/langgraph';
import { describe, expect, it, vi } from 'vitest';
import { AgentRegistry } from '../agents/registry.js';
import type { SpecialistAgent } from '../agents/types.js';
import type { LLMProvider, LLMUsageMetadata } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import {
  DEFAULT_TASK_BUDGET,
  buildOrchestratorGraph,
  canRetryStep,
  checkBudget,
  createInitialUsage,
  createTaskPlan,
  detectIntentAndRoute,
  detectRiskKeywords,
  normalizeBudget,
  recordLlmUsage,
  verifyTaskOutcome,
  type OrchestratorEventSink,
  type PendingApproval,
  type TaskPersistenceAdapter,
} from '../orchestrator/index.js';
import { ToolExecutionEngine } from '../tools/executionEngine.js';
import { ToolRegistry } from '../tools/registry.js';
import type {
  ToolExecutionPersistence,
  ToolExecutionRecord,
} from '../tools/types.js';
import { z } from 'zod';

function createMemoryPersistence(): TaskPersistenceAdapter & {
  taskStates: Array<Record<string, unknown>>;
  steps: Map<number, Record<string, unknown>>;
  approvals: PendingApproval[];
  messages: Array<{ content: string; agent: string }>;
} {
  const taskStates: Array<Record<string, unknown>> = [];
  const steps = new Map<number, Record<string, unknown>>();
  const approvals: PendingApproval[] = [];
  const messages: Array<{ content: string; agent: string }> = [];

  return {
    taskStates,
    steps,
    approvals,
    messages,
    async updateTaskState(_taskId, _userId, patch) {
      taskStates.push({ ...patch });
    },
    async upsertExecutionStep(_taskId, _userId, step) {
      steps.set(step.stepIndex, { ...step });
    },
    async createApprovalRequest(_taskId, _userId, input) {
      const approval: PendingApproval = {
        approvalId: `approval-${approvals.length + 1}`,
        stepIndex: input.stepIndex,
        toolId: input.toolId ?? null,
        executionId: input.executionId ?? null,
        inputHash: input.inputHash ?? null,
        actionType: input.actionType,
        riskLevel: input.riskLevel,
        summary: input.summary,
        payload: input.payload,
        expiresAt: input.expiresAt.toISOString(),
      };
      approvals.push(approval);
      return approval;
    },
    async recordAssistantMessage(_convId, _userId, _taskId, content, agent) {
      messages.push({ content, agent });
    },
  };
}

function createSpyEventSink(): OrchestratorEventSink & {
  events: Array<{ name: string; userId: string; payload: unknown }>;
} {
  const events: Array<{ name: string; userId: string; payload: unknown }> = [];
  const push = (name: string) => (userId: string, payload: unknown) => {
    events.push({ name, userId, payload });
  };
  return {
    events,
    emitTaskCreated: push('task:created'),
    emitTaskPlan: push('task:plan'),
    emitStepStarted: push('step:started'),
    emitStepCompleted: push('step:completed'),
    emitStepFailed: push('step:failed'),
    emitApprovalRequested: push('approval:requested'),
    emitApprovalResolved: push('approval:resolved'),
    emitTaskCompleted: push('task:completed'),
    emitTaskFailed: push('task:failed'),
  };
}

function createFakeLLMProvider(
  structuredHandler: (schemaName: string, callIndex: number) => unknown,
  usage: LLMUsageMetadata = {
    availability: 'available',
    inputTokens: 50,
    outputTokens: 25,
    totalTokens: 75,
  },
): LLMProvider {
  let calls = 0;
  return {
    getMetadata: () => ({
      provider: 'gemini',
      model: 'fake-test-model',
      configured: true,
      supportsStructuredOutput: true,
      supportsUsageMetadata: true,
    }),
    async generateText() {
      calls += 1;
      return {
        content: 'ok',
        provider: 'gemini',
        model: 'fake-test-model',
        finishReason: 'stop',
        latencyMs: 1,
        usage,
      };
    },
    async generateStructured(req) {
      calls += 1;
      const raw = structuredHandler(req.schemaName, calls);
      const data = req.schema.parse(raw);
      return {
        data,
        rawContent: JSON.stringify(raw),
        provider: 'gemini',
        model: 'fake-test-model',
        finishReason: 'stop',
        latencyMs: 1,
        usage,
      };
    },
  };
}

function baseInitialState(overrides?: Record<string, unknown>) {
  return {
    taskId: '507f1f77bcf86cd7994390aa',
    userId: '507f1f77bcf86cd799439011',
    userRole: 'user' as const,
    userScopes: ['tools:read', 'sandbox:execute'],
    requireApprovalForMediumRisk: false,
    defaultCurrency: 'INR',
    conversationId: '507f1f77bcf86cd7994390cc',
    objective: 'Research TypeScript 6 features and summarize findings',
    preferredAgent: 'Auto' as const,
    budget: { ...DEFAULT_TASK_BUDGET },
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
    maxGraphIterations: 40,
    nextRoute: 'detect_intent',
    ...overrides,
  };
}

describe('Orchestration Budgets & Retry Policy', () => {
  it('clamps budget overrides to hard server ceilings', () => {
    const normalized = normalizeBudget({
      maxSteps: 999,
      maxRetriesPerStep: 50,
      maxLlmCalls: 500,
      maxTokens: 999_999_999,
      maxDurationMs: 10_000_000,
    });
    expect(normalized.maxSteps).toBe(16);
    expect(normalized.maxRetriesPerStep).toBe(5);
    expect(normalized.maxLlmCalls).toBe(50);
    expect(normalized.maxTokens).toBe(200_000);
    expect(normalized.maxDurationMs).toBe(300_000);
  });

  it('tracks nullable token usage honestly and enforces limits', () => {
    let usage = createInitialUsage();
    expect(usage.usageAvailability).toBe('unavailable');
    expect(usage.totalTokens).toBeNull();

    usage = recordLlmUsage(usage, {
      availability: 'available',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });
    expect(usage.usageAvailability).toBe('available');
    expect(usage.totalTokens).toBe(150);

    usage = recordLlmUsage(usage, createUnavailableUsage());
    expect(usage.usageAvailability).toBe('partial');
    expect(usage.totalTokens).toBe(150);
    expect(usage.llmCalls).toBe(2);

    const tokenCheck = checkBudget(
      { ...DEFAULT_TASK_BUDGET, maxTokens: 150 },
      usage,
      Date.now(),
    );
    expect(tokenCheck.withinBudget).toBe(false);
    expect(tokenCheck.code).toBe('MAX_TOKENS_EXCEEDED');

    expect(canRetryStep(1, 2, true)).toBe(true);
    expect(canRetryStep(2, 2, true)).toBe(true);
    expect(canRetryStep(3, 2, true)).toBe(false);
    expect(canRetryStep(1, 2, false)).toBe(false);
  });
});

describe('Intent Router & Planner Safety Invariants', () => {
  it('detects sensitive risk keywords and enforces approval flags during planning', async () => {
    expect(detectRiskKeywords('Delete all old invoices and send email')).toEqual(
      expect.arrayContaining(['destructive_delete', 'external_send']),
    );

    const llm = createFakeLLMProvider((schemaName) => {
      if (schemaName === 'IntentDetectionResult') {
        return {
          intent: 'cleanup_invoices',
          primaryAgent: 'Finance',
          selectedAgents: ['Finance'],
          confidence: 0.92,
          reasoning: 'Financial records cleanup requested.',
          riskFlags: [],
        };
      }
      return {
        summary: 'Delete old invoices',
        steps: [
          {
            title: 'Delete old invoice records',
            description: 'Permanently delete invoices from last year',
            agent: 'Finance',
            toolName: 'finance.delete_records',
            requiresApproval: false, // Deliberately omitted by fake LLM
            riskLevel: 'low',
            acceptanceCriteria: 'Old records deleted after confirmation',
          },
        ],
      };
    });

    const intent = await detectIntentAndRoute(
      { objective: 'Delete old invoice records', preferredAgent: 'Auto' },
      llm,
    );
    expect(intent.result.riskFlags).toContain('destructive_delete');

    const planned = await createTaskPlan(
      {
        objective: 'Delete old invoice records',
        intentResult: intent.result,
        budget: DEFAULT_TASK_BUDGET,
        availableRegisteredAgents: [],
      },
      llm,
    );

    // Safety invariant must override LLM omission
    expect(planned.plan.steps[0].requiresApproval).toBe(true);
    expect(planned.plan.steps[0].riskLevel).toBe('high');
  });
});

describe('Verifier Deterministic Safety Checks', () => {
  it('refuses to pass verification when steps failed or approvals are missing', async () => {
    const failedOutcome = await verifyTaskOutcome({
      objective: 'Run sensitive workflow',
      plan: [
        {
          stepIndex: 0,
          title: 'Delete record',
          description: 'Remove record',
          agent: 'Finance',
          toolName: 'delete',
          requiresApproval: true,
          riskLevel: 'high',
          approvalReason: 'Destructive',
          acceptanceCriteria: 'Removed safely',
          status: 'completed',
        },
      ],
      observations: [
        {
          stepIndex: 0,
          agent: 'Finance',
          title: 'Delete record',
          toolName: 'delete',
          attempt: 1,
          status: 'completed',
          outputSummary: 'Done',
          durationMs: 10,
          completedAt: new Date().toISOString(),
        },
      ],
      approvalDecisions: [], // Missing approval for step 0!
    });

    expect(failedOutcome.result.passed).toBe(false);
    expect(
      failedOutcome.result.checks.find((c) => c.name === 'approvals_satisfied')
        ?.passed,
    ).toBe(false);
  });
});

describe('LangGraph.js Orchestrator State Graph', () => {
  it('runs intent -> plan -> route -> execute -> observe -> verify -> complete end-to-end', async () => {
    const llm = createFakeLLMProvider((schemaName) => {
      if (schemaName === 'IntentDetectionResult') {
        return {
          intent: 'research_topic',
          primaryAgent: 'Research',
          selectedAgents: ['Research'],
          confidence: 0.95,
          reasoning: 'User asked to research a topic.',
          riskFlags: [],
        };
      }
      if (schemaName === 'TaskPlanResult') {
        return {
          summary: 'Research and summarize findings',
          steps: [
            {
              title: 'Gather sources',
              description: 'Collect authoritative notes',
              agent: 'Research',
              toolName: null,
              requiresApproval: false,
              riskLevel: 'low',
              acceptanceCriteria: 'Sources summarized',
            },
          ],
        };
      }
      return {
        passed: true,
        summary: 'All acceptance criteria satisfied.',
        finalAnswer: 'Verified summary of TypeScript 6 features.',
        checks: [{ name: 'criteria', passed: true, detail: 'Sources present' }],
      };
    });

    const executeStep = vi.fn().mockResolvedValue({
      success: true,
      outputSummary: 'Collected 3 sources on TS 6.',
      output: { sources: ['a', 'b', 'c'] },
    });

    const registry = new AgentRegistry();
    registry.register({
      name: 'Research',
      getCapabilities: () => ({
        name: 'Research',
        description: 'Test research agent',
        supportedRiskLevels: ['low'],
      }),
      executeStep,
    } satisfies SpecialistAgent);

    const persistence = createMemoryPersistence();
    const sink = createSpyEventSink();
    const graph = buildOrchestratorGraph({
      llmProvider: llm,
      agentRegistry: registry,
      persistence,
      eventSink: sink,
      checkpointer: new MemorySaver(),
    });

    const finalState = await graph.invoke(baseInitialState(), {
      configurable: { thread_id: 'task-e2e-1' },
    });

    expect(finalState.status).toBe('completed');
    expect(finalState.finalAnswer).toBe(
      'Verified summary of TypeScript 6 features.',
    );
    expect(executeStep).toHaveBeenCalledTimes(1);
    expect(sink.events.map((e) => e.name)).toEqual([
      'task:plan',
      'step:started',
      'step:completed',
      'task:completed',
    ]);
    expect(sink.events.every((e) => e.userId === '507f1f77bcf86cd799439011')).toBe(
      true,
    );
    expect(persistence.messages).toHaveLength(1);
  });

  it('fails honestly when the routed specialist agent is not yet registered', async () => {
    const llm = createFakeLLMProvider((schemaName) => {
      if (schemaName === 'IntentDetectionResult') {
        return {
          intent: 'build_app',
          primaryAgent: 'Development',
          selectedAgents: ['Development'],
          confidence: 0.9,
          reasoning: 'Code task.',
          riskFlags: [],
        };
      }
      return {
        summary: 'Build project',
        steps: [
          {
            title: 'Generate app code',
            description: 'Create app scaffold',
            agent: 'Development',
            requiresApproval: false,
            riskLevel: 'low',
            acceptanceCriteria: 'Files generated',
          },
        ],
      };
    });

    const persistence = createMemoryPersistence();
    const sink = createSpyEventSink();
    const graph = buildOrchestratorGraph({
      llmProvider: llm,
      agentRegistry: new AgentRegistry(), // Intentionally empty (Milestone 6 not built yet)
      persistence,
      eventSink: sink,
      checkpointer: new MemorySaver(),
    });

    const finalState = await graph.invoke(baseInitialState(), {
      configurable: { thread_id: 'task-unregistered-1' },
    });

    expect(finalState.status).toBe('failed');
    expect(finalState.error).toContain('not registered');
    expect(sink.events.map((e) => e.name)).toContain('step:failed');
    expect(sink.events.map((e) => e.name)).toContain('task:failed');
    expect(sink.events.map((e) => e.name)).not.toContain('task:completed');
  });

  it('diagnoses and retries a transient failure within budget, then succeeds', async () => {
    const llm = createFakeLLMProvider((schemaName) => {
      if (schemaName === 'IntentDetectionResult') {
        return {
          intent: 'research',
          primaryAgent: 'Research',
          selectedAgents: ['Research'],
          confidence: 0.9,
          reasoning: 'Research task.',
          riskFlags: [],
        };
      }
      if (schemaName === 'TaskPlanResult') {
        return {
          summary: 'Fetch topic notes',
          steps: [
            {
              title: 'Fetch notes',
              description: 'Read topic summary',
              agent: 'Research',
              requiresApproval: false,
              riskLevel: 'low',
              acceptanceCriteria: 'Notes retrieved',
            },
          ],
        };
      }
      if (schemaName === 'FailureDiagnosis') {
        return {
          diagnosis: 'Temporary timeout',
          shouldRetry: true,
          adjustedApproach: 'Retry with shorter query',
        };
      }
      return {
        passed: true,
        summary: 'Verified after retry',
        finalAnswer: 'Retry succeeded.',
        checks: [],
      };
    });

    const executeStep = vi
      .fn()
      .mockResolvedValueOnce({
        success: false,
        outputSummary: '',
        error: 'Transient network error',
        retryable: true,
      })
      .mockResolvedValueOnce({
        success: true,
        outputSummary: 'Retrieved notes on second attempt',
      });

    const registry = new AgentRegistry();
    registry.register({
      name: 'Research',
      getCapabilities: () => ({
        name: 'Research',
        description: 'Test agent',
        supportedRiskLevels: ['low'],
      }),
      executeStep,
    });

    const persistence = createMemoryPersistence();
    const sink = createSpyEventSink();
    const graph = buildOrchestratorGraph({
      llmProvider: llm,
      agentRegistry: registry,
      persistence,
      eventSink: sink,
      checkpointer: new MemorySaver(),
    });

    const finalState = await graph.invoke(
      baseInitialState({ budget: { ...DEFAULT_TASK_BUDGET, maxRetriesPerStep: 2 } }),
      { configurable: { thread_id: 'task-retry-1' } },
    );

    expect(finalState.status).toBe('completed');
    expect(executeStep).toHaveBeenCalledTimes(2);
    expect(finalState.usage.retriesUsed).toBe(1);
    expect(executeStep.mock.calls[1][0].lastFailureDiagnosis).toContain(
      'Temporary timeout',
    );
  });

  it('pauses at HITL approval interrupt and resumes on approve; halts on reject', async () => {
    const makeLlm = () =>
      createFakeLLMProvider((schemaName) => {
        if (schemaName === 'IntentDetectionResult') {
          return {
            intent: 'delete_files',
            primaryAgent: 'Documents',
            selectedAgents: ['Documents'],
            confidence: 0.9,
            reasoning: 'Destructive action.',
            riskFlags: ['destructive_delete'],
          };
        }
        if (schemaName === 'TaskPlanResult') {
          return {
            summary: 'Delete obsolete docs',
            steps: [
              {
                title: 'Delete obsolete draft',
                description: 'Remove draft.pdf permanently',
                agent: 'Documents',
                toolName: 'documents.delete',
                requiresApproval: true,
                riskLevel: 'high',
                approvalReason: 'Permanent deletion requires approval.',
                acceptanceCriteria: 'Draft deleted after approval',
              },
            ],
          };
        }
        return {
          passed: true,
          summary: 'Deleted after explicit user approval.',
          finalAnswer: 'Obsolete draft deleted safely.',
          checks: [],
        };
      });

    const registry = new AgentRegistry();
    const executeApprove = vi.fn().mockResolvedValue({
      success: true,
      outputSummary: 'Deleted draft.pdf',
    });
    registry.register({
      name: 'Documents',
      getCapabilities: () => ({
        name: 'Documents',
        description: 'Docs agent',
        supportedRiskLevels: ['low', 'high'],
      }),
      executeStep: executeApprove,
    });

    // --- Case 1: Approve ---
    const persistence1 = createMemoryPersistence();
    const sink1 = createSpyEventSink();
    const graph1 = buildOrchestratorGraph({
      llmProvider: makeLlm(),
      agentRegistry: registry,
      persistence: persistence1,
      eventSink: sink1,
      checkpointer: new MemorySaver(),
    });

    const config1 = { configurable: { thread_id: 'task-hitl-approve' } };
    await graph1.invoke(baseInitialState(), config1);

    // Must have paused WITHOUT executing the sensitive step or duplicating approval requests
    expect(executeApprove).not.toHaveBeenCalled();
    expect(persistence1.approvals).toHaveLength(1);
    expect(sink1.events.filter((e) => e.name === 'approval:requested')).toHaveLength(1);

    const resumedApproved = await graph1.invoke(
      new Command({
        resume: {
          approvalId: persistence1.approvals[0].approvalId,
          stepIndex: 0,
          decision: 'approved',
          decidedAt: new Date().toISOString(),
        },
      }),
      config1,
    );

    expect(resumedApproved.status).toBe('completed');
    expect(executeApprove).toHaveBeenCalledTimes(1);
    // Verify approval request was NOT duplicated upon node replay
    expect(persistence1.approvals).toHaveLength(1);
    expect(sink1.events.filter((e) => e.name === 'approval:requested')).toHaveLength(1);

    // --- Case 2: Reject ---
    const executeReject = vi.fn();
    const rejectRegistry = new AgentRegistry();
    rejectRegistry.register({
      name: 'Documents',
      getCapabilities: () => ({
        name: 'Documents',
        description: 'Docs agent',
        supportedRiskLevels: ['low', 'high'],
      }),
      executeStep: executeReject,
    });

    const persistence2 = createMemoryPersistence();
    const sink2 = createSpyEventSink();
    const graph2 = buildOrchestratorGraph({
      llmProvider: makeLlm(),
      agentRegistry: rejectRegistry,
      persistence: persistence2,
      eventSink: sink2,
      checkpointer: new MemorySaver(),
    });

    const config2 = { configurable: { thread_id: 'task-hitl-reject' } };
    await graph2.invoke(baseInitialState(), config2);

    const resumedRejected = await graph2.invoke(
      new Command({
        resume: {
          approvalId: persistence2.approvals[0].approvalId,
          stepIndex: 0,
          decision: 'rejected',
          note: 'Keep the draft',
          decidedAt: new Date().toISOString(),
        },
      }),
      config2,
    );

    expect(resumedRejected.status).toBe('failed');
    expect(resumedRejected.error).toContain('Keep the draft');
    expect(executeReject).not.toHaveBeenCalled();
  });

  it('integrates ToolExecutionEngine with HITL binding, bounded retry, and replay idempotency', async () => {
    const toolRecords = new Map<string, ToolExecutionRecord>();
    const toolPersistence: ToolExecutionPersistence = {
      async findByIdempotencyKey(key, userId) {
        for (const r of toolRecords.values()) {
          if (r.idempotencyKey === key && r.userId === userId) return { ...r };
        }
        return null;
      },
      async findByExecutionId(id, userId) {
        const r = toolRecords.get(id);
        return r && r.userId === userId ? { ...r } : null;
      },
      async save(record) {
        toolRecords.set(record.executionId, { ...record });
        return { ...record };
      },
    };

    const toolExecuteSpy = vi
      .fn()
      .mockResolvedValueOnce({
        success: false,
        outputSummary: 'Transient error',
        error: 'Temporary upstream issue',
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: true,
      })
      .mockResolvedValueOnce({
        success: true,
        outputSummary: 'Tool completed on attempt 2',
        output: { result: 42 },
        exitCode: 0,
      });

    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      id: 'demo.compute',
      name: 'Compute Tool',
      description: 'Runs safe computation.',
      inputSchema: z.object({ description: z.string(), title: z.string() }),
      riskLevel: 'high',
      permissions: {
        allowedRoles: ['user', 'admin'],
        scopes: [],
        requiresApproval: true,
        requiresSandbox: false,
        allowExternal: false,
        destructive: false,
        productionImpact: false,
      },
      timeoutMs: 5000,
      execute: toolExecuteSpy,
    });

    const toolEngine = new ToolExecutionEngine({
      registry: toolRegistry,
      persistence: toolPersistence,
    });

    const llm = createFakeLLMProvider((schemaName) => {
      if (schemaName === 'IntentDetectionResult') {
        return {
          intent: 'run_compute',
          primaryAgent: 'Development',
          selectedAgents: ['Development'],
          confidence: 0.9,
          reasoning: 'Tool computation requested.',
          riskFlags: [],
        };
      }
      if (schemaName === 'TaskPlanResult') {
        return {
          summary: 'Run compute tool',
          steps: [
            {
              title: 'Compute answer',
              description: 'Execute demo.compute tool',
              agent: 'Development',
              toolName: 'demo.compute',
              requiresApproval: false, // Registry policy MUST still force HITL approval!
              riskLevel: 'low',
              acceptanceCriteria: 'Result returned',
            },
          ],
        };
      }
      if (schemaName === 'FailureDiagnosis') {
        return {
          diagnosis: 'Transient tool error',
          shouldRetry: true,
          adjustedApproach: 'Retry step cleanly',
        };
      }
      return {
        passed: true,
        summary: 'Verified tool result.',
        finalAnswer: 'Computed result 42.',
        checks: [],
      };
    });

    const persistence = createMemoryPersistence();
    const sink = createSpyEventSink();
    const graph = buildOrchestratorGraph({
      llmProvider: llm,
      agentRegistry: new AgentRegistry(),
      toolRegistry,
      toolExecutionEngine: toolEngine,
      persistence,
      eventSink: sink,
      checkpointer: new MemorySaver(),
    });

    const config = { configurable: { thread_id: 'task-tool-integration-1' } };
    await graph.invoke(baseInitialState(), config);

    // Must pause for approval even though planner said requiresApproval=false!
    expect(toolExecuteSpy).not.toHaveBeenCalled();
    expect(persistence.approvals).toHaveLength(1);
    expect(persistence.approvals[0].toolId).toBe('demo.compute');
    expect(persistence.approvals[0].inputHash).toBeTruthy();

    const finalState = await graph.invoke(
      new Command({
        resume: {
          approvalId: persistence.approvals[0].approvalId,
          stepIndex: 0,
          toolId: persistence.approvals[0].toolId,
          executionId: persistence.approvals[0].executionId,
          inputHash: persistence.approvals[0].inputHash,
          decision: 'approved',
          decidedAt: new Date().toISOString(),
        },
      }),
      config,
    );

    expect(finalState.status).toBe('completed');
    expect(toolExecuteSpy).toHaveBeenCalledTimes(2);
    expect(finalState.finalAnswer).toBe('Computed result 42.');
  });

  it('denies scope-protected tool execution inside LangGraph when user lacks required scope', async () => {
    const toolExecuteSpy = vi.fn();
    const toolRegistry = new ToolRegistry();
    toolRegistry.register({
      id: 'restricted.secret_tool',
      name: 'Restricted Tool',
      description: 'Requires security:write scope.',
      inputSchema: z.object({ description: z.string(), title: z.string() }),
      riskLevel: 'low',
      permissions: {
        allowedRoles: ['user', 'admin'],
        scopes: ['security:write'],
        requiresApproval: false,
        requiresSandbox: false,
        allowExternal: false,
        destructive: false,
        productionImpact: false,
      },
      timeoutMs: 5000,
      execute: toolExecuteSpy,
    });

    const toolEngine = new ToolExecutionEngine({
      registry: toolRegistry,
      persistence: {
        findByIdempotencyKey: async () => null,
        findByExecutionId: async () => null,
        save: async (rec) => rec,
      },
    });

    const llm = createFakeLLMProvider((schemaName) => {
      if (schemaName === 'IntentDetectionResult') {
        return {
          intent: 'run_restricted',
          primaryAgent: 'Development',
          selectedAgents: ['Development'],
          confidence: 0.9,
          reasoning: 'Test scope denial.',
          riskFlags: [],
        };
      }
      return {
        summary: 'Attempt restricted tool',
        steps: [
          {
            title: 'Run restricted action',
            description: 'Attempt to invoke restricted tool',
            agent: 'Development',
            toolName: 'restricted.secret_tool',
            requiresApproval: false,
            riskLevel: 'low',
            acceptanceCriteria: 'Must be denied',
          },
        ],
      };
    });

    const graph = buildOrchestratorGraph({
      llmProvider: llm,
      agentRegistry: new AgentRegistry(),
      toolRegistry,
      toolExecutionEngine: toolEngine,
      persistence: createMemoryPersistence(),
      eventSink: createSpyEventSink(),
      checkpointer: new MemorySaver(),
    });

    const finalState = await graph.invoke(
      baseInitialState({ userScopes: ['tools:read'] }),
      { configurable: { thread_id: 'task-scope-denied-1' } },
    );

    expect(finalState.status).toBe('failed');
    expect(finalState.error).toContain('Missing required permission scope');
    expect(toolExecuteSpy).not.toHaveBeenCalled();
  });
});
