import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireScope } from '../middleware/auth.js';
import { requireDatabase } from '../middleware/requireDb.js';
import { validateRequest } from '../middleware/validate.js';
import { MongoProjectArtifactRepository } from '../tools/index.js';
import { NotFoundError } from '../utils/errors.js';

const router = Router();
const artifactRepository = new MongoProjectArtifactRepository();

const objectIdParamSchema = z.object({
  id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid artifact ID format'),
});

const listQuerySchema = z.object({
  taskId: z
    .string()
    .regex(/^[a-f\d]{24}$/i, 'Invalid task ID format')
    .optional(),
});

router.use(requireDatabase, requireAuth);

router.get(
  '/',
  requireScope('artifacts:read'),
  validateRequest({ query: listQuerySchema }),
  async (req, res) => {
    const query = (res.locals.validated?.query ?? {}) as z.infer<
      typeof listQuerySchema
    >;
    const artifacts = await artifactRepository.listByUser(
      req.user!.id,
      query.taskId,
    );

    res.status(200).json({
      success: true,
      artifacts,
    });
  },
);

router.get(
  '/:id',
  requireScope('artifacts:read'),
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;
    const artifact = await artifactRepository.findById(req.user!.id, id);

    if (!artifact) {
      throw new NotFoundError('Artifact not found.');
    }

    res.status(200).json({
      success: true,
      artifact,
    });
  },
);

router.delete(
  '/:id',
  requireScope('artifacts:write'),
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;
    const deleted = await artifactRepository.deleteById(req.user!.id, id);

    if (!deleted) {
      throw new NotFoundError('Artifact not found.');
    }

    res.status(200).json({
      success: true,
      message: 'Artifact deleted.',
    });
  },
);

export default router;
