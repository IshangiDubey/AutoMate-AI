import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { requireDatabase } from '../middleware/requireDb.js';
import { validateRequest } from '../middleware/validate.js';
import {
  AGENT_TYPES,
  ConversationModel,
  MessageModel,
} from '../models/index.js';
import { NotFoundError } from '../utils/errors.js';

const router = Router();

const objectIdParamSchema = z.object({
  id: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid identifier format'),
});

const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(140).optional(),
  defaultAgent: z.enum(AGENT_TYPES).optional(),
});

router.use(requireDatabase, requireAuth);

router.get('/', async (req, res) => {
  const conversations = await ConversationModel.find({
    userId: req.user!.id,
    archived: false,
  })
    .sort({ lastMessageAt: -1 })
    .limit(50);

  res.status(200).json({
    success: true,
    conversations: conversations.map((c) => c.toJSON()),
  });
});

router.post(
  '/',
  validateRequest({ body: createConversationSchema }),
  async (req, res) => {
    const { title, defaultAgent } = res.locals.validated!.body as z.infer<
      typeof createConversationSchema
    >;

    const conversation = await ConversationModel.create({
      userId: req.user!.id,
      title: title ?? 'New conversation',
      defaultAgent: defaultAgent ?? 'Auto',
    });

    res.status(201).json({
      success: true,
      conversation: conversation.toJSON(),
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

    const conversation = await ConversationModel.findOne({
      _id: id,
      userId: req.user!.id,
    });

    if (!conversation) {
      throw new NotFoundError('Conversation not found.');
    }

    res.status(200).json({
      success: true,
      conversation: conversation.toJSON(),
    });
  },
);

router.get(
  '/:id/messages',
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;

    const conversation = await ConversationModel.findOne({
      _id: id,
      userId: req.user!.id,
    }).lean();

    if (!conversation) {
      throw new NotFoundError('Conversation not found.');
    }

    const messages = await MessageModel.find({
      conversationId: id,
      userId: req.user!.id,
    })
      .sort({ createdAt: 1 })
      .limit(200);

    res.status(200).json({
      success: true,
      messages: messages.map((m) => m.toJSON()),
    });
  },
);

router.delete(
  '/:id',
  validateRequest({ params: objectIdParamSchema }),
  async (req, res) => {
    const { id } = res.locals.validated!.params as z.infer<
      typeof objectIdParamSchema
    >;

    const deleted = await ConversationModel.findOneAndDelete({
      _id: id,
      userId: req.user!.id,
    });

    if (!deleted) {
      throw new NotFoundError('Conversation not found.');
    }

    await MessageModel.deleteMany({
      conversationId: id,
      userId: req.user!.id,
    });

    res.status(200).json({
      success: true,
      message: 'Conversation deleted.',
    });
  },
);

export default router;
