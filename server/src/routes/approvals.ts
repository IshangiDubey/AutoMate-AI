import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { requireDatabase } from '../middleware/requireDb.js';
import { validateRequest } from '../middleware/validate.js';
import { ApprovalRequestModel } from '../models/index.js';
import { getOrchestratorService } from '../orchestrator/index.js';
import { NotFoundError } from '../utils/errors.js';

const router = Router();

const objectIdParamSchema = z.object({
  id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid approval ID format'),
});

const listQuerySchema = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'expired']).optional(),
});

const decisionSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().trim().max(500).optional(),
});

router.use(requireDatabase, requireAuth);

router.get(
  '/',
  validateRequest({ query: listQuerySchema }),
  async (req, res) => {
    const query = (res.locals.validated?.query ?? {}) as z.infer<
      typeof listQuerySchema
    >;

    const filter: Record<string, unknown> = { userId: req.user!.id };
    if (query.status) {
      filter.status = query.status;
    }

    const approvals = await ApprovalRequestModel.find(filter)
      .sort({ createdAt: -1 })
      .limit(50);

    res.status(200).json({
      success: true,
      approvals: approvals.map((a) => a.toJSON()),
    });
  },
);

router.get(
  '/:id',
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;

    const approval = await ApprovalRequestModel.findOne({
      _id: id,
      userId: req.user!.id,
    });

    if (!approval) {
      throw new NotFoundError('Approval request not found.');
    }

    res.status(200).json({
      success: true,
      approval: approval.toJSON(),
    });
  },
);

router.post(
  '/:id/decision',
  validateRequest({ params: objectIdParamSchema, body: decisionSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;
    const body = res.locals.validated!.body as z.infer<typeof decisionSchema>;

    const approval = await getOrchestratorService().submitApprovalDecision({
      userId: req.user!.id,
      approvalId: id,
      decision: body.decision,
      note: body.note,
    });

    res.status(200).json({
      success: true,
      approval,
    });
  },
);

export default router;
