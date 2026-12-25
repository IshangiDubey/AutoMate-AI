import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import { ForbiddenError, UnauthorizedError } from '../utils/errors.js';
import { verifyAccessToken } from '../utils/jwt.js';

export function extractToken(req: Request): string | null {
  const cookieToken = req.cookies?.[env.AUTH_COOKIE_NAME];
  if (typeof cookieToken === 'string' && cookieToken.length > 0) {
    return cookieToken;
  }

  const authHeader = req.header('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearerToken = authHeader.slice(7).trim();
    return bearerToken.length > 0 ? bearerToken : null;
  }

  return null;
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const token = extractToken(req);

  if (!token) {
    next(new UnauthorizedError('Authentication token is required.'));
    return;
  }

  try {
    const payload = verifyAccessToken(token);
    req.user = {
      id: payload.sub,
      email: payload.email,
      name: payload.name,
      role: payload.role,
      scopes: payload.scopes,
    };
    next();
  } catch {
    next(new UnauthorizedError('Invalid or expired authentication token.'));
  }
}

/**
 * Fail-closed permission scope middleware.
 * Requires `requireAuth` to have populated `req.user.scopes` as an array
 * containing every requested scope.
 */
export function requireScope(...requiredScopes: string[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user || !Array.isArray(req.user.scopes)) {
      next(new ForbiddenError('Missing required permission scopes.'));
      return;
    }

    const scopeSet = new Set(req.user.scopes);
    const missing = requiredScopes.filter((scope) => !scopeSet.has(scope));
    if (missing.length > 0) {
      next(
        new ForbiddenError(
          `Missing required permission scope(s): ${missing.join(', ')}`,
        ),
      );
      return;
    }

    next();
  };
}
