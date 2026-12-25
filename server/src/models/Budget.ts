import mongoose, { Schema, type InferSchemaType } from 'mongoose';
import { FINANCE_CATEGORIES } from './Transaction.js';

export const BUDGET_CATEGORIES = [...FINANCE_CATEGORIES, 'overall'] as const;
export type BudgetCategory = (typeof BUDGET_CATEGORIES)[number];

const budgetSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    category: {
      type: String,
      enum: BUDGET_CATEGORIES,
      required: true,
    },
    /** Month identifier formatted strictly as YYYY-MM. */
    period: {
      type: String,
      required: true,
      match: /^\d{4}-\d{2}$/,
    },
    /** Positive integer minor currency units (e.g. paise for INR). */
    limitMinor: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isSafeInteger,
        message: 'limitMinor must be a safe positive integer',
      },
    },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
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

budgetSchema.index(
  { userId: 1, category: 1, period: 1, currency: 1 },
  { unique: true },
);

export type BudgetDocument = InferSchemaType<typeof budgetSchema>;

export const BudgetModel =
  mongoose.models.Budget ?? mongoose.model('Budget', budgetSchema);
