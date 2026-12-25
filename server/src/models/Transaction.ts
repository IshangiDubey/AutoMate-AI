import mongoose, { Schema, type InferSchemaType } from 'mongoose';

export const FINANCE_TRANSACTION_TYPES = ['income', 'expense'] as const;
export type FinanceTransactionType = (typeof FINANCE_TRANSACTION_TYPES)[number];

export const FINANCE_CATEGORIES = [
  'food',
  'travel',
  'education',
  'shopping',
  'bills',
  'healthcare',
  'entertainment',
  'salary',
  'freelance',
  'other',
] as const;
export type FinanceCategory = (typeof FINANCE_CATEGORIES)[number];

export const PAYMENT_METHODS = [
  'cash',
  'upi',
  'card',
  'bank_transfer',
  'wallet',
  'other',
  'unspecified',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

const transactionSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: FINANCE_TRANSACTION_TYPES,
      required: true,
      index: true,
    },
    /** Stored as positive integer minor currency units (e.g. paise for INR). */
    amountMinor: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isSafeInteger,
        message: 'amountMinor must be a safe positive integer',
      },
    },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      minlength: 3,
      maxlength: 3,
      index: true,
    },
    category: {
      type: String,
      enum: FINANCE_CATEGORIES,
      required: true,
      index: true,
    },
    paymentMethod: {
      type: String,
      enum: PAYMENT_METHODS,
      required: true,
      default: 'unspecified',
    },
    description: {
      type: String,
      trim: true,
      default: '',
      maxlength: 500,
    },
    occurredAt: {
      type: Date,
      required: true,
      index: true,
    },
    timezone: {
      type: String,
      required: true,
      maxlength: 64,
      default: 'UTC',
    },
    tags: {
      type: [String],
      default: [],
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

transactionSchema.index({ userId: 1, occurredAt: -1 });
transactionSchema.index({ userId: 1, currency: 1, category: 1, occurredAt: -1 });

export type TransactionDocument = InferSchemaType<typeof transactionSchema>;

export const TransactionModel =
  mongoose.models.Transaction ?? mongoose.model('Transaction', transactionSchema);
