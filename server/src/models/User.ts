import mongoose, { Schema, type InferSchemaType } from 'mongoose';
import { DEFAULT_USER_SCOPES } from '../auth/permissions.js';
import { COMMON_ISO_CURRENCIES } from '../tools/builtin/finance/money.js';

const userSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 100,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      maxlength: 254,
    },
    passwordHash: {
      type: String,
      required: true,
      select: false,
    },
    role: {
      type: String,
      enum: ['user', 'admin'],
      default: 'user',
    },
    scopes: {
      type: [String],
      default: () => [...DEFAULT_USER_SCOPES.user],
    },
    preferences: {
      defaultAgent: {
        type: String,
        enum: [
          'Auto',
          'Development',
          'Research',
          'Documents',
          'DataAnalysis',
          'Productivity',
          'Finance',
        ],
        default: 'Auto',
      },
      requireApprovalForMediumRisk: {
        type: Boolean,
        default: false,
      },
      /** User's preferred ISO 4217 uppercase 3-letter currency (no silent conversion). */
      defaultCurrency: {
        type: String,
        uppercase: true,
        trim: true,
        minlength: 3,
        maxlength: 3,
        default: 'INR',
        validate: {
          validator: (value: string) =>
            /^[A-Z]{3}$/.test(value) && COMMON_ISO_CURRENCIES.has(value),
          message: 'defaultCurrency must be a valid supported ISO 4217 currency code',
        },
      },
    },
  },
  {
    timestamps: true,
    toJSON: {
      versionKey: false,
      transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.passwordHash;
        ret.id = String(ret._id);
        delete ret._id;
        return ret;
      },
    },
  },
);

export type UserDocument = InferSchemaType<typeof userSchema>;

export const UserModel =
  mongoose.models.User ?? mongoose.model('User', userSchema);
