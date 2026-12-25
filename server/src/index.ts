import { createServer } from 'node:http';
import { createApp } from './app.js';
import {
  connectDatabase,
  disconnectDatabase,
  getDatabaseStatus,
} from './config/db.js';
import { env, getPublicConfigSummary } from './config/env.js';
import { getOrchestratorService } from './orchestrator/index.js';
import {
  clearTaskEventEmitter,
  setTaskEventEmitter,
} from './realtime/emitterRegistry.js';
import { createSocketServer } from './realtime/socket.js';
import { ReminderScheduler } from './services/reminderScheduler.js';
import { logger } from './utils/logger.js';

const app = createApp();
const server = createServer(app);
const { io, emitter } = createSocketServer(server);
setTaskEventEmitter(emitter);
const reminderScheduler = new ReminderScheduler({
  getEventSink: () => emitter,
});

let isShuttingDown = false;

function shutdown(signal: string, exitCode = 0) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info({ signal }, 'Shutting down AutoMate AI server...');

  const forceExitTimer = setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10_000);
  forceExitTimer.unref();

  clearTaskEventEmitter();
  io.close(() => {
    server.close(async (err) => {
      try {
        await reminderScheduler.stop();
      } catch (schedErr) {
        logger.warn({ err: schedErr }, 'Error stopping ReminderScheduler');
      }
      try {
        await getOrchestratorService().drainActiveTasks(5_000);
      } catch (drainErr) {
        logger.warn({ err: drainErr }, 'Error draining active orchestrator tasks');
      }
      try {
        await disconnectDatabase();
      } catch (dbErr) {
        logger.error({ err: dbErr }, 'Error disconnecting MongoDB');
      }

      clearTimeout(forceExitTimer);
      if (err) {
        logger.error({ err }, 'Error during server close');
        process.exit(1);
      }
      logger.info('Server closed cleanly');
      process.exit(exitCode);
    });
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled promise rejection');
});

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception');
  shutdown('uncaughtException', 1);
});

async function bootstrap() {
  await connectDatabase();
  reminderScheduler.start();

  server.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        ...getPublicConfigSummary(),
        databaseStatus: getDatabaseStatus(),
      },
      `AutoMate AI server running on http://localhost:${env.PORT}`,
    );
  });
}

bootstrap().catch((err) => {
  logger.fatal({ err }, 'Failed to start AutoMate AI server');
  process.exit(1);
});
