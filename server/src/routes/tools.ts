import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireScope } from '../middleware/auth.js';
import { requireDatabase } from '../middleware/requireDb.js';
import { validateRequest } from '../middleware/validate.js';
import { ToolExecutionModel } from '../models/index.js';
import {
  getDockerSandboxRunner,
  getToolExecutionEngine,
  getToolRegistry,
} from '../tools/index.js';
import { ConflictError, NotFoundError } from '../utils/errors.js';

const router = Router();

const executionIdParamSchema = z.object({
  executionId: z.string().trim().min(1).max(120),
});

const listExecutionsQuerySchema = z.object({
  taskId: z
    .string()
    .regex(/^[a-f\d]{24}$/i, 'Invalid task ID format')
    .optional(),
  status: z
    .enum([
      'pending',
      'validating',
      'awaiting_approval',
      'executing',
      'completed',
      'failed',
      'cancelled',
      'timed_out',
    ])
    .optional(),
});

router.use(requireAuth, requireScope('tools:read'));

router.get('/', async (_req, res) => {
  const tools = getToolRegistry().listMetadata();
  const sandbox = await getDockerSandboxRunner().checkAvailability();

  res.status(200).json({
    success: true,
    tools,
    sandbox: {
      enabled: getDockerSandboxRunner().getConfig().enabled,
      available: sandbox.available,
      reason: sandbox.available ? undefined : sandbox.reason,
      serverVersion: sandbox.serverVersion,
    },
  });
});

router.get(
  '/executions',
  requireDatabase,
  validateRequest({ query: listExecutionsQuerySchema }),
  async (req, res) => {
    const query = (res.locals.validated?.query ?? {}) as z.infer<
      typeof listExecutionsQuerySchema
    >;

    const filter: Record<string, unknown> = { userId: req.user!.id };
    if (query.taskId) filter.taskId = query.taskId;
    if (query.status) filter.status = query.status;

    const executions = await ToolExecutionModel.find(filter)
      .sort({ createdAt: -1 })
      .limit(50);

    res.status(200).json({
      success: true,
      executions: executions.map((e) => e.toJSON()),
    });
  },
);

router.get(
  '/executions/:executionId',
  requireDatabase,
  validateRequest({ params: executionIdParamSchema }),
  async (req, res) => {
    const { executionId } = res.locals.validated!.params as z.infer<
      typeof executionIdParamSchema
    >;

    const execution = await ToolExecutionModel.findOne({
      executionId,
      userId: req.user!.id,
    });

    if (!execution) {
      throw new NotFoundError('Tool execution record not found.');
    }

    res.status(200).json({
      success: true,
      execution: execution.toJSON(),
    });
  },
);

router.post(
  '/executions/:executionId/cancel',
  requireDatabase,
  validateRequest({ params: executionIdParamSchema }),
  async (req, res) => {
    const { executionId } = res.locals.validated!.params as z.infer<
      typeof executionIdParamSchema
    >;

    const execution = await ToolExecutionModel.findOne({
      executionId,
      userId: req.user!.id,
    });

    if (!execution) {
      throw new NotFoundError('Tool execution record not found.');
    }

    if (
      execution.status === 'completed' ||
      execution.status === 'failed' ||
      execution.status === 'cancelled' ||
      execution.status === 'timed_out'
    ) {
      throw new ConflictError(
        `Execution cannot be cancelled from status "${execution.status}".`,
      );
    }

    const cancelledInMemory = getToolExecutionEngine().cancelExecution(
      executionId,
      req.user!.id,
    );

    if (!cancelledInMemory) {
      execution.status = 'cancelled';
      execution.error = 'Cancelled by user.';
      execution.errorCode = 'TOOL_CANCELLED';
      execution.completedAt = new Date();
      await execution.save();
    }

    res.status(200).json({
      success: true,
      executionId,
      cancelled: true,
    });
  },
);

export default router;
