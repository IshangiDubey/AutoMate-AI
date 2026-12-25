import mongoose, { Schema, type InferSchemaType } from 'mongoose';

export const DATASET_FORMATS = ['csv', 'json', 'txt'] as const;
export type DatasetFormat = (typeof DATASET_FORMATS)[number];

const datasetSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    format: {
      type: String,
      enum: DATASET_FORMATS,
      required: true,
    },
    sizeBytes: {
      type: Number,
      required: true,
      min: 1,
    },
    contentHash: {
      type: String,
      required: true,
    },
    rowCount: {
      type: Number,
      required: true,
      min: 0,
    },
    columns: {
      type: [String],
      default: [],
    },
    columnTypes: {
      type: Schema.Types.Mixed,
      default: {},
    },
    warnings: {
      type: [String],
      default: [],
    },
    content: {
      type: String,
      required: true,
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

datasetSchema.index({ userId: 1, createdAt: -1 });
datasetSchema.index({ userId: 1, name: 1 });

export type DatasetDocument = InferSchemaType<typeof datasetSchema>;

export const DatasetModel =
  mongoose.models.Dataset ?? mongoose.model('Dataset', datasetSchema);
