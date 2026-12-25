import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { z } from 'zod';
import { isDatabaseConnected } from '../config/db.js';
import { allowedOrigins, env } from '../config/env.js';
import { TaskModel } from '../models/index.js';
import { verifyAccessToken } from '../utils/jwt.js';
import { logger } from '../utils/logger.js';
import { parseCookieHeader } from './cookies.js';
import {
  getTaskRoom,
  getUserRoom,
  type ApprovalRequestedEvent,
  type ApprovalResolvedEvent,
  type ClientToServerEvents,
  type InterServerEvents,
  type ReminderDueEvent,
  type SandboxStartedEvent,
  type SandboxTerminatedEvent,
  type ServerToClientEvents,
  type SocketData,
  type StepCompletedEvent,
  type StepFailedEvent,
  type StepStartedEvent,
  type TaskCompletedEvent,
  type TaskCreatedEvent,
  type TaskFailedEvent,
  type TaskPlanEvent,
  type TaskSubscriptionAck,
  type ToolExecutionCancelledEvent,
  type ToolExecutionCompletedEvent,
  type ToolExecutionFailedEvent,
  type ToolExecutionProgressEvent,
  type ToolExecutionStartedEvent,
} from './events.js';

export type TypedSocketServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  InterServerEvents,
  SocketData
>;

export type TaskAccessStatus =
  | 'allowed'
  | 'forbidden'
  | 'not_found'
  | 'unavailable';

export type TaskAccessAuthorizer = (
  taskId: string,
  authenticatedUserId: string,
) => Promise<TaskAccessStatus>;

export interface SocketServerDeps {
  authorizeTaskAccess?: TaskAccessAuthorizer;
  corsOrigins?: string[];
  cookieName?: string;
}

const taskIdSchema = z.object({
  taskId: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid task ID format'),
});

/**
 * Verifies task ownership against MongoDB using the server-verified userId.
 * Never trusts client-supplied userId values.
 */
export async function defaultAuthorizeTaskAccess(
  taskId: string,
  authenticatedUserId: string,
): Promise<TaskAccessStatus> {
  if (!isDatabaseConnected()) {
    return 'unavailable';
  }

  const task = await TaskModel.findById(taskId).select('userId').lean();
  if (!task) {
    return 'not_found';
  }

  return String(task.userId) === authenticatedUserId ? 'allowed' : 'forbidden';
}

function extractSocketToken(
  cookieHeader: string | undefined,
  authorizationHeader: string | undefined,
  cookieName: string,
): string | null {
  const cookies = parseCookieHeader(cookieHeader);
  const cookieToken = cookies[cookieName];
  if (typeof cookieToken === 'string' && cookieToken.length > 0) {
    return cookieToken;
  }

  if (
    typeof authorizationHeader === 'string' &&
    authorizationHeader.toLowerCase().startsWith('bearer ')
  ) {
    const bearer = authorizationHeader.slice(7).trim();
    return bearer.length > 0 ? bearer : null;
  }

  return null;
}

export class TaskEventEmitter {
  private readonly io: TypedSocketServer;

  constructor(io: TypedSocketServer) {
    this.io = io;
  }

  private emitToOwner<K extends keyof ServerToClientEvents>(
    ownerUserId: string,
    event: K,
    payload: Parameters<ServerToClientEvents[K]>[0],
  ): void {
    // Emit exclusively to the authenticated owner's room so another user can
    // never receive cross-tenant task events.
    (
      this.io.to(getUserRoom(ownerUserId)) as unknown as {
        emit: (ev: K, data: Parameters<ServerToClientEvents[K]>[0]) => boolean;
      }
    ).emit(event, payload);
  }

  emitTaskCreated(ownerUserId: string, payload: Omit<TaskCreatedEvent, 'emittedAt'>) {
    this.emitToOwner(ownerUserId, 'task:created', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitTaskPlan(ownerUserId: string, payload: Omit<TaskPlanEvent, 'emittedAt'>) {
    this.emitToOwner(ownerUserId, 'task:plan', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitStepStarted(ownerUserId: string, payload: Omit<StepStartedEvent, 'emittedAt'>) {
    this.emitToOwner(ownerUserId, 'step:started', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitStepCompleted(ownerUserId: string, payload: Omit<StepCompletedEvent, 'emittedAt'>) {
    this.emitToOwner(ownerUserId, 'step:completed', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitStepFailed(ownerUserId: string, payload: Omit<StepFailedEvent, 'emittedAt'>) {
    this.emitToOwner(ownerUserId, 'step:failed', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitApprovalRequested(
    ownerUserId: string,
    payload: Omit<ApprovalRequestedEvent, 'emittedAt'>,
  ) {
    this.emitToOwner(ownerUserId, 'approval:requested', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitApprovalResolved(
    ownerUserId: string,
    payload: Omit<ApprovalResolvedEvent, 'emittedAt'>,
  ) {
    this.emitToOwner(ownerUserId, 'approval:resolved', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitTaskCompleted(ownerUserId: string, payload: Omit<TaskCompletedEvent, 'emittedAt'>) {
    this.emitToOwner(ownerUserId, 'task:completed', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitTaskFailed(ownerUserId: string, payload: Omit<TaskFailedEvent, 'emittedAt'>) {
    this.emitToOwner(ownerUserId, 'task:failed', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitToolExecutionStarted(
    ownerUserId: string,
    payload: Omit<ToolExecutionStartedEvent, 'emittedAt'>,
  ) {
    this.emitToOwner(ownerUserId, 'tool:execution_started', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitToolExecutionProgress(
    ownerUserId: string,
    payload: Omit<ToolExecutionProgressEvent, 'emittedAt'>,
  ) {
    this.emitToOwner(ownerUserId, 'tool:execution_progress', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitToolExecutionCompleted(
    ownerUserId: string,
    payload: Omit<ToolExecutionCompletedEvent, 'emittedAt'>,
  ) {
    this.emitToOwner(ownerUserId, 'tool:execution_completed', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitToolExecutionFailed(
    ownerUserId: string,
    payload: Omit<ToolExecutionFailedEvent, 'emittedAt'>,
  ) {
    this.emitToOwner(ownerUserId, 'tool:execution_failed', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitToolExecutionCancelled(
    ownerUserId: string,
    payload: Omit<ToolExecutionCancelledEvent, 'emittedAt'>,
  ) {
    this.emitToOwner(ownerUserId, 'tool:execution_cancelled', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitSandboxStarted(
    ownerUserId: string,
    payload: Omit<SandboxStartedEvent, 'emittedAt'>,
  ) {
    this.emitToOwner(ownerUserId, 'sandbox:started', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitSandboxTerminated(
    ownerUserId: string,
    payload: Omit<SandboxTerminatedEvent, 'emittedAt'>,
  ) {
    this.emitToOwner(ownerUserId, 'sandbox:terminated', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }

  emitReminderDue(
    ownerUserId: string,
    payload: Omit<ReminderDueEvent, 'emittedAt'>,
  ) {
    this.io.to(getUserRoom(ownerUserId)).emit('productivity:reminder_due', {
      ...payload,
      emittedAt: new Date().toISOString(),
    });
  }
}

export function createSocketServer(
  httpServer: HttpServer,
  deps: SocketServerDeps = {},
): { io: TypedSocketServer; emitter: TaskEventEmitter } {
  const authorizeTaskAccess =
    deps.authorizeTaskAccess ?? defaultAuthorizeTaskAccess;
  const corsOrigins = deps.corsOrigins ?? allowedOrigins;
  const cookieName = deps.cookieName ?? env.AUTH_COOKIE_NAME;

  const io: TypedSocketServer = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });

  // Reuse the real JWT auth mechanism (HTTP-only cookie first, Bearer header fallback).
  // Never trusts userId/role supplied by the client in handshake auth or query params.
  io.use((socket, next) => {
    const token = extractSocketToken(
      socket.handshake.headers.cookie,
      socket.handshake.headers.authorization,
      cookieName,
    );

    if (!token) {
      next(new Error('UNAUTHORIZED'));
      return;
    }

    try {
      const payload = verifyAccessToken(token);
      socket.data.user = {
        id: payload.sub,
        email: payload.email,
        name: payload.name,
        role: payload.role,
        scopes: payload.scopes,
      };
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    const userRoom = getUserRoom(user.id);
    void socket.join(userRoom);

    logger.debug({ userId: user.id, socketId: socket.id }, 'Socket connected');

    socket.on('task:subscribe', async (payload, ack) => {
      const respond = (response: TaskSubscriptionAck) => {
        if (typeof ack === 'function') {
          ack(response);
        }
      };

      const parsed = taskIdSchema.safeParse(payload);
      if (!parsed.success) {
        respond({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: 'Invalid task ID format.',
        });
        return;
      }

      const { taskId } = parsed.data;

      try {
        const access = await authorizeTaskAccess(taskId, user.id);

        if (access === 'unavailable') {
          respond({
            ok: false,
            taskId,
            code: 'SERVICE_UNAVAILABLE',
            error: 'Task authorization service is temporarily unavailable.',
          });
          return;
        }

        if (access === 'not_found') {
          respond({
            ok: false,
            taskId,
            code: 'NOT_FOUND',
            error: 'Task not found.',
          });
          return;
        }

        if (access === 'forbidden') {
          logger.warn(
            { userId: user.id, taskId, socketId: socket.id },
            'Denied unauthorized task subscription attempt',
          );
          respond({
            ok: false,
            taskId,
            code: 'FORBIDDEN',
            error: 'You are not authorized to subscribe to this task.',
          });
          return;
        }

        await socket.join(getTaskRoom(taskId));
        respond({ ok: true, taskId });
      } catch (err) {
        logger.error(
          { err, userId: user.id, taskId },
          'Error authorizing task subscription',
        );
        respond({
          ok: false,
          taskId,
          code: 'SERVICE_UNAVAILABLE',
          error: 'Failed to verify task ownership.',
        });
      }
    });

    socket.on('task:unsubscribe', async (payload, ack) => {
      const parsed = taskIdSchema.safeParse(payload);
      if (!parsed.success) {
        if (typeof ack === 'function') {
          ack({
            ok: false,
            code: 'VALIDATION_ERROR',
            error: 'Invalid task ID format.',
          });
        }
        return;
      }

      await socket.leave(getTaskRoom(parsed.data.taskId));
      if (typeof ack === 'function') {
        ack({ ok: true, taskId: parsed.data.taskId });
      }
    });

    socket.on('disconnect', (reason) => {
      logger.debug(
        { userId: user.id, socketId: socket.id, reason },
        'Socket disconnected',
      );
    });
  });

  return {
    io,
    emitter: new TaskEventEmitter(io),
  };
}
