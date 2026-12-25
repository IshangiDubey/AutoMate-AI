import { Command, type BaseCheckpointSaver } from '@langchain/langgraph';
import {
  createDefaultAgentRegistry,
  type AgentRegistry,
} from '../agents/registry.js';
import { DEFAULT_USER_SCOPES } from '../auth/permissions.js';
import { isDatabaseConnected } from '../config/db.js';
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
import {
  MongoCheckpointer,
  buildCheckpointThreadId,
} from './mongoCheckpointer.js';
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
  private readonly usesDurableMongoCheckpointer: boolean;
  private readonly approvalTtlMs: number;
  private readonly verifyWithLlm: boolean;
  private readonly getRequireApprovalForMediumRisk?: (
    userId: string,
  ) => Promise<boolean>;
  private readonly activeTasks = new Map<
    string,
    { userId: string; controller: AbortController }
  >();
  private readonly activeTaskPromises = new Set<Promise<void>>();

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
    this.usesDurableMongoCheckpointer = !options.checkpointer;
    // Production ALWAYS uses persistent MongoCheckpointer (never silently falls back to MemorySaver).
    this.checkpointer = options.checkpointer ?? new MongoCheckpointer();
    this.approvalTtlMs = options.approvalTtlMs ?? env.TASK_APPROVAL_TTL_MS;
    this.verifyWithLlm = options.verifyWithLlm ?? true;
    this.getRequireApprovalForMediumRisk =
      options.getRequireApprovalForMediumRisk;
  }

  private ensureDurableCheckpointerAvailable(): void {
    if (this.usesDurableMongoCheckpointer && !isDatabaseConnected()) {
      throw new ServiceUnavailableError(
        'Durable MongoDB checkpointing is unavailable because the database is not connected.',
      );
    }
  }

  private resolveThreadConfig(userId: string, taskId: string, storedThreadId?: string | null) {
    const expectedThreadId = buildCheckpointThreadId(userId, taskId);
    if (storedThreadId && storedThreadId !== expectedThreadId) {
      throw new ConflictError(
        'Task checkpoint thread ID does not match authenticated task ownership.',
      );
    }
    return {
      threadId: expectedThreadId,
      configurable: {
        thread_id: expectedThreadId,
        userId,
        taskId,
      },
    };
  }

  private async resolveUserPreferences(
    userId: string,
  ): Promise<{ requireApprovalForMediumRisk: boolean; defaultCurrency: string }> {
    if (this.getRequireApprovalForMediumRisk) {
      return {
        requireApprovalForMediumRisk: Boolean(
          await this.getRequireApprovalForMediumRisk(userId),
        ),
        defaultCurrency: 'INR',
      };
    }
    const userDoc = await UserModel.findById(userId)
      .select('preferences.requireApprovalForMediumRisk preferences.defaultCurrency')
      .lean<{
        preferences?: {
          requireApprovalForMediumRisk?: boolean;
          defaultCurrency?: string;
        };
      } | null>();
    const rawCurr = userDoc?.preferences?.defaultCurrency;
    const defaultCurrency =
      typeof rawCurr === 'string' && /^[A-Z]{3}$/.test(rawCurr.trim().toUpperCase())
        ? rawCurr.trim().toUpperCase()
        : 'INR';
    return {
      requireApprovalForMediumRisk: Boolean(
        userDoc?.preferences?.requireApprovalForMediumRisk,
      ),
      defaultCurrency,
    };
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
    this.ensureDurableCheckpointerAvailable();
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
    const { threadId, configurable } = this.resolveThreadConfig(
      input.userId,
      taskId,
    );
    taskDoc.checkpointThreadId = threadId;
    await taskDoc.save();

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
    const { requireApprovalForMediumRisk, defaultCurrency } =
      await this.resolveUserPreferences(input.userId);

    const taskController = new AbortController();
    this.activeTasks.set(taskId, {
      userId: input.userId,
      controller: taskController,
    });

    const runPromise = graph
      .invoke(
        {
          taskId,
          userId: input.userId,
          userRole,
          userScopes,
          requireApprovalForMediumRisk,
          defaultCurrency,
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
          configurable,
          recursionLimit: maxGraphIterations + 10,
        },
      )
      .then(() => undefined)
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

    this.activeTaskPromises.add(runPromise);
    void runPromise.finally(() => this.activeTaskPromises.delete(runPromise));

    return {
      task: taskDoc.toJSON(),
      conversationId,
    };
  }

  async submitApprovalDecision(input: SubmitApprovalDecisionInput) {
    this.ensureDurableCheckpointerAvailable();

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
    const taskDoc = await TaskModel.findOne({ _id: taskId, userId: input.userId });
    if (!taskDoc) {
      throw new NotFoundError('Associated task not found.');
    }
    if (taskDoc.status !== 'awaiting_approval') {
      throw new ConflictError(
        `Cannot submit approval while task status is "${taskDoc.status}".`,
      );
    }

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

    const { configurable } = this.resolveThreadConfig(
      input.userId,
      taskId,
      taskDoc.checkpointThreadId,
    );

    const graph = this.getCompiledGraph();
    const checkpointState = await graph.getState({ configurable });

    if (!checkpointState?.values || !checkpointState.next?.length) {
      throw new ServiceUnavailableError(
        'Durable execution checkpoint for this task is unavailable. Re-run the task to continue.',
      );
    }

    // Atomic compare-and-swap so concurrent duplicate approval submissions cannot
    // both succeed or trigger duplicate execution of the resumed graph.
    const decidedAt = new Date();
    const updatedApproval = await ApprovalRequestModel.findOneAndUpdate(
      {
        _id: input.approvalId,
        userId: input.userId,
        status: 'pending',
      },
      {
        $set: {
          status: input.decision,
          decisionNote: input.note ?? null,
          decidedAt,
        },
      },
      { returnDocument: 'after' },
    );

    if (!updatedApproval) {
      throw new ConflictError('Approval request has already been resolved.');
    }

    this.getEventSink()?.emitApprovalResolved(input.userId, {
      taskId,
      approvalId: String(updatedApproval._id),
      status: input.decision,
      decisionNote: input.note ?? null,
    });

    const resumeController = new AbortController();
    this.activeTasks.set(taskId, {
      userId: input.userId,
      controller: resumeController,
    });
    const resumePromise = graph
      .invoke(
        new Command({
          resume: {
            approvalId: String(updatedApproval._id),
            stepIndex: updatedApproval.stepIndex,
            toolId: updatedApproval.toolId ?? null,
            executionId: updatedApproval.executionId ?? null,
            inputHash: updatedApproval.inputHash ?? null,
            decision: input.decision,
            note: input.note ?? null,
            decidedAt: decidedAt.toISOString(),
          },
        }),
        { configurable },
      )
      .then(() => undefined)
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

    this.activeTaskPromises.add(resumePromise);
    void resumePromise.finally(() => this.activeTaskPromises.delete(resumePromise));

    return updatedApproval.toJSON();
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

  /**
   * Read-only recovery inspection for a user-owned task.
   * Never automatically reruns non-idempotent tools after a restart.
   */
  async getRecoverableTaskStatus(userId: string, taskId: string) {
    this.ensureDurableCheckpointerAvailable();
    const taskDoc = await TaskModel.findOne({ _id: taskId, userId });
    if (!taskDoc) {
      throw new NotFoundError('Task not found.');
    }

    const { threadId, configurable } = this.resolveThreadConfig(
      userId,
      taskId,
      taskDoc.checkpointThreadId,
    );
    const graph = this.getCompiledGraph();
    const state = await graph.getState({ configurable });
    const hasCheckpoint = Boolean(state?.values);
    const nextNodes = state?.next ?? [];

    return {
      taskId,
      threadId,
      status: taskDoc.status,
      hasCheckpoint,
      nextNodes,
      canResumeApproval:
        taskDoc.status === 'awaiting_approval' && hasCheckpoint && nextNodes.length > 0,
    };
  }

  /**
   * Gracefully drains active in-flight graph tasks before shutting down MongoDB.
   */
  async drainActiveTasks(timeoutMs = 5000): Promise<void> {
    if (this.activeTaskPromises.size === 0) return;
    await Promise.race([
      Promise.allSettled(Array.from(this.activeTaskPromises)),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        t.unref?.();
      }),
    ]);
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
