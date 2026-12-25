import type { AuthUser } from '../types/express.js';

export interface BaseTaskEvent {
  taskId: string;
  emittedAt: string;
}

export interface TaskCreatedEvent extends BaseTaskEvent {
  conversationId: string;
  objective: string;
  status: string;
}

export interface TaskPlanStepPayload {
  stepIndex: number;
  title: string;
  agent: string;
  toolName?: string | null;
  requiresApproval: boolean;
  status: string;
}

export interface TaskPlanEvent extends BaseTaskEvent {
  intent: string | null;
  selectedAgents: string[];
  plan: TaskPlanStepPayload[];
}

export interface StepStartedEvent extends BaseTaskEvent {
  stepIndex: number;
  agent: string;
  title: string;
  toolName?: string | null;
  attempt: number;
}

export interface StepCompletedEvent extends BaseTaskEvent {
  stepIndex: number;
  agent: string;
  title: string;
  durationMs: number;
  outputSummary?: string;
}

export interface StepFailedEvent extends BaseTaskEvent {
  stepIndex: number;
  agent: string;
  title: string;
  error: string;
  attempt: number;
  willRetry: boolean;
}

export interface ApprovalRequestedEvent extends BaseTaskEvent {
  approvalId: string;
  stepIndex: number;
  actionType: string;
  riskLevel: 'low' | 'medium' | 'high';
  summary: string;
  expiresAt: string;
}

export interface ApprovalResolvedEvent extends BaseTaskEvent {
  approvalId: string;
  status: 'approved' | 'rejected' | 'expired';
  decisionNote?: string | null;
}

export interface TaskCompletedEvent extends BaseTaskEvent {
  status: 'completed';
  finalAnswer: string;
  verificationPassed: boolean | null;
  verificationSummary: string | null;
  durationMs: number;
}

export interface TaskFailedEvent extends BaseTaskEvent {
  status: 'failed' | 'cancelled';
  error: string;
}

export interface ToolExecutionStartedEvent extends BaseTaskEvent {
  executionId: string;
  toolId: string;
  stepIndex: number;
  riskLevel: 'low' | 'medium' | 'high';
}

export interface ToolExecutionProgressEvent extends BaseTaskEvent {
  executionId: string;
  toolId: string;
  stepIndex: number;
  message: string;
  percent?: number;
  stream?: 'stdout' | 'stderr' | 'status';
}

export interface ToolExecutionCompletedEvent extends BaseTaskEvent {
  executionId: string;
  toolId: string;
  stepIndex: number;
  durationMs: number;
  exitCode: number | null;
  outputSummary: string;
}

export interface ToolExecutionFailedEvent extends BaseTaskEvent {
  executionId: string;
  toolId: string;
  stepIndex: number;
  status: 'failed' | 'timed_out';
  error: string;
  errorCode: string | null;
  exitCode: number | null;
  durationMs: number;
}

export interface ToolExecutionCancelledEvent extends BaseTaskEvent {
  executionId: string;
  toolId: string;
  stepIndex: number;
  reason: string;
}

export interface SandboxStartedEvent extends BaseTaskEvent {
  executionId: string;
  containerName: string;
  language: 'python' | 'javascript';
  image: string;
}

export interface SandboxTerminatedEvent extends BaseTaskEvent {
  executionId: string;
  containerName: string;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

export interface ReminderDueEvent {
  itemId: string;
  title: string;
  description: string;
  priority: string;
  dueAt: string;
  timezone: string | null;
  emittedAt: string;
}

export interface TaskSubscriptionAck {
  ok: boolean;
  taskId?: string;
  code?: 'VALIDATION_ERROR' | 'FORBIDDEN' | 'NOT_FOUND' | 'SERVICE_UNAVAILABLE';
  error?: string;
}

export interface ServerToClientEvents {
  'task:created': (payload: TaskCreatedEvent) => void;
  'task:plan': (payload: TaskPlanEvent) => void;
  'step:started': (payload: StepStartedEvent) => void;
  'step:completed': (payload: StepCompletedEvent) => void;
  'step:failed': (payload: StepFailedEvent) => void;
  'approval:requested': (payload: ApprovalRequestedEvent) => void;
  'approval:resolved': (payload: ApprovalResolvedEvent) => void;
  'task:completed': (payload: TaskCompletedEvent) => void;
  'task:failed': (payload: TaskFailedEvent) => void;
  'tool:execution_started': (payload: ToolExecutionStartedEvent) => void;
  'tool:execution_progress': (payload: ToolExecutionProgressEvent) => void;
  'tool:execution_completed': (payload: ToolExecutionCompletedEvent) => void;
  'tool:execution_failed': (payload: ToolExecutionFailedEvent) => void;
  'tool:execution_cancelled': (payload: ToolExecutionCancelledEvent) => void;
  'sandbox:started': (payload: SandboxStartedEvent) => void;
  'sandbox:terminated': (payload: SandboxTerminatedEvent) => void;
  'productivity:reminder_due': (payload: ReminderDueEvent) => void;
}

export interface ClientToServerEvents {
  'task:subscribe': (
    payload: { taskId: string },
    ack?: (response: TaskSubscriptionAck) => void,
  ) => void;
  'task:unsubscribe': (
    payload: { taskId: string },
    ack?: (response: TaskSubscriptionAck) => void,
  ) => void;
}

export interface InterServerEvents {}

export interface SocketData {
  user: AuthUser;
}

export function getUserRoom(userId: string): string {
  return `user:${userId}`;
}

export function getTaskRoom(taskId: string): string {
  return `task:${taskId}`;
}
