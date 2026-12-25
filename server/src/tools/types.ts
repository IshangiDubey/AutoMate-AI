import type { z } from 'zod';
import { AppError } from '../utils/errors.js';

export type ToolRiskLevel = 'low' | 'medium' | 'high';

export type ToolExecutionStatus =
  | 'pending'
  | 'validating'
  | 'awaiting_approval'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export type SandboxLanguage = 'python' | 'javascript';

export type ToolErrorCode =
  | 'TOOL_NOT_REGISTERED'
  | 'DUPLICATE_TOOL'
  | 'TOOL_INVALID_DEFINITION'
  | 'TOOL_INPUT_INVALID'
  | 'TOOL_PERMISSION_DENIED'
  | 'TOOL_APPROVAL_REQUIRED'
  | 'TOOL_APPROVAL_INVALID'
  | 'TOOL_TIMEOUT'
  | 'TOOL_CANCELLED'
  | 'TOOL_EXECUTION_FAILED'
  | 'DOCKER_DISABLED'
  | 'DOCKER_UNAVAILABLE'
  | 'SANDBOX_POLICY_VIOLATION'
  | 'SANDBOX_EXECUTION_FAILED'
  | 'SEARCH_PROVIDER_NOT_CONFIGURED'
  | 'SEARCH_RATE_LIMITED'
  | 'SEARCH_AUTH_FAILED'
  | 'SEARCH_PROVIDER_ERROR'
  | 'SEARCH_INVALID_RESPONSE'
  | 'SEARCH_TIMEOUT'
  | 'SSRF_BLOCKED';

export interface ToolErrorOptions {
  code: ToolErrorCode;
  statusCode?: number;
  retryable?: boolean;
  details?: unknown;
  cause?: unknown;
}

export class ToolError extends AppError {
  public readonly toolCode: ToolErrorCode;
  public readonly retryable: boolean;

  constructor(message: string, options: ToolErrorOptions) {
    super(
      message,
      options.statusCode ?? 400,
      options.code,
      options.details,
      true,
    );
    this.toolCode = options.code;
    this.retryable = options.retryable ?? false;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export interface ToolPermission {
  /** Required user roles or scopes allowed to invoke this tool. */
  allowedRoles: Array<'user' | 'admin'>;
  scopes: string[];
  requiresApproval: boolean;
  requiresSandbox: boolean;
  /** True when the tool contacts external services or sends messages. */
  allowExternal: boolean;
  /** True when the tool deletes, overwrites, or alters persistent/prod state. */
  destructive: boolean;
  /** True when the tool impacts production environments or deployments. */
  productionImpact: boolean;
}

export interface ToolExecutionContext {
  executionId: string;
  userId: string;
  userRole: 'user' | 'admin';
  taskId: string;
  stepIndex: number;
  signal: AbortSignal;
  timeoutMs: number;
  onProgress?: (progress: {
    message: string;
    percent?: number;
    stream?: 'stdout' | 'stderr' | 'status';
  }) => void;
}

export interface ToolHandlerResult<TOutput = Record<string, unknown>> {
  success: boolean;
  outputSummary: string;
  output?: TOutput;
  exitCode?: number | null;
  error?: string;
  errorCode?: ToolErrorCode;
  retryable?: boolean;
  sandboxContainerName?: string | null;
}

export interface ToolDefinition<
  TSchema extends z.ZodTypeAny = z.ZodTypeAny,
  TOutput = Record<string, unknown>,
> {
  /** Unique, stable identifier, e.g. "sandbox.execute_code". */
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: TSchema;
  readonly riskLevel: ToolRiskLevel;
  readonly permissions: ToolPermission;
  /** Default execution timeout in milliseconds (bounded by hard server max). */
  readonly timeoutMs: number;
  execute(
    input: z.output<TSchema>,
    context: ToolExecutionContext,
  ): Promise<ToolHandlerResult<TOutput>>;
}

export interface ToolPublicMetadata {
  id: string;
  name: string;
  description: string;
  riskLevel: ToolRiskLevel;
  permissions: ToolPermission;
  timeoutMs: number;
}

export interface VerifiedApprovalBinding {
  approvalId: string;
  userId: string;
  taskId: string;
  stepIndex: number;
  toolId: string;
  executionId?: string | null;
  inputHash?: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  expiresAt?: Date | string | null;
  decisionNote?: string | null;
}

export interface ToolExecutionRequest {
  toolId: string;
  input: unknown;
  userId: string;
  userRole?: 'user' | 'admin';
  userScopes?: string[];
  taskId: string;
  stepIndex: number;
  executionId?: string;
  idempotencyKey?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  approval?: VerifiedApprovalBinding | null;
  /** Enforces user preference requiring approval for medium-risk tools. Never weakens high-risk/destructive policy. */
  requireApprovalForMediumRisk?: boolean;
  /** If true, returns awaiting_approval status instead of throwing when approval is needed. */
  allowApprovalPause?: boolean;
}

export interface ToolExecutionRecord {
  executionId: string;
  idempotencyKey: string | null;
  userId: string;
  taskId: string;
  stepIndex: number;
  toolId: string;
  status: ToolExecutionStatus;
  riskLevel: ToolRiskLevel;
  sanitizedInput: unknown;
  inputHash: string;
  outputSummary: string | null;
  output: unknown;
  error: string | null;
  errorCode: string | null;
  exitCode: number | null;
  retryable: boolean;
  approvalId: string | null;
  sandboxContainerName: string | null;
  startedAt: string | null;
  completedAt: string | null;
  durationMs: number | null;
}

export interface ToolExecutionPersistence {
  findByIdempotencyKey(
    idempotencyKey: string,
    userId: string,
  ): Promise<ToolExecutionRecord | null>;
  findByExecutionId(
    executionId: string,
    userId: string,
  ): Promise<ToolExecutionRecord | null>;
  save(record: ToolExecutionRecord): Promise<ToolExecutionRecord>;
}

export interface ToolEventSink {
  emitToolExecutionStarted(
    ownerUserId: string,
    payload: {
      taskId: string;
      executionId: string;
      toolId: string;
      stepIndex: number;
      riskLevel: ToolRiskLevel;
    },
  ): void;
  emitToolExecutionProgress(
    ownerUserId: string,
    payload: {
      taskId: string;
      executionId: string;
      toolId: string;
      stepIndex: number;
      message: string;
      percent?: number;
      stream?: 'stdout' | 'stderr' | 'status';
    },
  ): void;
  emitToolExecutionCompleted(
    ownerUserId: string,
    payload: {
      taskId: string;
      executionId: string;
      toolId: string;
      stepIndex: number;
      durationMs: number;
      exitCode: number | null;
      outputSummary: string;
    },
  ): void;
  emitToolExecutionFailed(
    ownerUserId: string,
    payload: {
      taskId: string;
      executionId: string;
      toolId: string;
      stepIndex: number;
      status: 'failed' | 'timed_out';
      error: string;
      errorCode: string | null;
      exitCode: number | null;
      durationMs: number;
    },
  ): void;
  emitToolExecutionCancelled(
    ownerUserId: string,
    payload: {
      taskId: string;
      executionId: string;
      toolId: string;
      stepIndex: number;
      reason: string;
    },
  ): void;
  emitSandboxStarted(
    ownerUserId: string,
    payload: {
      taskId: string;
      executionId: string;
      containerName: string;
      language: SandboxLanguage;
      image: string;
    },
  ): void;
  emitSandboxTerminated(
    ownerUserId: string,
    payload: {
      taskId: string;
      executionId: string;
      containerName: string;
      exitCode: number | null;
      timedOut: boolean;
      cancelled: boolean;
      durationMs: number;
    },
  ): void;
}
