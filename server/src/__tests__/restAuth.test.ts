/**
 * HTTP-level REST authentication, scope authorization, and cross-user isolation tests.
 *
 * NOTE: Uses a mocked database-connection flag (`isDatabaseConnected() === true`)
 * and Mongoose query spies so real Express routing, JWT auth, `requireScope`,
 * Zod validation, and `{ userId }` ownership query construction are verified
 * without requiring a live MongoDB daemon. Live MongoDB CRUD tests are separate.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config/db.js', () => ({
  isDatabaseConnected: () => true,
  getDatabaseStatus: () => 'connected',
  connectDatabase: vi.fn(),
  disconnectDatabase: vi.fn(),
}));

import { createApp } from '../app.js';
import { requireScope } from '../middleware/auth.js';
import {
  ApprovalRequestModel,
  ConversationModel,
  DatasetModel,
  ProductivityItemModel,
  ProjectArtifactModel,
  TaskModel,
  TransactionModel,
} from '../models/index.js';
import { signAccessToken } from '../utils/jwt.js';

const USER_A = '507f1f77bcf86cd799439011';
const USER_B = '507f1f77bcf86cd799439022';
const DOC_ID = '507f1f77bcf86cd7994390aa';

function makeToken(userId: string, scopes: string[], role: 'user' | 'admin' = 'user') {
  return signAccessToken({
    sub: userId,
    email: `${userId}@example.com`,
    name: 'Test User',
    role,
    scopes,
  });
}

function mockQueryChain<T>(resolved: T) {
  const chain = {
    sort: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    lean: vi.fn().mockResolvedValue(resolved),
    then: (onFulfilled: (v: T) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(resolved).then(onFulfilled, onRejected),
  };
  return chain;
}

describe('requireScope middleware (unit fail-closed checks)', () => {
  const runMiddleware = (req: Partial<Request>, ...scopes: string[]) =>
    new Promise<unknown>((resolve) => {
      const next: NextFunction = (err?: unknown) => resolve(err ?? null);
      requireScope(...scopes)(req as Request, {} as Response, next);
    });

  it('fails closed when req.user or req.user.scopes is missing or non-array', async () => {
    const errNoUser = await runMiddleware({}, 'artifacts:read');
    expect(errNoUser).toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

    const errNoScopes = await runMiddleware(
      { user: { id: USER_A, email: 'a@x.com', name: 'A', role: 'user' } as Request['user'] },
      'artifacts:read',
    );
    expect(errNoScopes).toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

    const errEmpty = await runMiddleware(
      {
        user: {
          id: USER_A,
          email: 'a@x.com',
          name: 'A',
          role: 'user',
          scopes: [],
        },
      },
      'artifacts:read',
    );
    expect(errEmpty).toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
  });

  it('requires ALL listed scopes and succeeds when all are present', async () => {
    const errPartial = await runMiddleware(
      {
        user: {
          id: USER_A,
          email: 'a@x.com',
          name: 'A',
          role: 'user',
          scopes: ['artifacts:read'],
        },
      },
      'artifacts:read',
      'artifacts:write',
    );
    expect(errPartial).toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });

    const ok = await runMiddleware(
      {
        user: {
          id: USER_A,
          email: 'a@x.com',
          name: 'A',
          role: 'user',
          scopes: ['artifacts:read', 'artifacts:write'],
        },
      },
      'artifacts:read',
      'artifacts:write',
    );
    expect(ok).toBeNull();
  });
});

describe('REST API authentication, scopes, and cross-user isolation (mocked DB boundary)', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createServer(createApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  const authHeader = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });

  it('rejects unauthenticated requests with 401 across all protected routes', async () => {
    const paths = [
      '/api/agents',
      '/api/tools',
      '/api/artifacts',
      '/api/datasets',
      '/api/productivity',
      '/api/finance/transactions',
      '/api/tasks',
      '/api/approvals',
      '/api/conversations',
    ];

    for (const path of paths) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status, `Expected 401 for ${path}`).toBe(401);
    }
  });

  it('rejects authenticated users with empty scopes (403) on scope-protected endpoints', async () => {
    const emptyToken = makeToken(USER_A, []);
    const endpoints: Array<[string, string]> = [
      ['GET', '/api/agents'],
      ['GET', '/api/tools'],
      ['GET', '/api/tools/executions'],
      ['GET', '/api/artifacts'],
      ['GET', `/api/artifacts/${DOC_ID}`],
      ['DELETE', `/api/artifacts/${DOC_ID}`],
      ['GET', '/api/datasets'],
      ['GET', '/api/productivity'],
      ['GET', '/api/finance/transactions'],
      ['GET', '/api/finance/summary'],
      ['GET', '/api/finance/budgets'],
    ];

    for (const [method, path] of endpoints) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: authHeader(emptyToken),
      });
      expect(res.status, `Expected 403 for ${method} ${path}`).toBe(403);
    }
  });

  it('rejects read-only users with 403 on write endpoints', async () => {
    const readOnlyToken = makeToken(USER_A, [
      'tools:read',
      'artifacts:read',
      'data:read',
      'productivity:read',
      'finance:read',
    ]);

    const writeChecks: Array<[string, string, unknown?]> = [
      ['DELETE', `/api/artifacts/${DOC_ID}`],
      ['POST', '/api/datasets', { name: 'a.csv', format: 'csv', content: 'x\n1' }],
      ['DELETE', `/api/datasets/${DOC_ID}`],
      ['POST', '/api/productivity', { type: 'task', title: 'Test task' }],
      ['DELETE', `/api/productivity/${DOC_ID}`],
      [
        'POST',
        '/api/finance/transactions',
        {
          type: 'expense',
          amount: '10.00',
          category: 'food',
          occurredAt: '2026-05-10T10:00:00Z',
        },
      ],
      ['PUT', '/api/finance/budgets', { category: 'food', period: '2026-05', limit: '500' }],
      ['DELETE', `/api/finance/transactions/${DOC_ID}`],
    ];

    for (const [method, path, body] of writeChecks) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: authHeader(readOnlyToken),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `Expected 403 for ${method} ${path}`).toBe(403);
    }
  });

  it('allows authorized users and always scopes list queries to req.user.id (ignoring spoofed query userId)', async () => {
    const token = makeToken(USER_A, [
      'tools:read',
      'artifacts:read',
      'data:read',
      'productivity:read',
      'finance:read',
    ]);

    const artSpy = vi
      .spyOn(ProjectArtifactModel, 'find')
      .mockReturnValue(mockQueryChain([]) as never);
    const dsSpy = vi
      .spyOn(DatasetModel, 'find')
      .mockReturnValue(mockQueryChain([]) as never);
    const prodSpy = vi
      .spyOn(ProductivityItemModel, 'find')
      .mockReturnValue(mockQueryChain([]) as never);
    const txSpy = vi
      .spyOn(TransactionModel, 'find')
      .mockReturnValue(mockQueryChain([]) as never);

    const agentsRes = await fetch(`${baseUrl}/api/agents`, { headers: authHeader(token) });
    expect(agentsRes.status).toBe(200);
    const agentsBody = (await agentsRes.json()) as { agents: Array<{ name: string }> };
    expect(agentsBody.agents.map((a) => a.name)).toEqual([
      'Research',
      'Development',
      'DataAnalysis',
      'Productivity',
      'Finance',
    ]);

    const toolsRes = await fetch(`${baseUrl}/api/tools`, { headers: authHeader(token) });
    expect(toolsRes.status).toBe(200);

    for (const path of [
      `/api/artifacts?userId=${USER_B}`,
      `/api/datasets?userId=${USER_B}`,
      `/api/productivity?userId=${USER_B}`,
      `/api/finance/transactions?userId=${USER_B}`,
    ]) {
      const res = await fetch(`${baseUrl}${path}`, { headers: authHeader(token) });
      expect(res.status, `Expected 200 for ${path}`).toBe(200);
    }

    expect(artSpy).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_A }));
    expect(dsSpy).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_A }));
    expect(prodSpy).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_A }));
    expect(txSpy).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_A }));
  });

  it('enforces cross-user isolation (404) when User B queries User A resource IDs', async () => {
    const tokenB = makeToken(USER_B, [
      'tools:read',
      'artifacts:read',
      'artifacts:write',
      'data:read',
      'data:write',
      'productivity:read',
      'productivity:write',
      'finance:read',
      'finance:write',
    ]);

    const artSpy = vi
      .spyOn(ProjectArtifactModel, 'findOne')
      .mockReturnValue(mockQueryChain(null) as never);
    const artDelSpy = vi
      .spyOn(ProjectArtifactModel, 'findOneAndDelete')
      .mockReturnValue(mockQueryChain(null) as never);
    const dsSpy = vi
      .spyOn(DatasetModel, 'findOne')
      .mockReturnValue(mockQueryChain(null) as never);
    const prodSpy = vi
      .spyOn(ProductivityItemModel, 'findOne')
      .mockReturnValue(mockQueryChain(null) as never);
    const txSpy = vi
      .spyOn(TransactionModel, 'findOne')
      .mockReturnValue(mockQueryChain(null) as never);
    const taskSpy = vi
      .spyOn(TaskModel, 'findOne')
      .mockReturnValue(mockQueryChain(null) as never);
    const apprSpy = vi
      .spyOn(ApprovalRequestModel, 'findOne')
      .mockReturnValue(mockQueryChain(null) as never);
    const convSpy = vi
      .spyOn(ConversationModel, 'findOne')
      .mockReturnValue(mockQueryChain(null) as never);

    const checks: Array<[string, string]> = [
      ['GET', `/api/artifacts/${DOC_ID}`],
      ['DELETE', `/api/artifacts/${DOC_ID}`],
      ['GET', `/api/datasets/${DOC_ID}`],
      ['GET', `/api/productivity/${DOC_ID}`],
      ['GET', `/api/finance/transactions/${DOC_ID}`],
      ['GET', `/api/tasks/${DOC_ID}`],
      ['GET', `/api/approvals/${DOC_ID}`],
      ['GET', `/api/conversations/${DOC_ID}`],
    ];

    for (const [method, path] of checks) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: authHeader(tokenB),
      });
      expect(res.status, `Expected 404 for ${method} ${path}`).toBe(404);
    }

    for (const spy of [
      artSpy,
      artDelSpy,
      dsSpy,
      prodSpy,
      txSpy,
      taskSpy,
      apprSpy,
      convSpy,
    ]) {
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ _id: DOC_ID, userId: USER_B }),
      );
    }
  });
});
