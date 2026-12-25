import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ToolExecutionEngine } from '../tools/executionEngine.js';
import { computeInputHash } from '../tools/policy.js';
import { ToolRegistry } from '../tools/registry.js';
import {
  ToolError,
  type ToolDefinition,
  type ToolEventSink,
  type ToolExecutionPersistence,
  type ToolExecutionRecord,
  type VerifiedApprovalBinding,
} from '../tools/types.js';

function createMemoryToolPersistence(): ToolExecutionPersistence & {
  records: Map<string, ToolExecutionRecord>;
} {
  const records = new Map<string, ToolExecutionRecord>();

  return {
    records,
    async findByIdempotencyKey(idempotencyKey, userId) {
      for (const rec of records.values()) {
        if (rec.idempotencyKey === idempotencyKey && rec.userId === userId) {
          return { ...rec };
        }
      }
      return null;
    },
    async findByExecutionId(executionId, userId) {
      const rec = records.get(executionId);
      if (!rec || rec.userId !== userId) return null;
      return { ...rec };
    },
    async save(record) {
      records.set(record.executionId, { ...record });
      return { ...record };
    },
  };
}

function createSpyToolEvents(): ToolEventSink & {
  events: Array<{ name: string; userId: string; payload: unknown }>;
} {
  const events: Array<{ name: string; userId: string; payload: unknown }> = [];
  const push = (name: string) => (userId: string, payload: unknown) => {
    events.push({ name, userId, payload });
  };
  return {
    events,
    emitToolExecutionStarted: push('tool:execution_started'),
    emitToolExecutionProgress: push('tool:execution_progress'),
    emitToolExecutionCompleted: push('tool:execution_completed'),
    emitToolExecutionFailed: push('tool:execution_failed'),
    emitToolExecutionCancelled: push('tool:execution_cancelled'),
    emitSandboxStarted: push('sandbox:started'),
    emitSandboxTerminated: push('sandbox:terminated'),
  };
}

const USER_A = '507f1f77bcf86cd799439011';
const USER_B = '507f1f77bcf86cd799439022';
const TASK_1 = '507f1f77bcf86cd7994390aa';
const TASK_2 = '507f1f77bcf86cd7994390bb';

describe('ToolExecutionEngine (Mocked Unit Tests)', () => {
  it('validates Zod input, executes low-risk tool, redacts secret keys in audit, and emits lifecycle events', async () => {
    const registry = new ToolRegistry();
    const handler = vi.fn(async (input: { target: string; apiKey?: string }, ctx) => {
      ctx.onProgress?.({ message: 'working', percent: 50, stream: 'status' });
      return {
        success: true,
        outputSummary: `Processed ${input.target}`,
        output: { ok: true },
        exitCode: 0,
      };
    });

    registry.register({
      id: 'demo.process',
      name: 'Process Demo',
      description: 'Validates and processes target.',
      inputSchema: z.object({
        target: z.string().min(2),
        apiKey: z.string().optional(),
      }),
      riskLevel: 'low',
      permissions: {
        allowedRoles: ['user', 'admin'],
        scopes: [],
        requiresApproval: false,
        requiresSandbox: false,
        allowExternal: false,
        destructive: false,
        productionImpact: false,
      },
      timeoutMs: 5000,
      execute: handler,
    } satisfies ToolDefinition<z.ZodObject<{ target: z.ZodString; apiKey: z.ZodOptional<z.ZodString> }>>);

    const persistence = createMemoryToolPersistence();
    const events = createSpyToolEvents();
    const engine = new ToolExecutionEngine({
      registry,
      persistence,
      eventSink: events,
    });

    // Rejects invalid input
    await expect(
      engine.execute({
        toolId: 'demo.process',
        input: { target: 'x' },
        userId: USER_A,
        taskId: TASK_1,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_INPUT_INVALID' });

    expect(handler).not.toHaveBeenCalled();

    // Succeeds on valid input & redacts secret field in audit log
    const rec = await engine.execute({
      toolId: 'demo.process',
      input: { target: 'report.txt', apiKey: 'should-be-redacted' },
      userId: USER_A,
      taskId: TASK_1,
      stepIndex: 0,
    });

    expect(rec.status).toBe('completed');
    expect(rec.exitCode).toBe(0);
    expect(rec.durationMs).toBeGreaterThanOrEqual(0);
    expect((rec.sanitizedInput as Record<string, unknown>).apiKey).toBe('[REDACTED]');
    expect(events.events.map((e) => e.name)).toEqual([
      'tool:execution_started',
      'tool:execution_progress',
      'tool:execution_completed',
    ]);
    expect(events.events.every((e) => e.userId === USER_A)).toBe(true);
  });

  it('enforces role and fail-closed scope permissions (missing, empty, insufficient, authorized)', async () => {
    const registry = new ToolRegistry();
    const adminToolSpy = vi.fn(async () => ({
      success: true,
      outputSummary: 'Rotated',
      exitCode: 0,
    }));
    const scopedUserToolSpy = vi.fn(async () => ({
      success: true,
      outputSummary: 'Executed scoped tool',
      exitCode: 0,
    }));

    registry.register({
      id: 'admin.rotate_keys',
      name: 'Rotate Keys',
      description: 'Admin-only action.',
      inputSchema: z.object({ service: z.string() }),
      riskLevel: 'high',
      permissions: {
        allowedRoles: ['admin'],
        scopes: ['security:write'],
        requiresApproval: true,
        requiresSandbox: false,
        allowExternal: false,
        destructive: false,
        productionImpact: true,
      },
      timeoutMs: 5000,
      execute: adminToolSpy,
    });

    registry.register({
      id: 'scoped.run',
      name: 'Scoped Tool',
      description: 'Requires sandbox:execute scope.',
      inputSchema: z.object({}),
      riskLevel: 'low',
      permissions: {
        allowedRoles: ['user', 'admin'],
        scopes: ['sandbox:execute'],
        requiresApproval: false,
        requiresSandbox: false,
        allowExternal: false,
        destructive: false,
        productionImpact: false,
      },
      timeoutMs: 5000,
      execute: scopedUserToolSpy,
    });

    const engine = new ToolExecutionEngine({
      registry,
      persistence: createMemoryToolPersistence(),
    });

    // Role mismatch rejected
    await expect(
      engine.execute({
        toolId: 'admin.rotate_keys',
        input: { service: 'api' },
        userId: USER_A,
        userRole: 'user',
        userScopes: ['security:write'],
        taskId: TASK_1,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_PERMISSION_DENIED' });

    // Missing scopes MUST fail closed (never silently bypass!)
    await expect(
      engine.execute({
        toolId: 'scoped.run',
        input: {},
        userId: USER_A,
        userRole: 'user',
        taskId: TASK_1,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_PERMISSION_DENIED' });

    // Empty scopes array MUST fail closed
    await expect(
      engine.execute({
        toolId: 'scoped.run',
        input: {},
        userId: USER_A,
        userRole: 'user',
        userScopes: [],
        taskId: TASK_1,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_PERMISSION_DENIED' });

    // Insufficient scopes rejected
    await expect(
      engine.execute({
        toolId: 'admin.rotate_keys',
        input: { service: 'api' },
        userId: USER_A,
        userRole: 'admin',
        userScopes: ['security:read'],
        taskId: TASK_1,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_PERMISSION_DENIED' });

    // Authorized scope succeeds
    const ok = await engine.execute({
      toolId: 'scoped.run',
      input: {},
      userId: USER_A,
      userRole: 'user',
      userScopes: ['sandbox:execute'],
      taskId: TASK_1,
      stepIndex: 0,
    });
    expect(ok.status).toBe('completed');
    expect(scopedUserToolSpy).toHaveBeenCalledTimes(1);
    expect(adminToolSpy).not.toHaveBeenCalled();

    // Another user without the scope cannot borrow USER_A's permission
    await expect(
      engine.execute({
        toolId: 'scoped.run',
        input: {},
        userId: USER_B,
        userRole: 'user',
        userScopes: ['tools:read'],
        taskId: TASK_2,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_PERMISSION_DENIED' });
  });

  it('enforces exact HITL approval binding (missing, rejected, expired, mismatched, tampered input, valid)', async () => {
    const registry = new ToolRegistry();
    const executeSpy = vi.fn(async () => ({
      success: true,
      outputSummary: 'Deleted record safely',
      exitCode: 0,
    }));

    registry.register({
      id: 'data.delete_record',
      name: 'Delete Record',
      description: 'Destructive delete requiring approval.',
      inputSchema: z.object({ recordId: z.string().min(1) }),
      riskLevel: 'high',
      permissions: {
        allowedRoles: ['user', 'admin'],
        scopes: [],
        requiresApproval: true,
        requiresSandbox: false,
        allowExternal: false,
        destructive: true,
        productionImpact: false,
      },
      timeoutMs: 5000,
      execute: executeSpy,
    });

    const engine = new ToolExecutionEngine({
      registry,
      persistence: createMemoryToolPersistence(),
    });

    const input = { recordId: 'rec-42' };
    const validHash = computeInputHash(input);
    const executionId = 'exec-bound-1';

    const baseApproval: VerifiedApprovalBinding = {
      approvalId: 'appr-1',
      userId: USER_A,
      taskId: TASK_1,
      stepIndex: 2,
      toolId: 'data.delete_record',
      executionId,
      inputHash: validHash,
      status: 'approved',
      expiresAt: new Date(Date.now() + 60_000),
    };

    // Missing approval
    await expect(
      engine.execute({
        toolId: 'data.delete_record',
        input,
        userId: USER_A,
        taskId: TASK_1,
        stepIndex: 2,
        executionId,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_REQUIRED' });

    // Rejected approval
    await expect(
      engine.execute({
        toolId: 'data.delete_record',
        input,
        userId: USER_A,
        taskId: TASK_1,
        stepIndex: 2,
        executionId,
        approval: { ...baseApproval, status: 'rejected', decisionNote: 'Do not delete' },
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });

    // Expired approval
    await expect(
      engine.execute({
        toolId: 'data.delete_record',
        input,
        userId: USER_A,
        taskId: TASK_1,
        stepIndex: 2,
        executionId,
        approval: { ...baseApproval, expiresAt: new Date(Date.now() - 5_000) },
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });

    // Mismatched user
    await expect(
      engine.execute({
        toolId: 'data.delete_record',
        input,
        userId: USER_B,
        taskId: TASK_1,
        stepIndex: 2,
        executionId,
        approval: baseApproval,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });

    // Mismatched task
    await expect(
      engine.execute({
        toolId: 'data.delete_record',
        input,
        userId: USER_A,
        taskId: TASK_2,
        stepIndex: 2,
        executionId,
        approval: baseApproval,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });

    // Mismatched executionId
    await expect(
      engine.execute({
        toolId: 'data.delete_record',
        input,
        userId: USER_A,
        taskId: TASK_1,
        stepIndex: 2,
        executionId: 'exec-other',
        approval: baseApproval,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });

    // Tampered input hash
    await expect(
      engine.execute({
        toolId: 'data.delete_record',
        input: { recordId: 'rec-999' },
        userId: USER_A,
        taskId: TASK_1,
        stepIndex: 2,
        executionId,
        approval: baseApproval,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_INVALID' });

    expect(executeSpy).not.toHaveBeenCalled();

    // Exact valid approval succeeds
    const rec = await engine.execute({
      toolId: 'data.delete_record',
      input,
      userId: USER_A,
      taskId: TASK_1,
      stepIndex: 2,
      executionId,
      approval: baseApproval,
    });

    expect(rec.status).toBe('completed');
    expect(rec.approvalId).toBe('appr-1');
    expect(executeSpy).toHaveBeenCalledTimes(1);
  });

  it('handles execution failures, timeouts, and user-scoped cancellation', async () => {
    const registry = new ToolRegistry();
    registry.register({
      id: 'demo.fail',
      name: 'Failing Tool',
      description: 'Always fails.',
      inputSchema: z.object({}),
      riskLevel: 'low',
      permissions: {
        allowedRoles: ['user', 'admin'],
        scopes: [],
        requiresApproval: false,
        requiresSandbox: false,
        allowExternal: false,
        destructive: false,
        productionImpact: false,
      },
      timeoutMs: 5000,
      execute: async () => ({
        success: false,
        outputSummary: 'Failed',
        error: 'Simulated failure',
        errorCode: 'TOOL_EXECUTION_FAILED',
        exitCode: 1,
        retryable: true,
      }),
    });

    registry.register({
      id: 'demo.slow',
      name: 'Slow Tool',
      description: 'Blocks until aborted.',
      inputSchema: z.object({}),
      riskLevel: 'low',
      permissions: {
        allowedRoles: ['user', 'admin'],
        scopes: [],
        requiresApproval: false,
        requiresSandbox: false,
        allowExternal: false,
        destructive: false,
        productionImpact: false,
      },
      timeoutMs: 5000,
      execute: async (_input, ctx) =>
        new Promise<never>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new Error('Aborted')));
        }),
    });

    const engine = new ToolExecutionEngine({
      registry,
      persistence: createMemoryToolPersistence(),
      eventSink: createSpyToolEvents(),
    });

    const failed = await engine.execute({
      toolId: 'demo.fail',
      input: {},
      userId: USER_A,
      taskId: TASK_1,
      stepIndex: 0,
    });
    expect(failed.status).toBe('failed');
    expect(failed.exitCode).toBe(1);
    expect(failed.retryable).toBe(true);

    const timedOut = await engine.execute({
      toolId: 'demo.slow',
      input: {},
      userId: USER_A,
      taskId: TASK_1,
      stepIndex: 1,
      timeoutMs: 100,
    });
    expect(timedOut.status).toBe('timed_out');
    expect(timedOut.errorCode).toBe('TOOL_TIMEOUT');

    // User isolation on cancellation
    const execPromise = engine.execute({
      toolId: 'demo.slow',
      input: {},
      userId: USER_A,
      taskId: TASK_1,
      stepIndex: 2,
      executionId: 'exec-cancel-1',
      timeoutMs: 5000,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(engine.cancelExecution('exec-cancel-1', USER_B)).toBe(false);
    expect(engine.cancelExecution('exec-cancel-1', USER_A)).toBe(true);

    const cancelled = await execPromise;
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.errorCode).toBe('TOOL_CANCELLED');
  });

  it('guarantees idempotency and prevents duplicate side effects on replay', async () => {
    const registry = new ToolRegistry();
    let sideEffects = 0;
    registry.register({
      id: 'demo.side_effect',
      name: 'Side Effect Tool',
      description: 'Counts executions.',
      inputSchema: z.object({ value: z.number() }),
      riskLevel: 'low',
      permissions: {
        allowedRoles: ['user', 'admin'],
        scopes: [],
        requiresApproval: false,
        requiresSandbox: false,
        allowExternal: false,
        destructive: false,
        productionImpact: false,
      },
      timeoutMs: 5000,
      execute: async (input) => {
        sideEffects += 1;
        return {
          success: true,
          outputSummary: `Executed with ${(input as { value: number }).value}`,
          output: { sideEffects },
        };
      },
    });

    const persistence = createMemoryToolPersistence();
    const engine = new ToolExecutionEngine({ registry, persistence });

    const first = await engine.execute({
      toolId: 'demo.side_effect',
      input: { value: 7 },
      userId: USER_A,
      taskId: TASK_1,
      stepIndex: 0,
      idempotencyKey: `${TASK_1}:step:0:attempt:1`,
    });
    const replay = await engine.execute({
      toolId: 'demo.side_effect',
      input: { value: 7 },
      userId: USER_A,
      taskId: TASK_1,
      stepIndex: 0,
      idempotencyKey: `${TASK_1}:step:0:attempt:1`,
    });

    expect(sideEffects).toBe(1);
    expect(replay.executionId).toBe(first.executionId);
    expect(replay.status).toBe('completed');

    // Different user has isolated persistence namespace
    const otherUser = await persistence.findByExecutionId(first.executionId, USER_B);
    expect(otherUser).toBeNull();
  });

  it('rejects unknown tools without running handlers', async () => {
    const engine = new ToolExecutionEngine({
      registry: new ToolRegistry(),
      persistence: createMemoryToolPersistence(),
    });

    try {
      await engine.execute({
        toolId: 'does.not_exist',
        input: {},
        userId: USER_A,
        taskId: TASK_1,
        stepIndex: 0,
      });
      expect.fail('Expected TOOL_NOT_REGISTERED');
    } catch (err) {
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).toolCode).toBe('TOOL_NOT_REGISTERED');
    }
  });
});
