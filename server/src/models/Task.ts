import mongoose, { Schema, type InferSchemaType } from 'mongoose';
import { AGENT_TYPES } from './Conversation.js';

export const TASK_STATUSES = [
  'queued',
  'planning',
  'awaiting_approval',
  'running',
  'verifying',
  'completed',
  'failed',
  'cancelled',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

const plannedStepSchema = new Schema(
  {
    stepIndex: { type: Number, required: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    description: { type: String, default: '' },
    agent: { type: String, enum: AGENT_TYPES, required: true },
    toolName: { type: String, default: null },
    requiresApproval: { type: Boolean, default: false },
    riskLevel: {
      type: String,
      enum: ['low', 'medium', 'high'],
      default: 'low',
    },
    approvalReason: { type: String, default: null },
    acceptanceCriteria: { type: String, default: '' },
    status: {
      type: String,
      enum: ['pending', 'awaiting_approval', 'running', 'completed', 'failed', 'skipped'],
      default: 'pending',
    },
  },
  { _id: false },
);

const taskSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: 'Conversation',
      required: true,
      index: true,
    },
    objective: {
      type: String,
      required: true,
      trim: true,
      maxlength: 10_000,
    },
    /** Stable LangGraph thread ID bound to `<userId>:<taskId>` for restart-safe recovery. */
    checkpointThreadId: {
      type: String,
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: TASK_STATUSES,
      default: 'queued',
      index: true,
    },
    intent: {
      type: String,
      default: null,
    },
    selectedAgents: {
      type: [String],
      enum: AGENT_TYPES,
      default: [],
    },
    plan: {
      type: [plannedStepSchema],
      default: [],
    },
    budget: {
      maxSteps: { type: Number, default: 8 },
      maxRetriesPerStep: { type: Number, default: 2 },
      maxLlmCalls: { type: Number, default: 20 },
      maxTokens: { type: Number, default: 50_000 },
      maxDurationMs: { type: Number, default: 120_000 },
    },
    usage: {
      stepsExecuted: { type: Number, default: 0 },
      retriesUsed: { type: Number, default: 0 },
      llmCalls: { type: Number, default: 0 },
      inputTokens: { type: Number, default: null },
      outputTokens: { type: Number, default: null },
      totalTokens: { type: Number, default: null },
      usageAvailability: {
        type: String,
        enum: ['available', 'partial', 'unavailable'],
        default: 'unavailable',
      },
      durationMs: { type: Number, default: 0 },
    },
    verification: {
      passed: { type: Boolean, default: null },
      summary: { type: String, default: null },
      checks: { type: [String], default: [] },
    },
    finalAnswer: {
      type: String,
      default: null,
    },
    error: {
      type: String,
      default: null,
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

taskSchema.index({ userId: 1, createdAt: -1 });
taskSchema.index({ userId: 1, status: 1 });

export type TaskDocument = InferSchemaType<typeof taskSchema>;

export const TaskModel =
  mongoose.models.Task ?? mongoose.model('Task', taskSchema);
