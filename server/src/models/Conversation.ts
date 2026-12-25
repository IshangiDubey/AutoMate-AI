import mongoose, { Schema, type InferSchemaType } from 'mongoose';

export const AGENT_TYPES = [
  'Auto',
  'Development',
  'Research',
  'Documents',
  'DataAnalysis',
  'Productivity',
  'Finance',
] as const;

export type AgentType = (typeof AGENT_TYPES)[number];

const conversationSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 140,
      default: 'New conversation',
    },
    defaultAgent: {
      type: String,
      enum: AGENT_TYPES,
      default: 'Auto',
    },
    archived: {
      type: Boolean,
      default: false,
    },
    lastMessageAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  {
    timestamps: true,
    toJSON: {
      versionKey: false,
      transform: (_doc, ret: Record<string, unknown>) => {
        ret.id = String(ret._id);
        delete ret._id;
        return ret;
      },
    },
  },
);

conversationSchema.index({ userId: 1, archived: 1, lastMessageAt: -1 });

export type ConversationDocument = InferSchemaType<typeof conversationSchema>;

export const ConversationModel =
  mongoose.models.Conversation ??
  mongoose.model('Conversation', conversationSchema);
