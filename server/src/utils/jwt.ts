import { randomBytes } from 'node:crypto';
import jwt, { type SignOptions } from 'jsonwebtoken';
import type { CookieOptions } from 'express';
import { env } from '../config/env.js';
import { logger } from './logger.js';

export interface TokenPayload {
  sub: string;
  email: string;
  name: string;
  role: 'user' | 'admin';
}

let cachedDevSecret: string | null = null;

function getJwtSecret(): string {
  if (env.JWT_SECRET) {
    return env.JWT_SECRET;
  }

  if (env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET must be set in production');
  }

  if (!cachedDevSecret) {
    cachedDevSecret = randomBytes(32).toString('hex');
    logger.warn(
      'JWT_SECRET is not set. Using an ephemeral random secret for this session (tokens reset on restart).',
    );
  }

  return cachedDevSecret;
}

export function signAccessToken(payload: TokenPayload): string {
  return jwt.sign(payload, getJwtSecret(), {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions['expiresIn'],
  });
}

export function verifyAccessToken(token: string): TokenPayload {
  const decoded = jwt.verify(token, getJwtSecret());
  if (typeof decoded !== 'object' || decoded === null || !decoded.sub) {
    throw new Error('Invalid token payload');
  }

  return {
    sub: String(decoded.sub),
    email: String(decoded.email),
    name: String(decoded.name),
    role: decoded.role === 'admin' ? 'admin' : 'user',
  };
}

export function getAuthCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.NODE_ENV === 'production',
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  };
}
