import { z } from 'zod';
import { accumulateUsage, createUnavailableUsage } from '../llm/usage.js';
import {
  PRODUCTIVITY_ITEM_TYPES,
  PRODUCTIVITY_PRIORITIES,
  PRODUCTIVITY_STATUSES,
} from '../models/index.js';
import { ToolError } from '../tools/types.js';
import {
  buildApprovalPauseResult,
  type AgentCapabilities,
  type AgentExecutionContext,
  type AgentStepResult,
  type SpecialistAgent,
} from './types.js';

const productivityActionPlanSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('create_item'),
    type: z.enum(PRODUCTIVITY_ITEM_TYPES).default('task'),
    title: z.string().trim().min(1).max(200),
    description: z.string().trim().max(4000).default(''),
    priority: z.enum(PRODUCTIVITY_PRIORITIES).default('medium'),
    dueAt: z.string().trim().nullable().optional(),
    timezone: z.string().trim().nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(15).default([]),
  }),
  z.object({
    action: z.literal('list_items'),
    type: z.enum(PRODUCTIVITY_ITEM_TYPES).optional(),
    status: z.enum(PRODUCTIVITY_STATUSES).optional(),
    priority: z.enum(PRODUCTIVITY_PRIORITIES).optional(),
    search: z.string().trim().max(100).optional(),
    dueFrom: z.string().trim().optional(),
    dueTo: z.string().trim().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  z.object({
    action: z.literal('update_item'),
    itemId: z.string().trim().min(1),
    title: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(4000).optional(),
    status: z.enum(PRODUCTIVITY_STATUSES).optional(),
    priority: z.enum(PRODUCTIVITY_PRIORITIES).optional(),
    dueAt: z.string().trim().nullable().optional(),
    timezone: z.string().trim().nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
  }),
  z.object({
    action: z.literal('get_summary'),
    window: z.enum(['daily', 'weekly']).default('daily'),
    referenceDate: z.string().trim().optional(),
    timezone: z.string().trim().default('UTC'),
  }),
  z.object({
    action: z.literal('delete_item'),
    itemId: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal('bulk_delete_items'),
    itemIds: z.array(z.string().trim().min(1)).min(1).max(50),
  }),
]);

const ACTION_TO_TOOL_ID: Record<
  z.output<typeof productivityActionPlanSchema>['action'],
  string
> = {
  create_item: 'productivity.create_item',
  list_items: 'productivity.list_items',
  update_item: 'productivity.update_item',
  get_summary: 'productivity.get_summary',
  delete_item: 'productivity.delete_item',
  bulk_delete_items: 'productivity.bulk_delete_items',
};

/**
 * Specialised Productivity & Automation Agent (`'Productivity'`).
 *
 * - Converts natural-language instructions into validated structured tool actions
 *   via the provider-agnostic `LLMProvider` interface.
 * - Executes EVERY action strictly through `ToolExecutionEngine` with user
 *   scopes (`productivity:read` / `productivity:write`), ownership checks, and
 *   HITL approval for destructive actions (`delete_item`, `bulk_delete_items`).
 * - Never invents deadlines or fabricates stored task data.
 * - Clearly reports that reminder notifications are persisted as `not_scheduled`
 *   until a background scheduler exists.
 */
export class ProductivityAgent implements SpecialistAgent {
  public readonly name = 'Productivity' as const;

  getCapabilities(): AgentCapabilities {
    return {
      name: this.name,
      description:
        'Manages user-scoped tasks, notes, and reminder records with explicit timezone-aware deadlines, search/filtering, deterministic daily/weekly summaries, and approval-gated deletions.',
      supportedRiskLevels: ['low', 'medium', 'high'],
      requiresSandbox: false,
    };
  }

  async executeStep(context: AgentExecutionContext): Promise<AgentStepResult> {
    if (!context.toolExecutor) {
      return {
        success: false,
        outputSummary: 'Tool execution engine is unavailable for ProductivityAgent.',
        error:
          'ProductivityAgent requires ToolExecutionEngine to execute productivity tools.',
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: false,
      };
    }

    let totalUsage = createUnavailableUsage();

    // 1. Parse instruction into a validated structured action
    let plannedAction: z.output<typeof productivityActionPlanSchema>;
    try {
      const planRes = await context.llmProvider.generateStructured({
        messages: [
          {
            role: 'system',
            content: [
              'Convert the user instruction into ONE structured productivity action JSON object.',
              'Valid actions: create_item, list_items, update_item, get_summary, delete_item, bulk_delete_items.',
              'NEVER invent a dueAt deadline if the user did not explicitly provide one (omit or set dueAt=null).',
              'When dueAt/dueFrom/dueTo/referenceDate IS provided, include explicit ISO-8601 timezone offset (Z or ±HH:MM).',
              'Never invent itemIds; only use explicit IDs present in the instruction or step input.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: JSON.stringify({
              objective: context.objective,
              stepTitle: context.step.title,
              stepDescription: context.step.description,
              toolInput: context.step.toolInput ?? null,
            }),
          },
        ],
        schema: productivityActionPlanSchema,
        schemaName: 'ProductivityAction',
        temperature: 0.1,
        timeoutMs: Math.min(context.remainingDurationMs, 20_000),
        signal: context.signal,
      });
      totalUsage = accumulateUsage(totalUsage, planRes.usage);
      plannedAction = planRes.data;
    } catch (err) {
      return {
        success: false,
        outputSummary: 'Failed to translate instruction into a valid productivity action.',
        error:
          err instanceof Error
            ? err.message
            : 'Invalid structured productivity action.',
        errorCode: 'TOOL_INPUT_INVALID',
        retryable: false,
        usage: totalUsage,
      };
    }

    const toolId = ACTION_TO_TOOL_ID[plannedAction.action];
    const { action: _action, ...toolInput } = plannedAction;
    void _action;

    // 2. Execute strictly via ToolExecutionEngine (enforces Zod, scopes, ownership, approval)
    try {
      const record = await context.toolExecutor.execute({
        toolId,
        input: toolInput,
        userId: context.userId,
        userRole: context.userRole,
        userScopes: context.userScopes,
        taskId: context.taskId,
        stepIndex: context.step.stepIndex,
        executionId:
          context.approval?.toolId === toolId && context.approval.executionId
            ? context.approval.executionId
            : undefined,
        idempotencyKey: `${context.taskId}:step:${context.step.stepIndex}:attempt:${context.attempt}:${toolId}`,
        timeoutMs: Math.min(context.remainingDurationMs, 10_000),
        signal: context.signal,
        approval: context.approval?.toolId === toolId ? context.approval : null,
        requireApprovalForMediumRisk: context.requireApprovalForMediumRisk,
        allowApprovalPause: context.allowApprovalPause,
      });

      if (record.status === 'awaiting_approval') {
        return buildApprovalPauseResult(record, totalUsage);
      }

      if (record.status !== 'completed') {
        return {
          success: false,
          outputSummary:
            record.outputSummary ?? `Tool "${toolId}" did not complete.`,
          error:
            record.error ??
            `Tool "${toolId}" finished with status "${record.status}".`,
          errorCode: record.errorCode ?? 'TOOL_EXECUTION_FAILED',
          retryable: record.retryable,
          usage: totalUsage,
          toolName: toolId,
        };
      }

      return {
        success: true,
        outputSummary: record.outputSummary ?? `Executed ${toolId}.`,
        output: {
          action: plannedAction.action,
          toolId,
          executionId: record.executionId,
          data: record.output,
        },
        usage: totalUsage,
        toolName: toolId,
      };
    } catch (err) {
      const toolErr = err instanceof ToolError ? err : null;
      const msg =
        err instanceof Error ? err.message : 'Productivity tool execution failed.';
      return {
        success: false,
        outputSummary: msg,
        error: msg,
        errorCode: toolErr?.toolCode ?? 'TOOL_EXECUTION_FAILED',
        retryable: toolErr?.retryable ?? false,
        usage: totalUsage,
        toolName: toolId,
      };
    }
  }
}
