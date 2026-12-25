import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { requireDatabase } from '../middleware/requireDb.js';
import { validateRequest } from '../middleware/validate.js';
import { AGENT_TYPES, TaskModel } from '../models/index.js';
import {
  budgetOverrideSchema,
  getOrchestratorService,
} from '../orchestrator/index.js';

const router = Router();

const objectIdParamSchema = z.object({
  id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid identifier format'),
});

const createTaskSchema = z.object({
  objective: z
    .string()
    .trim()
    .min(3, 'Objective must be at least 3 characters')
    .max(10_000, 'Objective must be at most 10,000 characters'),
  conversationId: z
    .string()
    .regex(/^[a-f\d]{24}$/i, 'Invalid conversation ID format')
    .optional(),
  preferredAgent: z.enum(AGENT_TYPES).optional(),
  budget: budgetOverrideSchema.optional(),
});

router.use(requireDatabase, requireAuth);

router.post(
  '/',
  validateRequest({ body: createTaskSchema }),
  async (req, res) => {
    const body = res.locals.validated!.body as z.infer<typeof createTaskSchema>;
    const orchestrator = getOrchestratorService();

    const { task, conversationId } = await orchestrator.startTask({
      userId: req.user!.id,
      userRole: req.user!.role,
      userScopes: req.user!.scopes,
      conversationId: body.conversationId,
      objective: body.objective,
      preferredAgent: body.preferredAgent,
      budgetOverrides: body.budget,
    });

    res.status(202).json({
      success: true,
      task,
      conversationId,
    });
  },
);

router.get('/summary', async (req, res) => {
  const userId = req.user!.id;

  const [completed, inProgress, pending, failed] = await Promise.all([
    TaskModel.countDocuments({ userId, status: 'completed' }),
    TaskModel.countDocuments({
      userId,
      status: { $in: ['planning', 'running', 'verifying', 'awaiting_approval'] },
    }),
    TaskModel.countDocuments({ userId, status: 'queued' }),
    TaskModel.countDocuments({ userId, status: 'failed' }),
  ]);

  res.status(200).json({
    success: true,
    summary: {
      completed,
      inProgress,
      pending,
      failed,
      total: completed + inProgress + pending + failed,
    },
  });
});

router.get('/', async (req, res) => {
  const tasks = await TaskModel.find({ userId: req.user!.id })
    .sort({ createdAt: -1 })
    .limit(25);

  res.status(200).json({
    success: true,
    tasks: tasks.map((t) => t.toJSON()),
  });
});

router.get(
  '/:id',
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;

    const snapshot = await getOrchestratorService().getTaskSnapshot(
      req.user!.id,
      id,
    );

    res.status(200).json({
      success: true,
      ...snapshot,
    });
  },
);

router.post(
  '/:id/cancel',
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;

    const task = await getOrchestratorService().cancelTask(req.user!.id, id);

    res.status(200).json({
      success: true,
      task,
    });
  },
);

export default router;
