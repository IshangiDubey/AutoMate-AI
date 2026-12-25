import mongoose from 'mongoose';
import { env } from './env.js';
import { logger } from '../utils/logger.js';

export type DatabaseStatus =
  | 'connected'
  | 'connecting'
  | 'disconnected'
  | 'unconfigured';

let listenersAttached = false;
let inFlightConnect: Promise<boolean> | null = null;

function attachConnectionListeners() {
  if (listenersAttached) return;
  listenersAttached = true;

  mongoose.connection.on('connected', () => {
    logger.info('MongoDB connection established');
  });

  mongoose.connection.on('disconnected', () => {
    logger.warn('MongoDB disconnected');
  });

  mongoose.connection.on('error', (err) => {
    logger.error({ err }, 'MongoDB connection error');
  });
}

export function getDatabaseStatus(): DatabaseStatus {
  if (!env.MONGODB_URI) {
    return 'unconfigured';
  }

  switch (mongoose.connection.readyState) {
    case 1:
      return 'connected';
    case 2:
      return 'connecting';
    default:
      return 'disconnected';
  }
}

export function isDatabaseConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

export async function connectDatabase(): Promise<boolean> {
  if (!env.MONGODB_URI) {
    logger.warn(
      'MONGODB_URI is not set. Database-backed routes will return 503 until configured.',
    );
    return false;
  }

  if (mongoose.connection.readyState === 1) {
    return true;
  }

  if (inFlightConnect) {
    return inFlightConnect;
  }

  attachConnectionListeners();

  inFlightConnect = (async () => {
    try {
      await mongoose.connect(env.MONGODB_URI!, {
        serverSelectionTimeoutMS: 5000,
        autoIndex: env.NODE_ENV !== 'production',
      });
      return true;
    } catch (err) {
      logger.error(
        { err },
        'Failed to connect to MongoDB. Server will continue running without DB connectivity.',
      );
      return false;
    } finally {
      inFlightConnect = null;
    }
  })();

  return inFlightConnect;
}

export async function disconnectDatabase(): Promise<void> {
  if (inFlightConnect) {
    await inFlightConnect.catch(() => false);
  }
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    logger.info('MongoDB disconnected cleanly');
  }
}
