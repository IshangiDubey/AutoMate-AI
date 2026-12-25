import mongoose, { Schema, type InferSchemaType } from 'mongoose';

export const PRODUCTIVITY_ITEM_TYPES = ['task', 'note', 'reminder'] as const;
export type ProductivityItemType = (typeof PRODUCTIVITY_ITEM_TYPES)[number];

export const PRODUCTIVITY_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'cancelled',
] as const;
export type ProductivityStatus = (typeof PRODUCTIVITY_STATUSES)[number];

export const PRODUCTIVITY_PRIORITIES = [
  'low',
  'medium',
  'high',
  'urgent',
] as const;
export type ProductivityPriority = (typeof PRODUCTIVITY_PRIORITIES)[number];

const productivityItemSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: PRODUCTIVITY_ITEM_TYPES,
      required: true,
      default: 'task',
      index: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 200,
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 4000,
    },
    status: {
      type: String,
      enum: PRODUCTIVITY_STATUSES,
      required: true,
      default: 'pending',
      index: true,
    },
    priority: {
      type: String,
      enum: PRODUCTIVITY_PRIORITIES,
      required: true,
      default: 'medium',
      index: true,
    },
    dueAt: {
      type: Date,
      default: null,
      index: true,
    },
    timezone: {
      type: String,
      default: null,
      maxlength: 64,
    },
    notificationStatus: {
      type: String,
      enum: ['none', 'not_scheduled'],
      default: 'none',
    },
    tags: {
      type: [String],
      default: [],
    },
    completedAt: {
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

productivityItemSchema.index({ userId: 1, status: 1, priority: 1, dueAt: 1 });
productivityItemSchema.index({ userId: 1, createdAt: -1 });

export type ProductivityItemDocument = InferSchemaType<typeof productivityItemSchema>;

export const ProductivityItemModel =
  mongoose.models.ProductivityItem ??
  mongoose.model('ProductivityItem', productivityItemSchema);
