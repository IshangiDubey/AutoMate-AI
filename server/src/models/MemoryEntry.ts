import mongoose, { Schema, type InferSchemaType } from 'mongoose';

const memoryEntrySchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    scope: {
      type: String,
      enum: ['user', 'conversation', 'task'],
      required: true,
      default: 'user',
    },
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: 'Conversation',
      default: null,
    },
    taskId: {
      type: Schema.Types.ObjectId,
      ref: 'Task',
      default: null,
    },
    category: {
      type: String,
      enum: ['preference', 'fact', 'summary', 'artifact'],
      required: true,
      default: 'fact',
    },
    content: {
      type: String,
      required: true,
      trim: true,
      maxlength: 4000,
    },
    tags: {
      type: [String],
      default: [],
    },
    importance: {
      type: Number,
      min: 0,
      max: 1,
      default: 0.5,
    },
    expiresAt: {
      type: Date,
      default: null,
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

memoryEntrySchema.index({ userId: 1, scope: 1, importance: -1 });
memoryEntrySchema.index({ userId: 1, tags: 1 });

export type MemoryEntryDocument = InferSchemaType<typeof memoryEntrySchema>;

export const MemoryEntryModel =
  mongoose.models.MemoryEntry ??
  mongoose.model('MemoryEntry', memoryEntrySchema);
