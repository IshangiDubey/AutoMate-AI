import mongoose, { Schema, type InferSchemaType } from 'mongoose';

const langGraphCheckpointSchema = new Schema(
  {
    threadId: {
      type: String,
      required: true,
      index: true,
    },
    checkpointNs: {
      type: String,
      required: true,
      default: '',
    },
    checkpointId: {
      type: String,
      required: true,
    },
    parentCheckpointId: {
      type: String,
      default: null,
    },
    /** Explicit owner binding to prevent cross-user/cross-task checkpoint access. */
    userId: {
      type: String,
      required: true,
      index: true,
    },
    taskId: {
      type: String,
      required: true,
      index: true,
    },
    type: {
      type: String,
      required: true,
    },
    checkpoint: {
      type: Buffer,
      required: true,
    },
    metadataType: {
      type: String,
      required: true,
    },
    metadata: {
      type: Buffer,
      required: true,
    },
  },
  {
    timestamps: true,
    collection: 'langgraph_checkpoints',
  },
);

langGraphCheckpointSchema.index(
  { threadId: 1, checkpointNs: 1, checkpointId: 1 },
  { unique: true },
);
langGraphCheckpointSchema.index({ threadId: 1, checkpointNs: 1, checkpointId: -1 });
langGraphCheckpointSchema.index({ userId: 1, taskId: 1 });

const langGraphWriteSchema = new Schema(
  {
    threadId: {
      type: String,
      required: true,
      index: true,
    },
    checkpointNs: {
      type: String,
      required: true,
      default: '',
    },
    checkpointId: {
      type: String,
      required: true,
    },
    taskId: {
      type: String,
      required: true,
    },
    idx: {
      type: Number,
      required: true,
    },
    taskPath: {
      type: String,
      required: true,
      default: '',
    },
    channel: {
      type: String,
      required: true,
    },
    type: {
      type: String,
      required: true,
    },
    value: {
      type: Buffer,
      required: true,
    },
    ownerUserId: {
      type: String,
      required: true,
      index: true,
    },
    ownerTaskId: {
      type: String,
      required: true,
      index: true,
    },
  },
  {
    timestamps: true,
    collection: 'langgraph_checkpoint_writes',
  },
);

langGraphWriteSchema.index(
  { threadId: 1, checkpointNs: 1, checkpointId: 1, taskId: 1, idx: 1 },
  { unique: true },
);
langGraphWriteSchema.index({ ownerUserId: 1, ownerTaskId: 1 });

export type LangGraphCheckpointDocument = InferSchemaType<
  typeof langGraphCheckpointSchema
>;
export type LangGraphWriteDocument = InferSchemaType<typeof langGraphWriteSchema>;

export const LangGraphCheckpointModel =
  mongoose.models.LangGraphCheckpoint ??
  mongoose.model('LangGraphCheckpoint', langGraphCheckpointSchema);

export const LangGraphWriteModel =
  mongoose.models.LangGraphWrite ??
  mongoose.model('LangGraphWrite', langGraphWriteSchema);
