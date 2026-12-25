import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import {
  DEFAULT_USER_SCOPES,
  resolveEffectiveUserScopes,
} from '../auth/permissions.js';
import { env } from '../config/env.js';
import { requireAuth } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { requireDatabase } from '../middleware/requireDb.js';
import { validateRequest } from '../middleware/validate.js';
import { AGENT_TYPES, UserModel } from '../models/index.js';
import { COMMON_ISO_CURRENCIES } from '../tools/builtin/finance/money.js';
import {
  ConflictError,
  NotFoundError,
  UnauthorizedError,
} from '../utils/errors.js';
import { getAuthCookieOptions, signAccessToken } from '../utils/jwt.js';
import { logger } from '../utils/logger.js';

const router = Router();

const authRateLimiter = createRateLimiter(15 * 60 * 1000, 20);

const registerSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Name must be at least 2 characters')
    .max(100, 'Name must be at most 100 characters'),
  email: z.string().trim().toLowerCase().email('Please provide a valid email address'),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must be at most 128 characters'),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Please provide a valid email address'),
  password: z.string().min(1, 'Password is required').max(128),
});

const updatePreferencesSchema = z
  .object({
    defaultAgent: z.enum(AGENT_TYPES).optional(),
    requireApprovalForMediumRisk: z.boolean().optional(),
    defaultCurrency: z
      .string()
      .trim()
      .transform((v) => v.toUpperCase())
      .refine(
        (v) => /^[A-Z]{3}$/.test(v) && COMMON_ISO_CURRENCIES.has(v),
        'defaultCurrency must be a valid supported ISO 4217 currency code',
      )
      .optional(),
  })
  .refine(
    (d) =>
      d.defaultAgent !== undefined ||
      d.requireApprovalForMediumRisk !== undefined ||
      d.defaultCurrency !== undefined,
    { message: 'Provide at least one preference field to update.' },
  );

function formatUserResponse(user: {
  _id: unknown;
  name: string;
  email: string;
  role?: string;
  scopes?: string[];
  preferences?: unknown;
  createdAt?: Date;
}): {
  id: string;
  name: string;
  email: string;
  role: 'user' | 'admin';
  scopes: string[];
  preferences: unknown;
  createdAt?: Date;
} {
  const role: 'user' | 'admin' = user.role === 'admin' ? 'admin' : 'user';
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role,
    scopes: resolveEffectiveUserScopes(role, user.scopes),
    preferences: user.preferences ?? {
      defaultAgent: 'Auto',
      requireApprovalForMediumRisk: false,
      defaultCurrency: 'INR',
    },
    createdAt: user.createdAt,
  };
}

router.post(
  '/register',
  authRateLimiter,
  requireDatabase,
  validateRequest({ body: registerSchema }),
  async (req, res) => {
    const { name, email, password } = res.locals.validated!.body as z.infer<
      typeof registerSchema
    >;

    const existing = await UserModel.findOne({ email }).lean();
    if (existing) {
      throw new ConflictError('An account with this email already exists.');
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const createdUser = await UserModel.create({
      name,
      email,
      passwordHash,
      role: 'user',
      scopes: [...DEFAULT_USER_SCOPES.user],
    });

    const user = formatUserResponse(createdUser);
    const token = signAccessToken({
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      scopes: user.scopes,
    });

    res.cookie(env.AUTH_COOKIE_NAME, token, getAuthCookieOptions());
    logger.info({ userId: user.id, requestId: req.requestId }, 'User registered');

    res.status(201).json({
      success: true,
      user,
    });
  },
);

router.post(
  '/login',
  authRateLimiter,
  requireDatabase,
  validateRequest({ body: loginSchema }),
  async (req, res) => {
    const { email, password } = res.locals.validated!.body as z.infer<
      typeof loginSchema
    >;

    const foundUser = await UserModel.findOne({ email }).select('+passwordHash');
    if (!foundUser) {
      throw new UnauthorizedError('Invalid email or password.');
    }

    const passwordValid = await bcrypt.compare(password, foundUser.passwordHash);
    if (!passwordValid) {
      throw new UnauthorizedError('Invalid email or password.');
    }

    const user = formatUserResponse(foundUser);
    const token = signAccessToken({
      sub: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      scopes: user.scopes,
    });

    res.cookie(env.AUTH_COOKIE_NAME, token, getAuthCookieOptions());
    logger.info({ userId: user.id, requestId: req.requestId }, 'User logged in');

    res.status(200).json({
      success: true,
      user,
    });
  },
);

router.post('/logout', (_req, res) => {
  res.clearCookie(env.AUTH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production',
    path: '/',
  });

  res.status(200).json({
    success: true,
    message: 'Logged out successfully.',
  });
});

router.get('/me', requireDatabase, requireAuth, async (req, res) => {
  const userDoc = await UserModel.findById(req.user!.id);
  if (!userDoc) {
    throw new UnauthorizedError('User account no longer exists.');
  }

  res.status(200).json({
    success: true,
    user: formatUserResponse(userDoc),
  });
});

router.patch(
  '/preferences',
  requireDatabase,
  requireAuth,
  validateRequest({ body: updatePreferencesSchema }),
  async (req, res) => {
    const body = res.locals.validated!.body as z.infer<
      typeof updatePreferencesSchema
    >;

    const setFields: Record<string, unknown> = {};
    if (body.defaultAgent !== undefined) {
      setFields['preferences.defaultAgent'] = body.defaultAgent;
    }
    if (body.requireApprovalForMediumRisk !== undefined) {
      setFields['preferences.requireApprovalForMediumRisk'] =
        body.requireApprovalForMediumRisk;
    }
    if (body.defaultCurrency !== undefined) {
      setFields['preferences.defaultCurrency'] = body.defaultCurrency;
    }

    const updated = await UserModel.findByIdAndUpdate(
      req.user!.id,
      { $set: setFields },
      { returnDocument: 'after', runValidators: true },
    );

    if (!updated) {
      throw new NotFoundError('User account no longer exists.');
    }

    res.status(200).json({
      success: true,
      user: formatUserResponse(updated),
    });
  },
);

export default router;
