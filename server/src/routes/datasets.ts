import express, { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import { requireAuth, requireScope } from '../middleware/auth.js';
import { requireDatabase } from '../middleware/requireDb.js';
import { validateRequest } from '../middleware/validate.js';
import { DATASET_FORMATS } from '../models/index.js';
import {
  MongoDatasetRepository,
  parseAndValidateDataset,
} from '../tools/index.js';
import { NotFoundError } from '../utils/errors.js';

const router = Router();
const datasetRepository = new MongoDatasetRepository();

const objectIdParamSchema = z.object({
  id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid dataset ID format'),
});

const uploadDatasetSchema = z.object({
  name: z.string().trim().min(1).max(120),
  format: z.enum(DATASET_FORMATS),
  content: z.string().min(1),
});

router.use(requireDatabase, requireAuth);

// Route-scoped JSON body limit allowing up to MAX_DATASET_BYTES (plus JSON-escaping overhead)
// ONLY after authentication and `data:write` authorization succeed.
const datasetUploadJsonParser = express.json({
  limit: Math.ceil(env.MAX_DATASET_BYTES * 1.25) + 65_536,
});

router.get('/', requireScope('data:read'), async (req, res) => {
  const datasets = await datasetRepository.listByUser(req.user!.id);
  res.status(200).json({
    success: true,
    datasets,
  });
});

router.post(
  '/',
  requireScope('data:write'),
  datasetUploadJsonParser,
  validateRequest({ body: uploadDatasetSchema }),
  async (req, res) => {
    const body = res.locals.validated!.body as z.infer<typeof uploadDatasetSchema>;

    const parsed = parseAndValidateDataset({
      name: body.name,
      format: body.format,
      content: body.content,
      maxBytes: env.MAX_DATASET_BYTES,
      maxRows: env.MAX_DATASET_ROWS,
    });

    const saved = await datasetRepository.create({
      userId: req.user!.id,
      name: parsed.name,
      format: parsed.format,
      sizeBytes: parsed.sizeBytes,
      contentHash: parsed.contentHash,
      rowCount: parsed.rowCount,
      columns: parsed.columns,
      columnTypes: parsed.columnTypes,
      warnings: parsed.warnings,
      content: body.content,
    });

    const { content: _omit, ...metadata } = saved;
    void _omit;

    res.status(201).json({
      success: true,
      dataset: {
        ...metadata,
        previewRows: parsed.previewRows,
      },
    });
  },
);

router.get(
  '/:id',
  requireScope('data:read'),
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;

    const dataset = await datasetRepository.findById(req.user!.id, id);
    if (!dataset) {
      throw new NotFoundError('Dataset not found.');
    }

    res.status(200).json({
      success: true,
      dataset,
    });
  },
);

router.delete(
  '/:id',
  requireScope('data:write'),
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;

    const deleted = await datasetRepository.deleteById(req.user!.id, id);
    if (!deleted) {
      throw new NotFoundError('Dataset not found.');
    }

    res.status(200).json({
      success: true,
      message: 'Dataset deleted.',
    });
  },
);

export default router;
