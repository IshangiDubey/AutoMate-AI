import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as createClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../config/env.js';
import { parseCookieHeader } from '../realtime/cookies.js';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
  TaskSubscriptionAck,
} from '../realtime/events.js';
import {
  clearTaskEventEmitter,
  getTaskEventEmitter,
  setTaskEventEmitter,
} from '../realtime/emitterRegistry.js';
import {
  createSocketServer,
  type TaskAccessAuthorizer,
  type TaskEventEmitter,
  type TypedSocketServer,
} from '../realtime/socket.js';
import { signAccessToken } from '../utils/jwt.js';

type TestClient = ClientSocket<ServerToClientEvents, ClientToServerEvents>;

const OWNER_ID = '507f1f77bcf86cd799439011';
const OTHER_USER_ID = '507f1f77bcf86cd799439022';
const OWNED_TASK_ID = '507f1f77bcf86cd7994390aa';
const MISSING_TASK_ID = '507f1f77bcf86cd7994390bb';
const UNAVAILABLE_TASK_ID = '507f1f77bcf86cd7994390cc';

const taskOwners = new Map<string, string>([[OWNED_TASK_ID, OWNER_ID]]);

const testAuthorizer: TaskAccessAuthorizer = async (taskId, userId) => {
  if (taskId === UNAVAILABLE_TASK_ID) return 'unavailable';
  const owner = taskOwners.get(taskId);
  if (!owner) return 'not_found';
  return owner === userId ? 'allowed' : 'forbidden';
};

function connectClient(
  url: string,
  extraHeaders?: Record<string, string>,
  authPayload?: Record<string, unknown>,
): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const client: TestClient = createClient(url, {
      transports: ['websocket'],
      autoConnect: false,
      reconnection: false,
      extraHeaders,
      auth: authPayload,
    });

    client.once('connect', () => resolve(client));
    client.once('connect_error', (err) => {
      client.close();
      reject(err);
    });
    client.connect();
  });
}

function subscribeTask(
  client: TestClient,
  taskId: string,
): Promise<TaskSubscriptionAck> {
  return new Promise((resolve) => {
    client.emit('task:subscribe', { taskId }, (ack) => resolve(ack));
  });
}

describe('parseCookieHeader', () => {
  it('parses cookies safely including malformed percent-encoding', () => {
    const parsed = parseCookieHeader(
      'foo=bar; automate_token=abc.def.ghi; broken=%E0%A4%A',
    );
    expect(parsed.foo).toBe('bar');
    expect(parsed.automate_token).toBe('abc.def.ghi');
    expect(parsed.broken).toBe('%E0%A4%A');
  });
});

describe('Authenticated Socket.IO Server & Task Ownership', () => {
  let httpServer: HttpServer;
  let io: TypedSocketServer;
  let emitter: TaskEventEmitter;
  let baseUrl: string;
  let ownerToken: string;
  let otherUserToken: string;

  beforeAll(async () => {
    httpServer = createServer();
    const setup = createSocketServer(httpServer, {
      authorizeTaskAccess: testAuthorizer,
      corsOrigins: ['http://localhost:5173'],
      cookieName: env.AUTH_COOKIE_NAME,
    });
    io = setup.io;
    emitter = setup.emitter;

    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });

    const address = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    ownerToken = signAccessToken({
      sub: OWNER_ID,
      email: 'owner@example.com',
      name: 'Owner User',
      role: 'user',
      scopes: ['tools:read', 'sandbox:execute'],
    });

    otherUserToken = signAccessToken({
      sub: OTHER_USER_ID,
      email: 'other@example.com',
      name: 'Other User',
      role: 'user',
      scopes: ['tools:read'],
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => io.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it('rejects unauthenticated connections and spoofed client userId', async () => {
    await expect(
      connectClient(baseUrl, undefined, { userId: OWNER_ID }),
    ).rejects.toThrow(/UNAUTHORIZED/);

    await expect(
      connectClient(baseUrl, { Authorization: 'Bearer not-a-real-jwt' }),
    ).rejects.toThrow(/UNAUTHORIZED/);
  });

  it('authenticates via HTTP-only cookie and enforces task ownership', async () => {
    const ownerClient = await connectClient(baseUrl, {
      Cookie: `${env.AUTH_COOKIE_NAME}=${encodeURIComponent(ownerToken)}`,
    });
    const otherClient = await connectClient(
      baseUrl,
      { Authorization: `Bearer ${otherUserToken}` },
      { userId: OWNER_ID }, // Must be ignored in favor of verified JWT identity
    );

    try {
      const ownerSub = await subscribeTask(ownerClient, OWNED_TASK_ID);
      expect(ownerSub).toEqual({ ok: true, taskId: OWNED_TASK_ID });

      const otherSub = await subscribeTask(otherClient, OWNED_TASK_ID);
      expect(otherSub.ok).toBe(false);
      expect(otherSub.code).toBe('FORBIDDEN');

      const invalidSub = await subscribeTask(ownerClient, 'bad-id');
      expect(invalidSub.ok).toBe(false);
      expect(invalidSub.code).toBe('VALIDATION_ERROR');

      const missingSub = await subscribeTask(ownerClient, MISSING_TASK_ID);
      expect(missingSub.ok).toBe(false);
      expect(missingSub.code).toBe('NOT_FOUND');

      const unavailableSub = await subscribeTask(ownerClient, UNAVAILABLE_TASK_ID);
      expect(unavailableSub.ok).toBe(false);
      expect(unavailableSub.code).toBe('SERVICE_UNAVAILABLE');
    } finally {
      ownerClient.disconnect();
      otherClient.disconnect();
    }
  });

  it('delivers task events only to the authenticated owner room', async () => {
    const ownerClient = await connectClient(baseUrl, {
      Authorization: `Bearer ${ownerToken}`,
    });
    const otherClient = await connectClient(baseUrl, {
      Authorization: `Bearer ${otherUserToken}`,
    });

    try {
      await subscribeTask(ownerClient, OWNED_TASK_ID);

      const ownerReceived = new Promise<{ taskId: string; status: string }>((resolve) => {
        ownerClient.once('task:completed', (payload) => resolve(payload));
      });

      let otherReceivedEvent = false;
      otherClient.on('task:completed', () => {
        otherReceivedEvent = true;
      });

      emitter.emitTaskCompleted(OWNER_ID, {
        taskId: OWNED_TASK_ID,
        status: 'completed',
        finalAnswer: 'Done',
        verificationPassed: true,
        verificationSummary: 'Passed checks',
        durationMs: 420,
      });

      const payload = await ownerReceived;
      expect(payload.taskId).toBe(OWNED_TASK_ID);
      expect(payload.status).toBe('completed');

      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(otherReceivedEvent).toBe(false);
    } finally {
      ownerClient.disconnect();
      otherClient.disconnect();
    }
  });

  it('delivers tool and sandbox events strictly to the authenticated owner room', async () => {
    const ownerClient = await connectClient(baseUrl, {
      Authorization: `Bearer ${ownerToken}`,
    });
    const otherClient = await connectClient(baseUrl, {
      Authorization: `Bearer ${otherUserToken}`,
    });

    try {
      const ownerToolEvent = new Promise<{ executionId: string; toolId: string }>(
        (resolve) => {
          ownerClient.once('tool:execution_started', (payload) => resolve(payload));
        },
      );
      const ownerSandboxEvent = new Promise<{ containerName: string }>((resolve) => {
        ownerClient.once('sandbox:started', (payload) => resolve(payload));
      });

      let otherSawToolEvent = false;
      otherClient.on('tool:execution_started', () => {
        otherSawToolEvent = true;
      });
      otherClient.on('sandbox:started', () => {
        otherSawToolEvent = true;
      });

      emitter.emitToolExecutionStarted(OWNER_ID, {
        taskId: OWNED_TASK_ID,
        executionId: 'exec-iso-1',
        toolId: 'sandbox.execute_code',
        stepIndex: 0,
        riskLevel: 'medium',
      });
      emitter.emitSandboxStarted(OWNER_ID, {
        taskId: OWNED_TASK_ID,
        executionId: 'exec-iso-1',
        containerName: 'automate-sbx-iso1',
        language: 'python',
        image: 'python:3.12-alpine',
      });

      expect((await ownerToolEvent).executionId).toBe('exec-iso-1');
      expect((await ownerSandboxEvent).containerName).toBe('automate-sbx-iso1');

      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(otherSawToolEvent).toBe(false);
    } finally {
      ownerClient.disconnect();
      otherClient.disconnect();
    }
  });

  it('supports clean unsubscribe and re-subscription after reconnect', async () => {
    const client = await connectClient(baseUrl, {
      Cookie: `${env.AUTH_COOKIE_NAME}=${encodeURIComponent(ownerToken)}`,
    });

    try {
      const sub1 = await subscribeTask(client, OWNED_TASK_ID);
      expect(sub1.ok).toBe(true);

      const unsub = await new Promise<TaskSubscriptionAck>((resolve) => {
        client.emit('task:unsubscribe', { taskId: OWNED_TASK_ID }, (ack) =>
          resolve(ack),
        );
      });
      expect(unsub.ok).toBe(true);

      client.disconnect();

      const reconnected = await connectClient(baseUrl, {
        Cookie: `${env.AUTH_COOKIE_NAME}=${encodeURIComponent(ownerToken)}`,
      });
      try {
        const sub2 = await subscribeTask(reconnected, OWNED_TASK_ID);
        expect(sub2.ok).toBe(true);
      } finally {
        reconnected.disconnect();
      }
    } finally {
      client.disconnect();
    }
  });
});

describe('TaskEventEmitter registry', () => {
  it('registers, retrieves, and clears the active emitter without importing index.ts', () => {
    clearTaskEventEmitter();
    expect(getTaskEventEmitter()).toBeNull();

    const fakeEmitter = { emitTaskCompleted: () => {} } as unknown as TaskEventEmitter;
    setTaskEventEmitter(fakeEmitter);
    expect(getTaskEventEmitter()).toBe(fakeEmitter);

    clearTaskEventEmitter();
    expect(getTaskEventEmitter()).toBeNull();
  });
});
