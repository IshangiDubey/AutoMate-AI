import mongoose, { Schema, type InferSchemaType } from 'mongoose';

const toolExecutionSchema = new Schema(
  {
    executionId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    idempotencyKey: {
      type: String,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    taskId: {
      type: Schema.Types.ObjectId,
      ref: 'Task',
      required: true,
      index: true,
    },
    stepIndex: {
      type: Number,
      required: true,
    },
    toolId: {
      type: String,
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: [
        'pending',
        'validating',
        'awaiting_approval',
        'executing',
        'completed',
        'failed',
        'cancelled',
        'timed_out',
      ],
      required: true,
      default: 'pending',
      index: true,
    },
    riskLevel: {
      type: String,
      enum: ['low', 'medium', 'high'],
      required: true,
    },
    sanitizedInput: {
      type: Schema.Types.Mixed,
      default: null,
    },
    inputHash: {
      type: String,
      required: true,
    },
    outputSummary: {
      type: String,
      default: null,
    },
    output: {
      type: Schema.Types.Mixed,
      default: null,
    },
    error: {
      type: String,
      default: null,
    },
    errorCode: {
      type: String,
      default: null,
    },
    exitCode: {
      type: Number,
      default: null,
    },
    retryable: {
      type: Boolean,
      default: false,
    },
    approvalId: {
      type: Schema.Types.ObjectId,
      ref: 'ApprovalRequest',
      default: null,
    },
    sandboxContainerName: {
      type: String,
      default: null,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    durationMs: {
      type: Number,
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

toolExecutionSchema.index({ userId: 1, taskId: 1, stepIndex: 1 });
toolExecutionSchema.index(
  { idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  },
);
toolExecutionSchema.index({ userId: 1, createdAt: -1 });

export type ToolExecutionDocument = InferSchemaType<typeof toolExecutionSchema>;

export const ToolExecutionModel =
  mongoose.models.ToolExecution ??
  mongoose.model('ToolExecution', toolExecutionSchema);
