import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { getDatabaseStatus } from './config/db.js';
import {
  allowedOrigins,
  env,
  getPublicConfigSummary,
} from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { apiRateLimiter } from './middleware/rateLimit.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import agentRoutes from './routes/agents.js';
import approvalRoutes from './routes/approvals.js';
import artifactRoutes from './routes/artifacts.js';
import datasetRoutes from './routes/datasets.js';
import financeRoutes from './routes/finance.js';
import productivityRoutes from './routes/productivity.js';
import authRoutes from './routes/auth.js';
import conversationRoutes from './routes/conversations.js';
import taskRoutes from './routes/tasks.js';
import toolRoutes from './routes/tools.js';
import { logger } from './utils/logger.js';

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use(requestIdMiddleware);

  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.requestId ?? '',
      customLogLevel: (_req, res, err) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
      autoLogging: {
        ignore: (req) => req.url === '/api/health' && env.NODE_ENV === 'production',
      },
    }),
  );

  app.use(helmet());
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      credentials: true,
    }),
  );

  app.use(cookieParser());
  // Keep global JSON limit restrictive for all routes.
  // POST /api/datasets mounts its own route-scoped parser AFTER auth + data:write scope checks.
  const defaultJsonParser = express.json({ limit: env.JSON_BODY_LIMIT });
  app.use((req, res, next) => {
    if (
      req.method === 'POST' &&
      (req.path === '/api/datasets' || req.path === '/api/datasets/')
    ) {
      next();
      return;
    }
    defaultJsonParser(req, res, next);
  });
  app.use(express.urlencoded({ extended: false, limit: env.JSON_BODY_LIMIT }));

  app.use('/api', apiRateLimiter);

  // Health check endpoint (preserves existing response contract)
  app.get('/api/health', (req, res) => {
    const databaseStatus = getDatabaseStatus();
    res.status(200).json({
      success: true,
      message: 'AutoMate AI backend is running!',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      requestId: req.requestId,
      status: {
        ...getPublicConfigSummary(),
        databaseStatus,
        databaseConnected: databaseStatus === 'connected',
        durableCheckpointingReady: databaseStatus === 'connected',
      },
    });
  });

  // Feature routes
  app.use('/api/auth', authRoutes);
  app.use('/api/conversations', conversationRoutes);
  app.use('/api/tasks', taskRoutes);
  app.use('/api/approvals', approvalRoutes);
  app.use('/api/tools', toolRoutes);
  app.use('/api/agents', agentRoutes);
  app.use('/api/artifacts', artifactRoutes);
  app.use('/api/datasets', datasetRoutes);
  app.use('/api/productivity', productivityRoutes);
  app.use('/api/finance', financeRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
