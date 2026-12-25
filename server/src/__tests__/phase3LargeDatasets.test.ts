/**
 * Phase 3 verification tests: DataAnalysis large-file support.
 *
 * Covers:
 *  1. Route-scoped 5 MB dataset upload limit while keeping global Express JSON limit at 1 MB.
 *  2. Upload validation (CSV, JSON, TXT, >64 KB, ~4.8 MB, >5 MB, invalid format, malformed, empty,
 *     unauthenticated, cross-user isolation) using mocked DB boundary.
 *  3. Ephemeral read-only `/sandbox/input.json` Docker transport, security flags, and cleanup on
 *     success, error, timeout, and cancellation (mocked spawner unit tests).
 *  4. DataAnalysisAgent >64 KB dataset execution via `inputFileContent` + audit record compaction.
 *  5. Live Docker >64 KB file-mount integration test (honestly logged as NOT RUN if Docker is stopped).
 */
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../config/db.js', () => ({
  isDatabaseConnected: () => true,
  getDatabaseStatus: () => 'connected',
  connectDatabase: vi.fn(),
  disconnectDatabase: vi.fn(),
}));

import { createApp } from '../app.js';
import { DataAnalysisAgent } from '../agents/dataAnalysisAgent.js';
import type { LLMProvider } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import { DatasetModel } from '../models/index.js';
import {
  DockerSandboxRunner,
  PYTHON_DATA_ANALYSIS_SCRIPT,
  ToolExecutionEngine,
  ToolRegistry,
  buildDockerRunArgs,
  createParseDatasetTool,
  createSandboxCodeTool,
  type DatasetRecord,
  type DatasetRepository,
  type ToolExecutionPersistence,
  type ToolExecutionRecord,
} from '../tools/index.js';
import type { SandboxConfig } from '../tools/sandbox/config.js';
import { SANDBOX_INPUT_FILENAME } from '../tools/sandbox/dockerRunner.js';
import { signAccessToken } from '../utils/jwt.js';

const USER_A = '507f1f77bcf86cd799439011';
const USER_B = '507f1f77bcf86cd799439022';
const TASK_ID = '507f1f77bcf86cd7994390aa';
const DS_ID = '507f1f77bcf86cd7994390dd';

const BASE_SANDBOX_CONFIG: SandboxConfig = {
  enabled: true,
  pythonImage: 'python:3.12-alpine',
  nodeImage: 'node:22-alpine',
  timeoutMs: 15_000,
  memoryMb: 256,
  cpus: 0.5,
  pidsLimit: 64,
  tmpfsMb: 64,
  networkMode: 'none',
  user: '65534:65534',
  maxOutputBytes: 65_536,
};

function makeToken(userId: string, scopes: string[]) {
  return signAccessToken({
    sub: userId,
    email: `${userId}@example.com`,
    name: 'Test User',
    role: 'user',
    scopes,
  });
}

function makeFakeChild(): ChildProcess & {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  kill: ReturnType<typeof vi.fn<(signal?: NodeJS.Signals | number) => boolean>>;
} {
  const child = new EventEmitter() as ChildProcess & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdin: PassThrough;
    kill: ReturnType<typeof vi.fn<(signal?: NodeJS.Signals | number) => boolean>>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.kill = vi.fn<(signal?: NodeJS.Signals | number) => boolean>(() => true);
  return child;
}

function extractMountDir(args: string[]): string {
  const vIdx = args.indexOf('-v');
  if (vIdx < 0 || !args[vIdx + 1]) {
    throw new Error('Missing -v mount arg');
  }
  const spec = args[vIdx + 1];
  const suffix = ':/sandbox:ro';
  expect(spec.endsWith(suffix)).toBe(true);
  return spec.slice(0, -suffix.length);
}

function buildCsvOfApproxBytes(targetBytes: number, maxRows = 45_000): string {
  const header = 'day,metric,label\n';
  const rows: string[] = [header];
  let total = Buffer.byteLength(header, 'utf8');
  let i = 0;
  while (total < targetBytes && i < maxRows) {
    i += 1;
    const line = `${i},${(i * 1.5).toFixed(2)},${'x'.repeat(90)}\n`;
    rows.push(line);
    total += Buffer.byteLength(line, 'utf8');
  }
  return rows.join('');
}

function makeMemoryToolPersistence(): ToolExecutionPersistence & {
  records: Map<string, ToolExecutionRecord>;
} {
  const records = new Map<string, ToolExecutionRecord>();
  return {
    records,
    async findByIdempotencyKey(key, userId) {
      for (const r of records.values()) {
        if (r.idempotencyKey === key && r.userId === userId) return { ...r };
      }
      return null;
    },
    async findByExecutionId(id, userId) {
      const r = records.get(id);
      return r && r.userId === userId ? { ...r } : null;
    },
    async save(record) {
      records.set(record.executionId, { ...record });
      return { ...record };
    },
  };
}

describe('Phase 3 — Route-Scoped Dataset Upload Limit & Validation (mocked DB boundary)', () => {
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
    vi.spyOn(DatasetModel, 'create').mockImplementation(async (doc: unknown) => {
      const d = doc as Record<string, unknown>;
      return {
        toObject: () => ({ _id: DS_ID, ...d, createdAt: new Date(), updatedAt: new Date() }),
      } as never;
    });
  });

  const tokenA = () => makeToken(USER_A, ['data:read', 'data:write']);
  const tokenB = () => makeToken(USER_B, ['data:read', 'data:write']);

  it('accepts valid small CSV, JSON, TXT, >64 KB, and ~4.8 MB datasets on POST /api/datasets', async () => {
    const authHeaders = {
      Authorization: `Bearer ${tokenA()}`,
      'Content-Type': 'application/json',
    };

    const smallCases = [
      { name: 'small.csv', format: 'csv', content: 'x,y\n1,2\n3,4' },
      { name: 'small.json', format: 'json', content: JSON.stringify([{ a: 1 }, { a: 2 }]) },
      { name: 'small.txt', format: 'txt', content: 'hello 123\nworld 456' },
      { name: 'medium_150kb.csv', format: 'csv', content: buildCsvOfApproxBytes(150_000) },
      { name: 'large_4_8mb.csv', format: 'csv', content: buildCsvOfApproxBytes(4_800_000) },
    ];

    for (const payload of smallCases) {
      const res = await fetch(`${baseUrl}/api/datasets`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(payload),
      });
      expect(res.status, `Expected 201 for ${payload.name}`).toBe(201);
    }
  });

  it('rejects >5 MB datasets on POST /api/datasets and keeps global 1 MB limit on other routes', async () => {
    const authHeaders = {
      Authorization: `Bearer ${tokenA()}`,
      'Content-Type': 'application/json',
    };

    // >5 MB raw content rejected by dataset validator (400) or body parser (413)
    const over5MbCsv = buildCsvOfApproxBytes(5_300_000, 60_000);
    const overRes = await fetch(`${baseUrl}/api/datasets`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'too_big.csv', format: 'csv', content: over5MbCsv }),
    });
    expect([400, 413]).toContain(overRes.status);

    // Other routes MUST STILL enforce the restrictive 1 MB global JSON body limit!
    const largeOtherBody = JSON.stringify({ objective: 'a'.repeat(1_200_000) });
    const tasksRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: authHeaders,
      body: largeOtherBody,
    });
    expect(tasksRes.status).toBe(413);
    const errJson = (await tasksRes.json()) as { error: { code: string } };
    expect(errJson.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('rejects invalid format, malformed content, empty dataset, unauthenticated, and cross-user access', async () => {
    const authHeaders = {
      Authorization: `Bearer ${tokenA()}`,
      'Content-Type': 'application/json',
    };

    // Unauthenticated rejected BEFORE route-scoped body parsing
    const unauthRes = await fetch(`${baseUrl}/api/datasets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x.csv', format: 'csv', content: 'x\n1' }),
    });
    expect(unauthRes.status).toBe(401);

    const invalidCases = [
      { name: 'bad.xml', format: 'xml', content: '<a/>' },
      { name: 'malformed.json', format: 'json', content: '{not json' },
      { name: 'malformed.csv', format: 'csv', content: 'a,b\n"unterminated' },
      { name: 'empty.txt', format: 'txt', content: '   \n  ' },
    ];
    for (const c of invalidCases) {
      const res = await fetch(`${baseUrl}/api/datasets`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(c),
      });
      expect(res.status, `Expected 400 for ${c.name}`).toBe(400);
    }

    // Cross-user isolation: User B gets 404 for User A's dataset ID
    const findOneSpy = vi.spyOn(DatasetModel, 'findOne').mockReturnValue({
      lean: vi.fn().mockResolvedValue(null),
    } as never);
    const crossRes = await fetch(`${baseUrl}/api/datasets/${DS_ID}`, {
      headers: { Authorization: `Bearer ${tokenB()}` },
    });
    expect(crossRes.status).toBe(404);
    expect(findOneSpy).toHaveBeenCalledWith({ _id: DS_ID, userId: USER_B });
  });
});

describe('Phase 3 — Docker Read-Only File Transport & Cleanup (Mocked Spawner Unit Tests)', () => {
  it('mounts input.json strictly read-only, preserves all hardening flags, and cleans up temp dir on success', async () => {
    let capturedMountDir = '';
    let capturedFileContent = '';
    let capturedArgs: string[] = [];

    const spawner = vi.fn((cmd: string, args: string[]) => {
      const child = makeFakeChild();
      if (cmd === 'docker' && args[0] === 'info') {
        setImmediate(() => {
          child.stdout.write('29.7.2\n');
          child.emit('close', 0);
        });
      } else if (cmd === 'docker' && args[0] === 'run') {
        capturedArgs = args;
        capturedMountDir = extractMountDir(args);
        capturedFileContent = readFileSync(
          join(capturedMountDir, SANDBOX_INPUT_FILENAME),
          'utf8',
        );
        setImmediate(() => {
          child.stdout.write('{"ok":true}');
          child.emit('close', 0);
        });
      } else {
        setImmediate(() => child.emit('close', 0));
      }
      return child;
    });

    const largePayload = JSON.stringify({ data: 'y'.repeat(120_000) });
    const runner = new DockerSandboxRunner({ config: BASE_SANDBOX_CONFIG, spawner });
    const res = await runner.run({
      language: 'python',
      code: PYTHON_DATA_ANALYSIS_SCRIPT,
      inputFileContent: largePayload,
    });

    expect(res.exitCode).toBe(0);
    expect(capturedFileContent).toBe(largePayload);
    expect(capturedArgs).toContain('--user');
    expect(capturedArgs).toContain('65534:65534');
    expect(capturedArgs).toContain('--privileged=false');
    expect(capturedArgs).toContain('--cap-drop');
    expect(capturedArgs).toContain('ALL');
    expect(capturedArgs).toContain('no-new-privileges:true');
    expect(capturedArgs).toContain('--read-only');
    expect(capturedArgs).toContain('--network');
    expect(capturedArgs).toContain('none');
    expect(capturedArgs).toContain('--ipc');
    expect(capturedArgs.join(' ')).not.toContain('docker.sock');
    // Temp dir & input.json MUST be removed after completion
    expect(existsSync(capturedMountDir)).toBe(false);
  });

  it('rejects oversized inputFileContent, invalid scriptFileName, unavailable Docker, and cleans up on error/timeout/cancel', async () => {
    // Reject invalid scriptFileName
    expect(() =>
      buildDockerRunArgs({
        containerName: 'automate-sbx-abc123',
        language: 'python',
        hostScriptDir: '/tmp/automate-sbx-test',
        scriptFileName: '../../etc/passwd',
        config: BASE_SANDBOX_CONFIG,
      }),
    ).toThrow(/Invalid sandbox script filename/i);

    // Reject oversized input file without spawning Docker
    const noSpawn = vi.fn();
    const cappedRunner = new DockerSandboxRunner({
      config: BASE_SANDBOX_CONFIG,
      maxInputFileBytes: 100,
      spawner: (cmd, args) => {
        noSpawn(cmd, args);
        const child = makeFakeChild();
        setImmediate(() => {
          child.stdout.write('29.7.2\n');
          child.emit('close', 0);
        });
        return child;
      },
    });
    await expect(
      cappedRunner.run({
        language: 'python',
        code: 'print(1)',
        inputFileContent: 'z'.repeat(150),
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_INPUT_INVALID' });

    // Docker unavailable fails closed (never executes on host)
    const downRunner = new DockerSandboxRunner({
      config: BASE_SANDBOX_CONFIG,
      spawner: () => {
        const child = makeFakeChild();
        setImmediate(() => {
          child.stderr.write('daemon down');
          child.emit('close', 1);
        });
        return child;
      },
    });
    await expect(
      downRunner.run({ language: 'python', code: 'print(1)', inputFileContent: '{}' }),
    ).rejects.toMatchObject({ toolCode: 'DOCKER_UNAVAILABLE' });

    // Cleanup on error, timeout, and cancellation
    for (const mode of ['error', 'timeout', 'cancel'] as const) {
      let mountDir = '';
      const controller = new AbortController();
      const runner = new DockerSandboxRunner({
        config: BASE_SANDBOX_CONFIG,
        spawner: (cmd, args) => {
          const child = makeFakeChild();
          if (cmd === 'docker' && args[0] === 'info') {
            setImmediate(() => {
              child.stdout.write('29.7.2\n');
              child.emit('close', 0);
            });
          } else if (cmd === 'docker' && args[0] === 'run') {
            mountDir = extractMountDir(args);
            if (mode === 'error') {
              setImmediate(() => child.emit('close', 1));
            } else if (mode === 'timeout') {
              setTimeout(() => child.emit('close', 137), 800);
            } else {
              setTimeout(() => controller.abort(), 50);
              child.kill.mockImplementation(() => {
                setImmediate(() => child.emit('close', 137));
                return true;
              });
            }
          } else {
            setImmediate(() => child.emit('close', 0));
          }
          return child;
        },
      });

      const res = await runner.run({
        language: 'python',
        code: 'print(1)',
        inputFileContent: JSON.stringify({ mode }),
        timeoutMs: mode === 'timeout' ? 500 : 5000,
        signal: mode === 'cancel' ? controller.signal : undefined,
      });

      if (mode === 'timeout') expect(res.timedOut).toBe(true);
      if (mode === 'cancel') expect(res.cancelled).toBe(true);
      expect(existsSync(mountDir), `Temp dir leaked in mode=${mode}`).toBe(false);
    }
  });

  it('passes >64 KB dataset through DataAnalysisAgent via inputFileContent and compacts audit record', async () => {
    const spawner = vi.fn((cmd: string, args: string[]) => {
      const child = makeFakeChild();
      if (cmd === 'docker' && args[0] === 'info') {
        setImmediate(() => {
          child.stdout.write('29.7.2\n');
          child.emit('close', 0);
        });
      } else if (cmd === 'docker' && args[0] === 'run') {
        const dir = extractMountDir(args);
        const content = readFileSync(join(dir, SANDBOX_INPUT_FILENAME), 'utf8');
        const parsed = JSON.parse(content) as { rows: unknown[] };
        setImmediate(() => {
          child.stdout.write(JSON.stringify({ rowCount: parsed.rows.length, statistics: {} }));
          child.emit('close', 0);
        });
      } else {
        setImmediate(() => child.emit('close', 0));
      }
      return child;
    });

    const runner = new DockerSandboxRunner({ config: BASE_SANDBOX_CONFIG, spawner });
    const toolPersistence = makeMemoryToolPersistence();
    const repo: DatasetRepository = {
      findById: async () => null,
      listByUser: async () => [],
      create: async (d) => ({ id: DS_ID, ...d }) as DatasetRecord,
      deleteById: async () => false,
    };
    const registry = new ToolRegistry();
    registry.register(createSandboxCodeTool(runner));
    registry.register(
      createParseDatasetTool({ repository: repo, maxBytes: 5 * 1024 * 1024, maxRows: 50_000 }),
    );
    const engine = new ToolExecutionEngine({ registry, persistence: toolPersistence });

    const llm: LLMProvider = {
      getMetadata: () => ({
        provider: 'gemini',
        model: 'fake',
        configured: true,
        supportsStructuredOutput: true,
        supportsUsageMetadata: false,
      }),
      async generateText() {
        return {
          content: 'ok',
          provider: 'gemini',
          model: 'fake',
          finishReason: 'stop',
          latencyMs: 1,
          usage: createUnavailableUsage(),
        };
      },
      async generateStructured(req) {
        return {
          data: req.schema.parse({
            summary: 'Analyzed large dataset.',
            keyInsights: ['Processed via read-only mounted input file.'],
            answer: 'Done.',
            caveats: [],
          }),
          rawContent: '{}',
          provider: 'gemini',
          model: 'fake',
          finishReason: 'stop',
          latencyMs: 1,
          usage: createUnavailableUsage(),
        };
      },
    };

    const csv = buildCsvOfApproxBytes(150_000);
    const agent = new DataAnalysisAgent();
    const result = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: ['data:read', 'data:write', 'sandbox:execute'],
      objective: 'Analyze large CSV',
      step: {
        stepIndex: 0,
        title: 'Analyze CSV',
        description: 'Run stats on >64KB CSV',
        agent: 'DataAnalysis',
        toolName: null,
        toolInput: { name: 'big.csv', format: 'csv', content: csv },
        requiresApproval: false,
        riskLevel: 'low',
        approvalReason: null,
        acceptanceCriteria: 'Completed without 64 KB stdin limit',
        status: 'pending',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: llm,
      toolExecutor: engine,
      remainingDurationMs: 20_000,
    });

    expect(result.success).toBe(true);
    const sandboxRec = Array.from(toolPersistence.records.values()).find(
      (r) => r.toolId === 'sandbox.execute_code',
    )!;
    const sanitized = sandboxRec.sanitizedInput as Record<string, unknown>;
    expect(String(sanitized.inputFileContent)).toMatch(/^\[FILE_CONTENT: \d+ bytes\]$/);
  });
});

describe('Phase 3 — Live Docker >64 KB Read-Only File Mount (Conditional)', () => {
  it('analyzes a >120 KB dataset via /sandbox/input.json inside real Docker and verifies read-only mount', async () => {
    const liveRunner = new DockerSandboxRunner({ config: BASE_SANDBOX_CONFIG });
    const availability = await liveRunner.checkAvailability(3000);
    if (!availability.available) {
      console.warn(
        `[NOT RUN — DOCKER UNAVAILABLE] Live Docker >64 KB test skipped: ${availability.reason}`,
      );
      return;
    }

    const rows = Array.from({ length: 1500 }, (_, i) => ({
      day: i + 1,
      metric: i * 2,
      pad: 'a'.repeat(60),
    }));
    const payload = JSON.stringify({
      format: 'csv',
      columns: ['day', 'metric', 'pad'],
      rows,
      lines: [],
    });
    expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(100_000);

    const res = await liveRunner.run({
      language: 'python',
      code: PYTHON_DATA_ANALYSIS_SCRIPT,
      inputFileContent: payload,
      timeoutMs: 15_000,
    });
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      rowCount: number;
      statistics: { metric: { mean: number; min: number; max: number } };
    };
    expect(parsed.rowCount).toBe(1500);
    expect(parsed.statistics.metric.min).toBe(0);
    expect(parsed.statistics.metric.max).toBe(2998);
    expect(parsed.statistics.metric.mean).toBe(1499);

    // Verify /sandbox/input.json is strictly read-only inside the container
    const roCheck = await liveRunner.run({
      language: 'python',
      code: [
        'import os, socket',
        'print("UID=" + str(os.getuid()))',
        'print("SOCK=" + str(os.path.exists("/var/run/docker.sock")))',
        'try:',
        '    open("/sandbox/input.json", "w").write("tamper")',
        '    print("INPUT_RO=FALSE")',
        'except Exception:',
        '    print("INPUT_RO=TRUE")',
        'try:',
        '    socket.create_connection(("1.1.1.1", 53), timeout=1)',
        '    print("NET=OPEN")',
        'except Exception:',
        '    print("NET=BLOCKED")',
      ].join('\n'),
      inputFileContent: '{"check":true}',
      timeoutMs: 15_000,
    });
    expect(roCheck.exitCode).toBe(0);
    expect(roCheck.stdout).toContain('UID=65534');
    expect(roCheck.stdout).toContain('SOCK=False');
    expect(roCheck.stdout).toContain('INPUT_RO=TRUE');
    expect(roCheck.stdout).toContain('NET=BLOCKED');
  }, 45_000);
});
