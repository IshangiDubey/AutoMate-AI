import { z } from 'zod';
import {
  SPECIALIST_AGENT_NAMES,
  type SpecialistAgentName,
} from '../agents/types.js';
import type { AgentType, TaskStatus } from '../models/index.js';

export type RiskLevel = 'low' | 'medium' | 'high';

export type StepStatus =
  | 'pending'
  | 'awaiting_approval'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped';

export interface TaskBudget {
  maxSteps: number;
  maxRetriesPerStep: number;
  maxLlmCalls: number;
  maxTokens: number;
  maxDurationMs: number;
}

export interface TaskUsage {
  stepsExecuted: number;
  retriesUsed: number;
  llmCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  usageAvailability: 'available' | 'partial' | 'unavailable';
  durationMs: number;
}

export interface IntentDetectionResult {
  intent: string;
  primaryAgent: SpecialistAgentName;
  selectedAgents: SpecialistAgentName[];
  confidence: number;
  reasoning: string;
  riskFlags: string[];
}

export interface PlannedStep {
  stepIndex: number;
  title: string;
  description: string;
  agent: SpecialistAgentName;
  toolName: string | null;
  toolInput?: Record<string, unknown> | null;
  requiresApproval: boolean;
  riskLevel: RiskLevel;
  approvalReason: string | null;
  acceptanceCriteria: string;
  status: StepStatus;
}

export interface TaskPlanResult {
  summary: string;
  steps: PlannedStep[];
}

export interface StepObservation {
  stepIndex: number;
  agent: SpecialistAgentName;
  title: string;
  toolName: string | null;
  attempt: number;
  status: 'completed' | 'failed' | 'skipped';
  outputSummary: string;
  output?: Record<string, unknown>;
  error?: string | null;
  errorCode?: string | null;
  retryable?: boolean;
  executionId?: string | null;
  exitCode?: number | null;
  diagnosis?: string | null;
  durationMs: number;
  completedAt: string;
}

export interface PendingApproval {
  approvalId: string;
  stepIndex: number;
  toolId?: string | null;
  executionId?: string | null;
  inputHash?: string | null;
  actionType: string;
  riskLevel: RiskLevel;
  summary: string;
  payload?: Record<string, unknown>;
  expiresAt: string;
}

export interface ApprovalDecision {
  approvalId: string;
  stepIndex: number;
  toolId?: string | null;
  executionId?: string | null;
  inputHash?: string | null;
  decision: 'approved' | 'rejected';
  note?: string | null;
  decidedAt: string;
}

export interface VerificationCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface VerificationResult {
  passed: boolean;
  summary: string;
  checks: VerificationCheck[];
}

export interface OrchestratorEventSink {
  emitTaskCreated(
    ownerUserId: string,
    payload: {
      taskId: string;
      conversationId: string;
      objective: string;
      status: string;
    },
  ): void;
  emitTaskPlan(
    ownerUserId: string,
    payload: {
      taskId: string;
      intent: string | null;
      selectedAgents: string[];
      plan: Array<{
        stepIndex: number;
        title: string;
        agent: string;
        toolName?: string | null;
        requiresApproval: boolean;
        status: string;
      }>;
    },
  ): void;
  emitStepStarted(
    ownerUserId: string,
    payload: {
      taskId: string;
      stepIndex: number;
      agent: string;
      title: string;
      toolName?: string | null;
      attempt: number;
    },
  ): void;
  emitStepCompleted(
    ownerUserId: string,
    payload: {
      taskId: string;
      stepIndex: number;
      agent: string;
      title: string;
      durationMs: number;
      outputSummary?: string;
    },
  ): void;
  emitStepFailed(
    ownerUserId: string,
    payload: {
      taskId: string;
      stepIndex: number;
      agent: string;
      title: string;
      error: string;
      attempt: number;
      willRetry: boolean;
    },
  ): void;
  emitApprovalRequested(
    ownerUserId: string,
    payload: {
      taskId: string;
      approvalId: string;
      stepIndex: number;
      actionType: string;
      riskLevel: RiskLevel;
      summary: string;
      expiresAt: string;
    },
  ): void;
  emitApprovalResolved(
    ownerUserId: string,
    payload: {
      taskId: string;
      approvalId: string;
      status: 'approved' | 'rejected' | 'expired';
      decisionNote?: string | null;
    },
  ): void;
  emitTaskCompleted(
    ownerUserId: string,
    payload: {
      taskId: string;
      status: 'completed';
      finalAnswer: string;
      verificationPassed: boolean | null;
      verificationSummary: string | null;
      durationMs: number;
    },
  ): void;
  emitTaskFailed(
    ownerUserId: string,
    payload: {
      taskId: string;
      status: 'failed' | 'cancelled';
      error: string;
    },
  ): void;
}

export interface TaskPersistenceAdapter {
  updateTaskState(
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
  ): Promise<void>;
  upsertExecutionStep(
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
  ): Promise<void>;
  createApprovalRequest(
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
  ): Promise<PendingApproval>;
  recordAssistantMessage?(
    conversationId: string,
    userId: string,
    taskId: string,
    content: string,
    agent: AgentType,
  ): Promise<void>;
}

export const budgetOverrideSchema = z
  .object({
    maxSteps: z.number().int().min(1).max(16).optional(),
    maxRetriesPerStep: z.number().int().min(0).max(5).optional(),
    maxLlmCalls: z.number().int().min(1).max(50).optional(),
    maxTokens: z.number().int().min(500).max(200_000).optional(),
    maxDurationMs: z.number().int().min(5_000).max(300_000).optional(),
  })
  .strict();

export const intentDetectionSchema = z.object({
  intent: z.string().trim().min(1).max(120),
  primaryAgent: z.enum(SPECIALIST_AGENT_NAMES),
  selectedAgents: z.array(z.enum(SPECIALIST_AGENT_NAMES)).min(1).max(5),
  confidence: z.number().min(0).max(1),
  reasoning: z.string().trim().min(1).max(500),
  riskFlags: z.array(z.string().trim().min(1).max(100)).max(10).default([]),
});

export const plannerStepSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(1000),
  agent: z.enum(SPECIALIST_AGENT_NAMES),
  toolName: z.string().trim().max(100).nullable().optional().default(null),
  requiresApproval: z.boolean().default(false),
  riskLevel: z.enum(['low', 'medium', 'high']).default('low'),
  approvalReason: z.string().trim().max(300).nullable().optional().default(null),
  acceptanceCriteria: z.string().trim().min(1).max(400),
});

export const plannerOutputSchema = z.object({
  summary: z.string().trim().min(1).max(500),
  steps: z.array(plannerStepSchema).min(1).max(16),
});

export const diagnosisOutputSchema = z.object({
  diagnosis: z.string().trim().min(1).max(500),
  shouldRetry: z.boolean(),
  adjustedApproach: z.string().trim().max(500).default(''),
});

export const verificationOutputSchema = z.object({
  passed: z.boolean(),
  summary: z.string().trim().min(1).max(600),
  finalAnswer: z.string().trim().min(1).max(20_000),
  checks: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100),
        passed: z.boolean(),
        detail: z.string().trim().min(1).max(400),
      }),
    )
    .max(12)
    .default([]),
});
