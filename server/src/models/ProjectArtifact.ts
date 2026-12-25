import mongoose, { Schema, type InferSchemaType } from 'mongoose';

export const ARTIFACT_LANGUAGES = [
  'python',
  'javascript',
  'typescript',
  'json',
  'markdown',
  'text',
  'html',
  'css',
] as const;

export type ArtifactLanguage = (typeof ARTIFACT_LANGUAGES)[number];

const projectArtifactSchema = new Schema(
  {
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
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: 'Conversation',
      default: null,
    },
    filename: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    language: {
      type: String,
      enum: ARTIFACT_LANGUAGES,
      required: true,
    },
    content: {
      type: String,
      required: true,
    },
    sizeBytes: {
      type: Number,
      required: true,
      min: 0,
    },
    contentHash: {
      type: String,
      required: true,
    },
    version: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
    },
    lastExecutionId: {
      type: String,
      default: null,
    },
    verified: {
      type: Boolean,
      required: true,
      default: false,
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

projectArtifactSchema.index({ userId: 1, filename: 1 }, { unique: true });
projectArtifactSchema.index({ userId: 1, taskId: 1, createdAt: -1 });

export type ProjectArtifactDocument = InferSchemaType<typeof projectArtifactSchema>;

export const ProjectArtifactModel =
  mongoose.models.ProjectArtifact ??
  mongoose.model('ProjectArtifact', projectArtifactSchema);
