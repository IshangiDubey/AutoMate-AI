import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireScope } from '../middleware/auth.js';
import { requireDatabase } from '../middleware/requireDb.js';
import { validateRequest } from '../middleware/validate.js';
import {
  PRODUCTIVITY_ITEM_TYPES,
  PRODUCTIVITY_PRIORITIES,
  PRODUCTIVITY_STATUSES,
} from '../models/index.js';
import {
  MongoProductivityItemRepository,
  computeProductivitySummary,
  isoDateWithTimezoneSchema,
} from '../tools/index.js';
import { NotFoundError } from '../utils/errors.js';

const router = Router();
const repository = new MongoProductivityItemRepository();

const objectIdParamSchema = z.object({
  id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid productivity item ID format'),
});

const createBodySchema = z.object({
  type: z.enum(PRODUCTIVITY_ITEM_TYPES).default('task'),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000).default(''),
  priority: z.enum(PRODUCTIVITY_PRIORITIES).default('medium'),
  dueAt: isoDateWithTimezoneSchema.nullable().optional(),
  timezone: z.string().trim().min(1).max(64).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(15).default([]),
});

const updateBodySchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(4000).optional(),
  status: z.enum(PRODUCTIVITY_STATUSES).optional(),
  priority: z.enum(PRODUCTIVITY_PRIORITIES).optional(),
  dueAt: isoDateWithTimezoneSchema.nullable().optional(),
  timezone: z.string().trim().min(1).max(64).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
});

const listQuerySchema = z.object({
  type: z.enum(PRODUCTIVITY_ITEM_TYPES).optional(),
  status: z.enum(PRODUCTIVITY_STATUSES).optional(),
  priority: z.enum(PRODUCTIVITY_PRIORITIES).optional(),
  search: z.string().trim().max(100).optional(),
  dueFrom: isoDateWithTimezoneSchema.optional(),
  dueTo: isoDateWithTimezoneSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const summaryQuerySchema = z.object({
  window: z.enum(['daily', 'weekly']).default('daily'),
  referenceDate: isoDateWithTimezoneSchema.optional(),
  timezone: z.string().trim().min(1).max(64).default('UTC'),
});

router.use(requireDatabase, requireAuth);

router.get(
  '/summary',
  requireScope('productivity:read'),
  validateRequest({ query: summaryQuerySchema }),
  async (req, res) => {
    const query = (res.locals.validated?.query ?? {
      window: 'daily',
      timezone: 'UTC',
    }) as z.infer<typeof summaryQuerySchema>;

    const items = await repository.listByUser(req.user!.id, { limit: 200 });
    const summary = computeProductivitySummary(items, {
      window: query.window,
      referenceDate: query.referenceDate
        ? new Date(query.referenceDate)
        : new Date(),
      timezone: query.timezone,
    });

    res.status(200).json({
      success: true,
      summary,
    });
  },
);

router.get(
  '/',
  requireScope('productivity:read'),
  validateRequest({ query: listQuerySchema }),
  async (req, res) => {
    const query = (res.locals.validated?.query ?? {}) as z.infer<
      typeof listQuerySchema
    >;

    const items = await repository.listByUser(req.user!.id, {
      type: query.type,
      status: query.status,
      priority: query.priority,
      search: query.search,
      dueFrom: query.dueFrom ? new Date(query.dueFrom) : undefined,
      dueTo: query.dueTo ? new Date(query.dueTo) : undefined,
      limit: query.limit,
    });

    res.status(200).json({
      success: true,
      items,
    });
  },
);

router.post(
  '/',
  requireScope('productivity:write'),
  validateRequest({ body: createBodySchema }),
  async (req, res) => {
    const body = res.locals.validated!.body as z.infer<typeof createBodySchema>;

    const dueAt = body.dueAt ? new Date(body.dueAt) : null;
    const isReminder = body.type === 'reminder';
    const isScheduled = isReminder && dueAt !== null;

    const created = await repository.create({
      userId: req.user!.id,
      type: body.type,
      title: body.title,
      description: body.description,
      priority: body.priority,
      status: 'pending',
      dueAt,
      timezone: body.timezone ?? (body.dueAt ? 'explicit-offset' : null),
      notificationStatus: isReminder
        ? isScheduled
          ? 'scheduled'
          : 'not_scheduled'
        : 'none',
      tags: body.tags,
    });

    res.status(201).json({
      success: true,
      item: created,
      ...(isReminder && !isScheduled
        ? {
            limitationNotice:
              'Reminder saved without a dueAt timestamp; provide an explicit timezone-aware dueAt to schedule delivery.',
          }
        : {}),
    });
  },
);

router.get(
  '/:id',
  requireScope('productivity:read'),
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;
    const item = await repository.findById(req.user!.id, id);
    if (!item) {
      throw new NotFoundError('Productivity item not found.');
    }

    res.status(200).json({
      success: true,
      item,
    });
  },
);

router.patch(
  '/:id',
  requireScope('productivity:write'),
  validateRequest({ params: objectIdParamSchema, body: updateBodySchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;
    const body = res.locals.validated!.body as z.infer<typeof updateBodySchema>;

    const existing = await repository.findById(req.user!.id, id);
    if (!existing) {
      throw new NotFoundError('Productivity item not found.');
    }

    const patch: Parameters<typeof repository.updateById>[2] = {};
    if (body.title !== undefined) patch.title = body.title;
    if (body.description !== undefined) patch.description = body.description;
    if (body.status !== undefined) {
      patch.status = body.status;
      patch.completedAt = body.status === 'completed' ? new Date() : null;
      if (
        existing.type === 'reminder' &&
        (body.status === 'cancelled' || body.status === 'completed')
      ) {
        patch.notificationStatus = 'cancelled';
      }
    }
    if (body.priority !== undefined) patch.priority = body.priority;
    if (body.dueAt !== undefined) {
      patch.dueAt = body.dueAt ? new Date(body.dueAt) : null;
      if (existing.type === 'reminder') {
        const nextStatus = body.status ?? existing.status;
        const active = nextStatus === 'pending' || nextStatus === 'in_progress';
        patch.notificationStatus =
          active && patch.dueAt ? 'scheduled' : active ? 'not_scheduled' : 'cancelled';
        patch.claimedAt = null;
        patch.claimedBy = null;
        patch.deliveredAt = null;
      }
    }
    if (body.timezone !== undefined) patch.timezone = body.timezone;
    if (body.tags !== undefined) patch.tags = body.tags;

    const updated = await repository.updateById(req.user!.id, id, patch);
    if (!updated) {
      throw new NotFoundError('Productivity item not found.');
    }

    res.status(200).json({
      success: true,
      item: updated,
    });
  },
);

router.delete(
  '/:id',
  requireScope('productivity:write'),
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;
    const deleted = await repository.deleteById(req.user!.id, id);
    if (!deleted) {
      throw new NotFoundError('Productivity item not found.');
    }

    res.status(200).json({
      success: true,
      message: 'Productivity item deleted.',
    });
  },
);

export default router;
