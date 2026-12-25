import { randomUUID } from 'node:crypto';
import {
  checkToolPermissions,
  computeInputHash,
  verifyToolApproval,
} from './policy.js';
import type { ToolRegistry } from './registry.js';
import {
  ToolError,
  type ToolEventSink,
  type ToolExecutionPersistence,
  type ToolExecutionRecord,
  type ToolExecutionRequest,
} from './types.js';

const HARD_MAX_TOOL_TIMEOUT_MS = 60_000;

export interface ToolExecutionEngineOptions {
  registry: ToolRegistry;
  persistence: ToolExecutionPersistence;
  eventSink?: ToolEventSink | null;
  getEventSink?: () => ToolEventSink | null;
  hardMaxTimeoutMs?: number;
}

const SECRET_KEY_PATTERN = /(api[-_]?key|secret|token|password|authorization|cookie)/i;

function sanitizeForAudit(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeForAudit);
  }
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(k)) {
      result[k] = '[REDACTED]';
    } else if (k === 'inputFileContent' && typeof v === 'string') {
      result[k] = `[FILE_CONTENT: ${Buffer.byteLength(v, 'utf8')} bytes]`;
    } else {
      result[k] = sanitizeForAudit(v);
    }
  }
  return result;
}

export class ToolExecutionEngine {
  private readonly registry: ToolRegistry;
  private readonly persistence: ToolExecutionPersistence;
  private readonly explicitEventSink?: ToolEventSink | null;
  private readonly getEventSinkFn?: () => ToolEventSink | null;
  private readonly hardMaxTimeoutMs: number;
  private readonly activeControllers = new Map<
    string,
    { userId: string; taskId: string; controller: AbortController }
  >();

  constructor(options: ToolExecutionEngineOptions) {
    this.registry = options.registry;
    this.persistence = options.persistence;
    this.explicitEventSink = options.eventSink;
    this.getEventSinkFn = options.getEventSink;
    this.hardMaxTimeoutMs =
      options.hardMaxTimeoutMs ?? HARD_MAX_TOOL_TIMEOUT_MS;
  }

  private getEventSink(): ToolEventSink | null {
    if (this.explicitEventSink !== undefined) {
      return this.explicitEventSink;
    }
    return this.getEventSinkFn ? this.getEventSinkFn() : null;
  }

  /**
   * Cancels an active execution strictly owned by `userId`.
   */
  cancelExecution(executionId: string, userId: string): boolean {
    const entry = this.activeControllers.get(executionId);
    if (!entry || entry.userId !== userId) {
      return false;
    }
    entry.controller.abort(new Error('Execution cancelled by user'));
    return true;
  }

  /**
   * Cancels all active tool executions belonging to `taskId` and owned by `userId`.
   */
  cancelTaskExecutions(taskId: string, userId: string): number {
    let cancelledCount = 0;
    for (const entry of this.activeControllers.values()) {
      if (entry.taskId === taskId && entry.userId === userId) {
        entry.controller.abort(new Error('Task cancelled by user'));
        cancelledCount += 1;
      }
    }
    return cancelledCount;
  }

  async execute(request: ToolExecutionRequest): Promise<ToolExecutionRecord> {
    const eventSink = this.getEventSink();

    // Idempotency guard: prevent duplicate execution on LangGraph checkpoint replay.
    if (request.idempotencyKey) {
      const existing = await this.persistence.findByIdempotencyKey(
        request.idempotencyKey,
        request.userId,
      );
      if (
        existing &&
        existing.startedAt !== null &&
        (existing.status === 'completed' ||
          existing.status === 'failed' ||
          existing.status === 'cancelled' ||
          existing.status === 'timed_out' ||
          existing.status === 'executing')
      ) {
        return existing;
      }
    }

    const executionId = request.executionId ?? randomUUID();
    const initialInputHash = computeInputHash(request.input);

    // 1. Lookup tool
    const tool = this.registry.getOrThrow(request.toolId);

    // 2. Initial pending -> validating state
    // Do not claim idempotencyKey until execution actually begins so pre-execution
    // validation, permission, or approval denials do not poison future valid attempts.
    let record: ToolExecutionRecord = {
      executionId,
      idempotencyKey: null,
      userId: request.userId,
      taskId: request.taskId,
      stepIndex: request.stepIndex,
      toolId: tool.id,
      status: 'validating',
      riskLevel: tool.riskLevel,
      sanitizedInput: sanitizeForAudit(request.input),
      inputHash: initialInputHash,
      outputSummary: null,
      output: null,
      error: null,
      errorCode: null,
      exitCode: null,
      retryable: false,
      approvalId: null,
      sandboxContainerName: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    };
    await this.persistence.save(record);

    // 3. Zod input validation
    const parsed = tool.inputSchema.safeParse(request.input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      }));
      const nowIso = new Date().toISOString();
      record = {
        ...record,
        status: 'failed',
        error: `Invalid input for tool "${tool.id}".`,
        errorCode: 'TOOL_INPUT_INVALID',
        retryable: false,
        completedAt: nowIso,
        durationMs: 0,
      };
      await this.persistence.save(record);
      throw new ToolError(`Invalid input for tool "${tool.id}".`, {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
        details: issues,
      });
    }

    // Re-hash validated canonical input so approvals bind to exact validated payload.
    const validatedInput = parsed.data;
    const validatedHash = computeInputHash(validatedInput);
    record = {
      ...record,
      sanitizedInput: sanitizeForAudit(validatedInput),
      inputHash: validatedHash,
    };

    // 4. Permission check
    try {
      checkToolPermissions(tool, request);
    } catch (err) {
      const toolErr = err as ToolError;
      record = {
        ...record,
        status: 'failed',
        error: toolErr.message,
        errorCode: toolErr.toolCode,
        retryable: false,
        completedAt: new Date().toISOString(),
        durationMs: 0,
      };
      await this.persistence.save(record);
      throw toolErr;
    }

    // 5. Approval check (exact user + task + step + tool + execution + inputHash)
    let approvalCheck: ReturnType<typeof verifyToolApproval>;
    try {
      approvalCheck = verifyToolApproval(tool, request, validatedHash, executionId);
    } catch (err) {
      const toolErr = err as ToolError;
      record = {
        ...record,
        status: 'failed',
        error: toolErr.message,
        errorCode: toolErr.toolCode,
        retryable: false,
        completedAt: new Date().toISOString(),
        durationMs: 0,
      };
      await this.persistence.save(record);
      throw toolErr;
    }

    if (!approvalCheck.satisfied) {
      record = {
        ...record,
        status: 'awaiting_approval',
        approvalId: approvalCheck.approvalId,
        error: approvalCheck.reason ?? 'Human approval required.',
        errorCode: 'TOOL_APPROVAL_REQUIRED',
      };
      await this.persistence.save(record);

      if (request.allowApprovalPause) {
        return record;
      }

      throw new ToolError(
        approvalCheck.reason ?? `Tool "${tool.id}" requires human approval.`,
        {
          code: 'TOOL_APPROVAL_REQUIRED',
          statusCode: 403,
          retryable: false,
          details: {
            executionId,
            toolId: tool.id,
            inputHash: validatedHash,
          },
        },
      );
    }

    // 6. Execute with bounded timeout & cancellation support
    const timeoutMs = Math.min(
      this.hardMaxTimeoutMs,
      Math.max(100, request.timeoutMs ?? tool.timeoutMs),
    );
    const controller = new AbortController();
    let timedOut = false;
    let cancelled = false;

    const onCallerAbort = () => {
      cancelled = true;
      controller.abort(request.signal?.reason);
    };

    if (request.signal?.aborted) {
      cancelled = true;
      record = {
        ...record,
        status: 'cancelled',
        approvalId: approvalCheck.approvalId,
        error: 'Execution was cancelled before starting.',
        errorCode: 'TOOL_CANCELLED',
        completedAt: new Date().toISOString(),
        durationMs: 0,
      };
      await this.persistence.save(record);
      eventSink?.emitToolExecutionCancelled(request.userId, {
        taskId: request.taskId,
        executionId,
        toolId: tool.id,
        stepIndex: request.stepIndex,
        reason: record.error!,
      });
      return record;
    }

    if (request.signal) {
      request.signal.addEventListener('abort', onCallerAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Tool execution timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const startedAtMs = Date.now();
    this.activeControllers.set(executionId, {
      userId: request.userId,
      taskId: request.taskId,
      controller,
    });

    record = {
      ...record,
      idempotencyKey: request.idempotencyKey ?? null,
      status: 'executing',
      approvalId: approvalCheck.approvalId,
      error: null,
      errorCode: null,
      startedAt: new Date(startedAtMs).toISOString(),
    };
    await this.persistence.save(record);

    eventSink?.emitToolExecutionStarted(request.userId, {
      taskId: request.taskId,
      executionId,
      toolId: tool.id,
      stepIndex: request.stepIndex,
      riskLevel: tool.riskLevel,
    });

    try {
      const result = await tool.execute(validatedInput, {
        executionId,
        userId: request.userId,
        userRole: request.userRole ?? 'user',
        taskId: request.taskId,
        stepIndex: request.stepIndex,
        signal: controller.signal,
        timeoutMs,
        onProgress: (progress) => {
          eventSink?.emitToolExecutionProgress(request.userId, {
            taskId: request.taskId,
            executionId,
            toolId: tool.id,
            stepIndex: request.stepIndex,
            ...progress,
          });
        },
      });

      const durationMs = Math.max(0, Date.now() - startedAtMs);
      const completedAt = new Date().toISOString();

      if (result.success) {
        record = {
          ...record,
          status: 'completed',
          outputSummary: result.outputSummary,
          output: result.output ?? null,
          exitCode: result.exitCode ?? 0,
          sandboxContainerName: result.sandboxContainerName ?? null,
          completedAt,
          durationMs,
        };
        await this.persistence.save(record);

        eventSink?.emitToolExecutionCompleted(request.userId, {
          taskId: request.taskId,
          executionId,
          toolId: tool.id,
          stepIndex: request.stepIndex,
          durationMs,
          exitCode: record.exitCode,
          outputSummary: result.outputSummary,
        });

        return record;
      }

      const terminalStatus =
        result.errorCode === 'TOOL_TIMEOUT'
          ? 'timed_out'
          : result.errorCode === 'TOOL_CANCELLED'
            ? 'cancelled'
            : 'failed';

      record = {
        ...record,
        status: terminalStatus,
        outputSummary: result.outputSummary || null,
        output: result.output ?? null,
        error: result.error ?? 'Tool execution failed.',
        errorCode: result.errorCode ?? 'TOOL_EXECUTION_FAILED',
        exitCode: result.exitCode ?? null,
        retryable: result.retryable ?? false,
        sandboxContainerName: result.sandboxContainerName ?? null,
        completedAt,
        durationMs,
      };
      await this.persistence.save(record);

      if (terminalStatus === 'cancelled') {
        eventSink?.emitToolExecutionCancelled(request.userId, {
          taskId: request.taskId,
          executionId,
          toolId: tool.id,
          stepIndex: request.stepIndex,
          reason: record.error!,
        });
      } else {
        eventSink?.emitToolExecutionFailed(request.userId, {
          taskId: request.taskId,
          executionId,
          toolId: tool.id,
          stepIndex: request.stepIndex,
          status: terminalStatus,
          error: record.error!,
          errorCode: record.errorCode,
          exitCode: record.exitCode,
          durationMs,
        });
      }

      return record;
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAtMs);
      const completedAt = new Date().toISOString();

      if (timedOut) {
        record = {
          ...record,
          status: 'timed_out',
          error: `Tool "${tool.id}" timed out after ${timeoutMs}ms.`,
          errorCode: 'TOOL_TIMEOUT',
          retryable: true,
          completedAt,
          durationMs,
        };
        await this.persistence.save(record);
        eventSink?.emitToolExecutionFailed(request.userId, {
          taskId: request.taskId,
          executionId,
          toolId: tool.id,
          stepIndex: request.stepIndex,
          status: 'timed_out',
          error: record.error!,
          errorCode: record.errorCode,
          exitCode: null,
          durationMs,
        });
        return record;
      }

      if (cancelled || controller.signal.aborted) {
        record = {
          ...record,
          status: 'cancelled',
          error: 'Tool execution was cancelled.',
          errorCode: 'TOOL_CANCELLED',
          retryable: false,
          completedAt,
          durationMs,
        };
        await this.persistence.save(record);
        eventSink?.emitToolExecutionCancelled(request.userId, {
          taskId: request.taskId,
          executionId,
          toolId: tool.id,
          stepIndex: request.stepIndex,
          reason: record.error!,
        });
        return record;
      }

      const toolErr = err instanceof ToolError ? err : null;
      const errMessage =
        err instanceof Error ? err.message : 'Unexpected tool execution error.';

      record = {
        ...record,
        status: 'failed',
        error: errMessage,
        errorCode: toolErr?.toolCode ?? 'TOOL_EXECUTION_FAILED',
        retryable: toolErr?.retryable ?? false,
        completedAt,
        durationMs,
      };
      await this.persistence.save(record);
      eventSink?.emitToolExecutionFailed(request.userId, {
        taskId: request.taskId,
        executionId,
        toolId: tool.id,
        stepIndex: request.stepIndex,
        status: 'failed',
        error: errMessage,
        errorCode: record.errorCode,
        exitCode: null,
        durationMs,
      });
      return record;
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(executionId);
      if (request.signal) {
        request.signal.removeEventListener('abort', onCallerAbort);
      }
    }
  }
}
