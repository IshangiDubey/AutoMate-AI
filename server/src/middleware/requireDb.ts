import type { NextFunction, Request, Response } from 'express';
import { isDatabaseConnected } from '../config/db.js';
import { ServiceUnavailableError } from '../utils/errors.js';

export function requireDatabase(
  _req: Request,
  _res: Response,
  next: NextFunction,
) {
  if (!isDatabaseConnected()) {
    next(
      new ServiceUnavailableError(
        'Database is not connected. Configure MONGODB_URI and ensure MongoDB is running.',
      ),
    );
    return;
  }
  next();
}
