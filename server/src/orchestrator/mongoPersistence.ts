import {
  ApprovalRequestModel,
  ConversationModel,
  ExecutionStepModel,
  MessageModel,
  TaskModel,
  type AgentType,
  type TaskStatus,
} from '../models/index.js';
import type {
  PendingApproval,
  PlannedStep,
  RiskLevel,
  StepStatus,
  TaskPersistenceAdapter,
  TaskUsage,
} from './types.js';

export class MongoTaskPersistence implements TaskPersistenceAdapter {
  async updateTaskState(
    taskId: string,
    userId: string,
    patch: {
      status?: TaskStatus;
      intent?: string | null;
      selectedAgents?: AgentType[];
      plan?: PlannedStep[];
      usage?: TaskUsage;
      verification?: {
        passed: boolean | null;
        summary: string | null;
        checks: string[];
      };
      finalAnswer?: string | null;
      error?: string | null;
      completedAt?: Date | null;
    },
  ): Promise<void> {
    await TaskModel.findOneAndUpdate(
      { _id: taskId, userId },
      { $set: patch },
      { returnDocument: 'after' },
    );
  }

  async upsertExecutionStep(
    taskId: string,
    userId: string,
    step: {
      stepIndex: number;
      agent: AgentType;
      title: string;
      toolName?: string | null;
      status: StepStatus;
      input?: unknown;
      output?: unknown;
      error?: string | null;
      attempts: number;
      startedAt?: Date | null;
      completedAt?: Date | null;
      durationMs?: number | null;
    },
  ): Promise<void> {
    const updateFields: Record<string, unknown> = {
      agent: step.agent,
      title: step.title,
      toolName: step.toolName ?? null,
      status: step.status,
      attempts: step.attempts,
    };

    if (step.input !== undefined) updateFields.input = step.input;
    if (step.output !== undefined) updateFields.output = step.output;
    if (step.error !== undefined) updateFields.error = step.error;
    if (step.startedAt !== undefined) updateFields.startedAt = step.startedAt;
    if (step.completedAt !== undefined) updateFields.completedAt = step.completedAt;
    if (step.durationMs !== undefined) updateFields.durationMs = step.durationMs;

    await ExecutionStepModel.findOneAndUpdate(
      { taskId, userId, stepIndex: step.stepIndex },
      {
        $set: updateFields,
        $setOnInsert: { taskId, userId, stepIndex: step.stepIndex },
      },
      { upsert: true, returnDocument: 'after' },
    );
  }

  async createApprovalRequest(
    taskId: string,
    userId: string,
    input: {
      stepIndex: number;
      toolId?: string | null;
      executionId?: string | null;
      inputHash?: string | null;
      actionType: string;
      riskLevel: RiskLevel;
      summary: string;
      payload?: Record<string, unknown>;
      expiresAt: Date;
    },
  ): Promise<PendingApproval> {
    const created = await ApprovalRequestModel.create({
      taskId,
      userId,
      stepIndex: input.stepIndex,
      toolId: input.toolId ?? null,
      executionId: input.executionId ?? null,
      inputHash: input.inputHash ?? null,
      actionType: input.actionType,
      riskLevel: input.riskLevel,
      summary: input.summary,
      payload: input.payload,
      status: 'pending',
      expiresAt: input.expiresAt,
    });

    return {
      approvalId: String(created._id),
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
  }

  async recordAssistantMessage(
    conversationId: string,
    userId: string,
    taskId: string,
    content: string,
    agent: AgentType,
  ): Promise<void> {
    await MessageModel.create({
      conversationId,
      userId,
      role: 'assistant',
      content,
      agent,
      taskId,
    });

    await ConversationModel.findOneAndUpdate(
      { _id: conversationId, userId },
      { $set: { lastMessageAt: new Date() } },
    );
  }
}
