import { z } from 'zod';
import {
  PRODUCTIVITY_ITEM_TYPES,
  PRODUCTIVITY_PRIORITIES,
  PRODUCTIVITY_STATUSES,
} from '../../../models/index.js';
import { ToolError, type ToolDefinition } from '../../types.js';
import {
  computeProductivitySummary,
  type ProductivityItemRepository,
} from './productivityRepository.js';

const ISO_WITH_TZ_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export const isoDateWithTimezoneSchema = z
  .string()
  .trim()
  .refine(
    (value) => ISO_WITH_TZ_REGEX.test(value) && !Number.isNaN(Date.parse(value)),
    {
      message:
        'Date must be a valid ISO-8601 timestamp with an explicit timezone offset (e.g. 2026-12-31T15:00:00Z or +05:30).',
    },
  );

export const objectIdSchema = z
  .string()
  .trim()
  .regex(/^[a-f\d]{24}$/i, 'Invalid identifier format');

export const createProductivityItemSchema = z.object({
  type: z.enum(PRODUCTIVITY_ITEM_TYPES).default('task'),
  title: z.string().trim().min(1, 'Title is required').max(200),
  description: z.string().trim().max(4000).default(''),
  priority: z.enum(PRODUCTIVITY_PRIORITIES).default('medium'),
  dueAt: isoDateWithTimezoneSchema.nullable().optional(),
  timezone: z.string().trim().min(1).max(64).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(15).default([]),
});

export const listProductivityItemsSchema = z.object({
  type: z.enum(PRODUCTIVITY_ITEM_TYPES).optional(),
  status: z.enum(PRODUCTIVITY_STATUSES).optional(),
  priority: z.enum(PRODUCTIVITY_PRIORITIES).optional(),
  search: z.string().trim().max(100).optional(),
  dueFrom: isoDateWithTimezoneSchema.optional(),
  dueTo: isoDateWithTimezoneSchema.optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

export const updateProductivityItemSchema = z.object({
  itemId: objectIdSchema,
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(4000).optional(),
  status: z.enum(PRODUCTIVITY_STATUSES).optional(),
  priority: z.enum(PRODUCTIVITY_PRIORITIES).optional(),
  dueAt: isoDateWithTimezoneSchema.nullable().optional(),
  timezone: z.string().trim().min(1).max(64).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
});

export const summaryProductivitySchema = z.object({
  window: z.enum(['daily', 'weekly']).default('daily'),
  referenceDate: isoDateWithTimezoneSchema.optional(),
  timezone: z.string().trim().min(1).max(64).default('UTC'),
});

export const deleteProductivityItemSchema = z.object({
  itemId: objectIdSchema,
});

export const bulkDeleteProductivityItemsSchema = z.object({
  itemIds: z.array(objectIdSchema).min(1).max(50),
});

export interface ProductivityToolsOptions {
  repository: ProductivityItemRepository;
}

const REMINDER_UNSCHEDULED_NOTE =
  'Reminder saved without a dueAt timestamp; provide an explicit timezone-aware ISO dueAt to schedule delivery (notificationStatus="not_scheduled").';

export function createProductivityCreateItemTool(
  options: ProductivityToolsOptions,
): ToolDefinition<typeof createProductivityItemSchema> {
  return {
    id: 'productivity.create_item',
    name: 'Create Productivity Item',
    description:
      'Creates a user-scoped task, note, or reminder record in MongoDB. Requires explicit timezone-aware ISO dates when dueAt is provided.',
    inputSchema: createProductivityItemSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['productivity:write'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const dueDate = input.dueAt ? new Date(input.dueAt) : null;
      const isReminder = input.type === 'reminder';
      const isScheduled = isReminder && dueDate !== null;

      const created = await options.repository.create({
        userId: context.userId,
        type: input.type,
        title: input.title,
        description: input.description,
        priority: input.priority,
        status: 'pending',
        dueAt: dueDate,
        timezone: input.timezone ?? (input.dueAt ? 'explicit-offset' : null),
        notificationStatus: isReminder
          ? isScheduled
            ? 'scheduled'
            : 'not_scheduled'
          : 'none',
        tags: input.tags,
      });

      return {
        success: true,
        outputSummary: isReminder
          ? isScheduled
            ? `Scheduled reminder "${created.title}" for ${created.dueAt} (notificationStatus="scheduled").`
            : `Saved reminder "${created.title}". ${REMINDER_UNSCHEDULED_NOTE}`
          : `Created ${created.type} "${created.title}" (priority: ${created.priority}).`,
        output: {
          item: created,
          ...(isReminder && !isScheduled
            ? { limitationNotice: REMINDER_UNSCHEDULED_NOTE }
            : {}),
        },
        exitCode: 0,
      };
    },
  };
}

export function createProductivityListItemsTool(
  options: ProductivityToolsOptions,
): ToolDefinition<typeof listProductivityItemsSchema> {
  return {
    id: 'productivity.list_items',
    name: 'List & Filter Productivity Items',
    description:
      'Lists and filters user-scoped tasks, notes, and reminders by type, status, priority, search text, and explicit ISO date range.',
    inputSchema: listProductivityItemsSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['productivity:read'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const dueFrom = input.dueFrom ? new Date(input.dueFrom) : undefined;
      const dueTo = input.dueTo ? new Date(input.dueTo) : undefined;

      if (dueFrom && dueTo && dueFrom.getTime() > dueTo.getTime()) {
        throw new ToolError('dueFrom must be earlier than or equal to dueTo.', {
          code: 'TOOL_INPUT_INVALID',
          statusCode: 400,
          retryable: false,
        });
      }

      const items = await options.repository.listByUser(context.userId, {
        type: input.type,
        status: input.status,
        priority: input.priority,
        search: input.search,
        dueFrom,
        dueTo,
        limit: input.limit,
      });

      return {
        success: true,
        outputSummary: `Found ${items.length} matching productivity item(s).`,
        output: {
          count: items.length,
          items,
        },
        exitCode: 0,
      };
    },
  };
}

export function createProductivityUpdateItemTool(
  options: ProductivityToolsOptions,
): ToolDefinition<typeof updateProductivityItemSchema> {
  return {
    id: 'productivity.update_item',
    name: 'Update Productivity Item',
    description:
      'Updates a user-scoped task, note, or reminder (title, description, status, priority, dueAt, timezone, tags).',
    inputSchema: updateProductivityItemSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['productivity:write'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const existing = await options.repository.findById(
        context.userId,
        input.itemId,
      );
      if (!existing) {
        throw new ToolError('Productivity item not found.', {
          code: 'TOOL_EXECUTION_FAILED',
          statusCode: 404,
          retryable: false,
        });
      }

      const patch: Parameters<ProductivityItemRepository['updateById']>[2] = {};
      if (input.title !== undefined) patch.title = input.title;
      if (input.description !== undefined) patch.description = input.description;
      if (input.status !== undefined) {
        patch.status = input.status;
        patch.completedAt = input.status === 'completed' ? new Date() : null;
        if (
          existing.type === 'reminder' &&
          (input.status === 'cancelled' || input.status === 'completed')
        ) {
          patch.notificationStatus = 'cancelled';
        }
      }
      if (input.priority !== undefined) patch.priority = input.priority;
      if (input.dueAt !== undefined) {
        patch.dueAt = input.dueAt ? new Date(input.dueAt) : null;
        if (existing.type === 'reminder') {
          const nextStatus = input.status ?? existing.status;
          const active = nextStatus === 'pending' || nextStatus === 'in_progress';
          patch.notificationStatus =
            active && patch.dueAt ? 'scheduled' : active ? 'not_scheduled' : 'cancelled';
          patch.claimedAt = null;
          patch.claimedBy = null;
          patch.deliveredAt = null;
        }
      }
      if (input.timezone !== undefined) patch.timezone = input.timezone;
      if (input.tags !== undefined) patch.tags = input.tags;

      const updated = await options.repository.updateById(
        context.userId,
        input.itemId,
        patch,
      );

      if (!updated) {
        throw new ToolError('Productivity item not found.', {
          code: 'TOOL_EXECUTION_FAILED',
          statusCode: 404,
          retryable: false,
        });
      }

      return {
        success: true,
        outputSummary: `Updated "${updated.title}" (status: ${updated.status}, priority: ${updated.priority}).`,
        output: { item: updated },
        exitCode: 0,
      };
    },
  };
}

export function createProductivitySummaryTool(
  options: ProductivityToolsOptions,
): ToolDefinition<typeof summaryProductivitySchema> {
  return {
    id: 'productivity.get_summary',
    name: 'Productivity Summary',
    description:
      'Computes deterministic daily or weekly productivity statistics from the user’s stored records.',
    inputSchema: summaryProductivitySchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['productivity:read'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const items = await options.repository.listByUser(context.userId, {
        limit: 200,
      });
      const referenceDate = input.referenceDate
        ? new Date(input.referenceDate)
        : new Date();
      const summary = computeProductivitySummary(items, {
        window: input.window,
        referenceDate,
        timezone: input.timezone,
      });

      return {
        success: true,
        outputSummary: `Computed ${summary.window} summary across ${summary.totalItems} item(s) (${summary.completedCount} completed, ${summary.overdueCount} overdue).`,
        output: { summary },
        exitCode: 0,
      };
    },
  };
}

export function createProductivityDeleteItemTool(
  options: ProductivityToolsOptions,
): ToolDefinition<typeof deleteProductivityItemSchema> {
  return {
    id: 'productivity.delete_item',
    name: 'Delete Productivity Item',
    description:
      'Permanently deletes a single user-scoped productivity item. Requires explicit human approval.',
    inputSchema: deleteProductivityItemSchema,
    riskLevel: 'high',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['productivity:write'],
      requiresApproval: true,
      requiresSandbox: false,
      allowExternal: false,
      destructive: true,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const deleted = await options.repository.deleteById(
        context.userId,
        input.itemId,
      );

      if (!deleted) {
        throw new ToolError('Productivity item not found.', {
          code: 'TOOL_EXECUTION_FAILED',
          statusCode: 404,
          retryable: false,
        });
      }

      return {
        success: true,
        outputSummary: `Deleted productivity item "${input.itemId}".`,
        output: { itemId: input.itemId, deleted: true },
        exitCode: 0,
      };
    },
  };
}

export function createProductivityBulkDeleteTool(
  options: ProductivityToolsOptions,
): ToolDefinition<typeof bulkDeleteProductivityItemsSchema> {
  return {
    id: 'productivity.bulk_delete_items',
    name: 'Bulk Delete Productivity Items',
    description:
      'Permanently deletes multiple user-scoped productivity items. Requires explicit human approval.',
    inputSchema: bulkDeleteProductivityItemsSchema,
    riskLevel: 'high',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['productivity:write'],
      requiresApproval: true,
      requiresSandbox: false,
      allowExternal: false,
      destructive: true,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const deletedCount = await options.repository.bulkDeleteByIds(
        context.userId,
        input.itemIds,
      );

      return {
        success: true,
        outputSummary: `Deleted ${deletedCount} of ${input.itemIds.length} requested productivity item(s).`,
        output: {
          requestedCount: input.itemIds.length,
          deletedCount,
        },
        exitCode: 0,
      };
    },
  };
}
