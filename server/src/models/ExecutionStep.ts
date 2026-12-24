import mongoose, { Schema, type InferSchemaType } from 'mongoose';
import { AGENT_TYPES } from './Conversation.js';

const executionStepSchema = new Schema(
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
    agent: {
      type: String,
      enum: AGENT_TYPES,
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    toolName: {
      type: String,
      default: null,
    },
    status: {
      type: String,
      enum: ['pending', 'awaiting_approval', 'running', 'completed', 'failed', 'skipped'],
      default: 'pending',
    },
    input: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    output: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    error: {
      type: String,
      default: null,
    },
    attempts: {
      type: Number,
      default: 0,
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

executionStepSchema.index({ taskId: 1, stepIndex: 1 });

export type ExecutionStepDocument = InferSchemaType<typeof executionStepSchema>;

export const ExecutionStepModel =
  mongoose.models.ExecutionStep ??
  mongoose.model('ExecutionStep', executionStepSchema);
