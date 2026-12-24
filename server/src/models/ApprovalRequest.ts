import mongoose, { Schema, type InferSchemaType } from 'mongoose';

const approvalRequestSchema = new Schema(
  {
    taskId: {
      type: Schema.Types.ObjectId,
      ref: 'Task',
      required: true,
      index: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    stepIndex: {
      type: Number,
      required: true,
    },
    toolId: {
      type: String,
      default: null,
      trim: true,
      maxlength: 120,
    },
    executionId: {
      type: String,
      default: null,
      trim: true,
      maxlength: 120,
    },
    inputHash: {
      type: String,
      default: null,
      trim: true,
      maxlength: 128,
    },
    actionType: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    riskLevel: {
      type: String,
      enum: ['low', 'medium', 'high'],
      required: true,
      default: 'high',
    },
    summary: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    payload: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'expired'],
      default: 'pending',
      index: true,
    },
    decisionNote: {
      type: String,
      default: null,
      maxlength: 500,
    },
    decidedAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 30 * 60 * 1000),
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

approvalRequestSchema.index({ userId: 1, status: 1, createdAt: -1 });

export type ApprovalRequestDocument = InferSchemaType<typeof approvalRequestSchema>;

export const ApprovalRequestModel =
  mongoose.models.ApprovalRequest ??
  mongoose.model('ApprovalRequest', approvalRequestSchema);
