import { Command, MemorySaver, type BaseCheckpointSaver } from '@langchain/langgraph';
import {
  createDefaultAgentRegistry,
  type AgentRegistry,
} from '../agents/registry.js';
import { DEFAULT_USER_SCOPES } from '../auth/permissions.js';
import { env } from '../config/env.js';
import { getLLMProvider, type LLMProvider } from '../llm/index.js';
import {
  ApprovalRequestModel,
  ConversationModel,
  ExecutionStepModel,
  MessageModel,
  TaskModel,
  UserModel,
  type AgentType,
} from '../models/index.js';
import { getTaskEventEmitter } from '../realtime/emitterRegistry.js';
import {
  getToolExecutionEngine,
  getToolRegistry,
  type ToolExecutionEngine,
  type ToolRegistry,
} from '../tools/index.js';
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
} from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { createInitialUsage, normalizeBudget } from './budget.js';
import { buildOrchestratorGraph } from './graph.js';
import { MongoTaskPersistence } from './mongoPersistence.js';
import type {
  OrchestratorEventSink,
  TaskBudget,
  TaskPersistenceAdapter,
} from './types.js';

export interface StartTaskInput {
  userId: string;
  userRole?: 'user' | 'admin';
  userScopes?: string[];
  conversationId?: string;
  objective: string;
  preferredAgent?: AgentType;
  budgetOverrides?: Partial<TaskBudget>;
}

export interface SubmitApprovalDecisionInput {
  userId: string;
  approvalId: string;
  decision: 'approved' | 'rejected';
  note?: string;
}

export interface OrchestratorServiceOptions {
  llmProvider?: LLMProvider;
  agentRegistry?: AgentRegistry;
  toolRegistry?: ToolRegistry;
  toolExecutionEngine?: ToolExecutionEngine;
  persistence?: TaskPersistenceAdapter;
  eventSink?: OrchestratorEventSink | null;
  checkpointer?: BaseCheckpointSaver;
  approvalTtlMs?: number;
  verifyWithLlm?: boolean;
  /** Optional hook used by tests to resolve stored user preferences without MongoDB. */
  getRequireApprovalForMediumRisk?: (userId: string) => Promise<boolean>;
}

export class OrchestratorService {
  private readonly llmProviderFactory: () => LLMProvider;
  private readonly agentRegistry: AgentRegistry;
  private readonly toolRegistry: ToolRegistry;
  private readonly toolExecutionEngine: ToolExecutionEngine;
  private readonly persistence: TaskPersistenceAdapter;
  private readonly explicitEventSink?: OrchestratorEventSink | null;
  private readonly checkpointer: BaseCheckpointSaver;
  private readonly approvalTtlMs: number;
  private readonly verifyWithLlm: boolean;
  private readonly getRequireApprovalForMediumRisk?: (
    userId: string,
  ) => Promise<boolean>;
  private readonly activeTasks = new Map<
    string,
    { userId: string; controller: AbortController }
  >();

  constructor(options: OrchestratorServiceOptions = {}) {
    this.llmProviderFactory = options.llmProvider
      ? () => options.llmProvider!
      : getLLMProvider;
    this.agentRegistry = options.agentRegistry ?? createDefaultAgentRegistry();
    this.toolRegistry = options.toolRegistry ?? getToolRegistry();
    this.toolExecutionEngine =
      options.toolExecutionEngine ?? getToolExecutionEngine();
    this.persistence = options.persistence ?? new MongoTaskPersistence();
    this.explicitEventSink = options.eventSink;
    this.checkpointer = options.checkpointer ?? new MemorySaver();
    this.approvalTtlMs = options.approvalTtlMs ?? env.TASK_APPROVAL_TTL_MS;
    this.verifyWithLlm = options.verifyWithLlm ?? true;
    this.getRequireApprovalForMediumRisk =
      options.getRequireApprovalForMediumRisk;
  }

  private async resolveMediumRiskPreference(userId: string): Promise<boolean> {
    if (this.getRequireApprovalForMediumRisk) {
      return Boolean(await this.getRequireApprovalForMediumRisk(userId));
    }
    const userDoc = await UserModel.findById(userId)
      .select('preferences.requireApprovalForMediumRisk')
      .lean<{ preferences?: { requireApprovalForMediumRisk?: boolean } } | null>();
    return Boolean(userDoc?.preferences?.requireApprovalForMediumRisk);
  }

  private getTaskSignal = (taskId: string): AbortSignal | undefined =>
    this.activeTasks.get(taskId)?.controller.signal;

  private getEventSink(): OrchestratorEventSink | null {
    if (this.explicitEventSink !== undefined) {
      return this.explicitEventSink;
    }
    return getTaskEventEmitter();
  }

  private getCompiledGraph() {
    return buildOrchestratorGraph({
      llmProvider: this.llmProviderFactory(),
      agentRegistry: this.agentRegistry,
      toolRegistry: this.toolRegistry,
      toolExecutionEngine: this.toolExecutionEngine,
      persistence: this.persistence,
      eventSink: this.getEventSink(),
      checkpointer: this.checkpointer,
      approvalTtlMs: this.approvalTtlMs,
      verifyWithLlm: this.verifyWithLlm,
      getTaskSignal: this.getTaskSignal,
    });
  }

  private getDefaultBudget(): TaskBudget {
    return normalizeBudget({
      maxSteps: env.TASK_MAX_STEPS,
      maxRetriesPerStep: env.TASK_MAX_RETRIES_PER_STEP,
      maxLlmCalls: env.TASK_MAX_LLM_CALLS,
      maxTokens: env.TASK_MAX_TOKENS,
      maxDurationMs: env.TASK_MAX_DURATION_MS,
    });
  }

  async startTask(input: StartTaskInput) {
    const preferredAgent: AgentType = input.preferredAgent ?? 'Auto';
    const budget = normalizeBudget(input.budgetOverrides, this.getDefaultBudget());

    let conversationId = input.conversationId;
    if (conversationId) {
      const existing = await ConversationModel.findOne({
        _id: conversationId,
        userId: input.userId,
      }).lean();
      if (!existing) {
        throw new NotFoundError('Conversation not found.');
      }
    } else {
      const title =
        input.objective.length > 60
          ? `${input.objective.slice(0, 57)}...`
          : input.objective;
      const createdConv = await ConversationModel.create({
        userId: input.userId,
        title,
        defaultAgent: preferredAgent,
        lastMessageAt: new Date(),
      });
      conversationId = String(createdConv._id);
    }

    const usage = createInitialUsage();
    const taskDoc = await TaskModel.create({
      userId: input.userId,
      conversationId,
      objective: input.objective,
      status: 'queued',
      selectedAgents: preferredAgent === 'Auto' ? [] : [preferredAgent],
      plan: [],
      budget,
      usage,
    });

    const taskId = String(taskDoc._id);

    await MessageModel.create({
      conversationId,
      userId: input.userId,
      role: 'user',
      content: input.objective,
      agent: preferredAgent,
      taskId,
    });

    await ConversationModel.findOneAndUpdate(
      { _id: conversationId, userId: input.userId },
      { $set: { lastMessageAt: new Date() } },
    );

    const eventSink = this.getEventSink();
    eventSink?.emitTaskCreated(input.userId, {
      taskId,
      conversationId,
      objective: input.objective,
      status: 'queued',
    });

    const maxGraphIterations =
      budget.maxSteps * (budget.maxRetriesPerStep + 4) + 10;

    // Validate provider availability before firing async execution so callers
    // receive an immediate honest error if LLM_PROVIDER is unsupported.
    const graph = this.getCompiledGraph();

    const userRole: 'user' | 'admin' = input.userRole ?? 'user';
    const userScopes: string[] = Array.isArray(input.userScopes)
      ? [...input.userScopes]
      : [...DEFAULT_USER_SCOPES[userRole]];
    const requireApprovalForMediumRisk =
      await this.resolveMediumRiskPreference(input.userId);

    const taskController = new AbortController();
    this.activeTasks.set(taskId, {
      userId: input.userId,
      controller: taskController,
    });

    void graph
      .invoke(
        {
          taskId,
          userId: input.userId,
          userRole,
          userScopes,
          requireApprovalForMediumRisk,
          conversationId,
          objective: input.objective,
          preferredAgent,
          budget,
          usage,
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
          maxGraphIterations,
          nextRoute: 'detect_intent',
        },
        {
          configurable: { thread_id: taskId },
          recursionLimit: maxGraphIterations + 10,
        },
      )
      .catch(async (err: unknown) => {
        if (taskController.signal.aborted) {
          return;
        }
        const message =
          err instanceof Error
            ? err.message
            : 'Unexpected orchestrator execution error.';
        logger.error({ err, taskId, userId: input.userId }, 'Task execution crashed');

        await this.persistence.updateTaskState(taskId, input.userId, {
          status: 'failed',
          error: message,
          completedAt: new Date(),
        });

        this.getEventSink()?.emitTaskFailed(input.userId, {
          taskId,
          status: 'failed',
          error: message,
        });
      })
      .finally(() => {
        if (this.activeTasks.get(taskId)?.controller === taskController) {
          this.activeTasks.delete(taskId);
        }
      });

    return {
      task: taskDoc.toJSON(),
      conversationId,
    };
  }

  async submitApprovalDecision(input: SubmitApprovalDecisionInput) {
    const approvalDoc = await ApprovalRequestModel.findOne({
      _id: input.approvalId,
      userId: input.userId,
    });

    if (!approvalDoc) {
      throw new NotFoundError('Approval request not found.');
    }

    if (approvalDoc.status !== 'pending') {
      throw new ConflictError(
        `Approval request has already been resolved with status "${approvalDoc.status}".`,
      );
    }

    const taskId = String(approvalDoc.taskId);

    if (approvalDoc.expiresAt && approvalDoc.expiresAt.getTime() < Date.now()) {
      approvalDoc.status = 'expired';
      approvalDoc.decidedAt = new Date();
      await approvalDoc.save();

      await this.persistence.updateTaskState(taskId, input.userId, {
        status: 'failed',
        error: 'Approval request expired before a decision was received.',
        completedAt: new Date(),
      });

      this.getEventSink()?.emitApprovalResolved(input.userId, {
        taskId,
        approvalId: String(approvalDoc._id),
        status: 'expired',
        decisionNote: 'Approval request expired.',
      });

      this.getEventSink()?.emitTaskFailed(input.userId, {
        taskId,
        status: 'failed',
        error: 'Approval request expired before a decision was received.',
      });

      throw new ConflictError('Approval request has expired.');
    }

    const graph = this.getCompiledGraph();
    const checkpointState = await graph.getState({
      configurable: { thread_id: taskId },
    });

    if (!checkpointState?.values || !checkpointState.next?.length) {
      throw new ServiceUnavailableError(
        'Active execution checkpoint for this task is unavailable (for example, after a server restart). Re-run the task to continue.',
      );
    }

    const decidedAt = new Date();
    approvalDoc.status = input.decision;
    approvalDoc.decisionNote = input.note ?? null;
    approvalDoc.decidedAt = decidedAt;
    await approvalDoc.save();

    this.getEventSink()?.emitApprovalResolved(input.userId, {
      taskId,
      approvalId: String(approvalDoc._id),
      status: input.decision,
      decisionNote: input.note ?? null,
    });

    const resumeController = new AbortController();
    this.activeTasks.set(taskId, {
      userId: input.userId,
      controller: resumeController,
    });
    void graph
      .invoke(
        new Command({
          resume: {
            approvalId: String(approvalDoc._id),
            stepIndex: approvalDoc.stepIndex,
            toolId: approvalDoc.toolId ?? null,
            executionId: approvalDoc.executionId ?? null,
            inputHash: approvalDoc.inputHash ?? null,
            decision: input.decision,
            note: input.note ?? null,
            decidedAt: decidedAt.toISOString(),
          },
        }),
        {
          configurable: { thread_id: taskId },
        },
      )
      .catch(async (err: unknown) => {
        if (resumeController.signal.aborted) {
          return;
        }
        const message =
          err instanceof Error
            ? err.message
            : 'Unexpected error resuming task after approval.';
        logger.error({ err, taskId, userId: input.userId }, 'Task resume crashed');

        await this.persistence.updateTaskState(taskId, input.userId, {
          status: 'failed',
          error: message,
          completedAt: new Date(),
        });

        this.getEventSink()?.emitTaskFailed(input.userId, {
          taskId,
          status: 'failed',
          error: message,
        });
      })
      .finally(() => {
        if (this.activeTasks.get(taskId)?.controller === resumeController) {
          this.activeTasks.delete(taskId);
        }
      });

    return approvalDoc.toJSON();
  }

  async cancelTask(userId: string, taskId: string) {
    const taskDoc = await TaskModel.findOne({ _id: taskId, userId });
    if (!taskDoc) {
      throw new NotFoundError('Task not found.');
    }

    if (
      taskDoc.status === 'completed' ||
      taskDoc.status === 'failed' ||
      taskDoc.status === 'cancelled'
    ) {
      throw new ConflictError(
        `Task cannot be cancelled from status "${taskDoc.status}".`,
      );
    }

    taskDoc.status = 'cancelled';
    taskDoc.error = 'Cancelled by user.';
    taskDoc.completedAt = new Date();
    await taskDoc.save();

    // Abort active graph controller & any active tool/Docker executions owned by this user.
    const active = this.activeTasks.get(taskId);
    if (active && active.userId === userId) {
      active.controller.abort(new Error('Task cancelled by user.'));
    }
    this.toolExecutionEngine.cancelTaskExecutions(taskId, userId);

    await ApprovalRequestModel.updateMany(
      { taskId, userId, status: 'pending' },
      { $set: { status: 'expired', decidedAt: new Date(), decisionNote: 'Task cancelled.' } },
    );

    this.getEventSink()?.emitTaskFailed(userId, {
      taskId,
      status: 'cancelled',
      error: 'Cancelled by user.',
    });

    return taskDoc.toJSON();
  }

  /** Test/observability helper: returns whether a task has an active AbortController. */
  hasActiveTask(taskId: string): boolean {
    return this.activeTasks.has(taskId);
  }

  async getTaskSnapshot(userId: string, taskId: string) {
    const task = await TaskModel.findOne({ _id: taskId, userId });
    if (!task) {
      throw new NotFoundError('Task not found.');
    }

    const [steps, approvals] = await Promise.all([
      ExecutionStepModel.find({ taskId, userId }).sort({ stepIndex: 1 }),
      ApprovalRequestModel.find({ taskId, userId }).sort({ createdAt: 1 }),
    ]);

    return {
      task: task.toJSON(),
      steps: steps.map((s) => s.toJSON()),
      approvals: approvals.map((a) => a.toJSON()),
    };
  }
}

let defaultOrchestratorService: OrchestratorService | null = null;

export function getOrchestratorService(): OrchestratorService {
  if (!defaultOrchestratorService) {
    defaultOrchestratorService = new OrchestratorService();
  }
  return defaultOrchestratorService;
}
