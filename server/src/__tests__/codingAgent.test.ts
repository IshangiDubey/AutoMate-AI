import { describe, expect, it } from 'vitest';
import { CodingAgent } from '../agents/codingAgent.js';
import { createDefaultAgentRegistry } from '../agents/registry.js';
import type { LLMProvider } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import {
  DockerSandboxRunner,
  ToolExecutionEngine,
  ToolRegistry,
  computeArtifactHash,
  computeInputHash,
  createOverwriteArtifactTool,
  createSandboxCodeTool,
  createSaveArtifactTool,
  createValidateArtifactTool,
  validateArtifactSize,
  validateSafeFilename,
  type ProjectArtifactRecord,
  type ProjectArtifactRepository,
  type ToolExecutionPersistence,
  type ToolExecutionRecord,
  type VerifiedApprovalBinding,
} from '../tools/index.js';
import type { SandboxConfig } from '../tools/sandbox/config.js';

const USER_A = '507f1f77bcf86cd799439011';
const USER_B = '507f1f77bcf86cd799439022';
const TASK_ID = '507f1f77bcf86cd7994390aa';
const FULL_SCOPES = ['tools:read', 'sandbox:execute', 'artifacts:read', 'artifacts:write'];

const LIVE_SANDBOX_CONFIG: SandboxConfig = {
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

function createMemoryToolPersistence(): ToolExecutionPersistence {
  const store = new Map<string, ToolExecutionRecord>();
  return {
    async findByIdempotencyKey(key, userId) {
      for (const rec of store.values()) {
        if (rec.idempotencyKey === key && rec.userId === userId) return { ...rec };
      }
      return null;
    },
    async findByExecutionId(id, userId) {
      const rec = store.get(id);
      return rec && rec.userId === userId ? { ...rec } : null;
    },
    async save(record) {
      store.set(record.executionId, { ...record });
      return { ...record };
    },
  };
}

function createMemoryArtifactRepo(): ProjectArtifactRepository & {
  items: Map<string, ProjectArtifactRecord>;
} {
  const items = new Map<string, ProjectArtifactRecord>();
  let seq = 1;
  const keyOf = (userId: string, filename: string) => `${userId}::${filename}`;

  return {
    items,
    async findByFilename(userId, filename) {
      const rec = items.get(keyOf(userId, filename));
      return rec ? { ...rec } : null;
    },
    async findById(userId, artifactId) {
      for (const rec of items.values()) {
        if (rec.id === artifactId && rec.userId === userId) return { ...rec };
      }
      return null;
    },
    async listByUser(userId, taskId) {
      return Array.from(items.values())
        .filter((r) => r.userId === userId && (!taskId || r.taskId === taskId))
        .map((r) => ({ ...r }));
    },
    async createNew(data) {
      const id = `art-${seq++}`;
      const rec: ProjectArtifactRecord = {
        id,
        userId: data.userId,
        taskId: data.taskId,
        conversationId: data.conversationId ?? null,
        filename: data.filename,
        language: data.language,
        content: data.content,
        sizeBytes: data.sizeBytes,
        contentHash: data.contentHash,
        version: 1,
        lastExecutionId: data.lastExecutionId ?? null,
        verified: data.verified,
      };
      items.set(keyOf(data.userId, data.filename), rec);
      return { ...rec };
    },
    async overwriteExisting(data) {
      const k = keyOf(data.userId, data.filename);
      const existing = items.get(k);
      if (!existing) return null;
      const updated: ProjectArtifactRecord = {
        ...existing,
        taskId: data.taskId,
        language: data.language,
        content: data.content,
        sizeBytes: data.sizeBytes,
        contentHash: data.contentHash,
        lastExecutionId: data.lastExecutionId ?? null,
        verified: data.verified,
        version: existing.version + 1,
      };
      items.set(k, updated);
      return { ...updated };
    },
    async deleteById(userId, artifactId) {
      for (const [k, rec] of items.entries()) {
        if (rec.id === artifactId && rec.userId === userId) {
          items.delete(k);
          return true;
        }
      }
      return false;
    },
  };
}

function makeFakeLLM(handler: (schemaName: string, callIndex: number) => unknown): LLMProvider {
  let calls = 0;
  return {
    getMetadata: () => ({
      provider: 'gemini',
      model: 'fake-coding-test-model',
      configured: true,
      supportsStructuredOutput: true,
      supportsUsageMetadata: false,
    }),
    async generateText() {
      calls += 1;
      return {
        content: 'ok',
        provider: 'gemini',
        model: 'fake-coding-test-model',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
    async generateStructured(req) {
      calls += 1;
      const raw = handler(req.schemaName, calls);
      return {
        data: req.schema.parse(raw),
        rawContent: JSON.stringify(raw),
        provider: 'gemini',
        model: 'fake-coding-test-model',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
  };
}

function buildCodingEngine(
  runner: DockerSandboxRunner,
  repo: ProjectArtifactRepository,
  maxBytes = 100_000,
) {
  const registry = new ToolRegistry();
  registry.register(createSandboxCodeTool(runner));
  const opts = { repository: repo, maxBytes };
  registry.register(createValidateArtifactTool(opts));
  registry.register(createSaveArtifactTool(opts));
  registry.register(createOverwriteArtifactTool(opts));
  return new ToolExecutionEngine({
    registry,
    persistence: createMemoryToolPersistence(),
  });
}

describe('Artifact Validator Security (Unit Tests)', () => {
  it('accepts safe relative filenames and rejects traversal, unsafe, reserved, and sensitive names', () => {
    expect(validateSafeFilename('app.py')).toBe('app.py');
    expect(validateSafeFilename('src/utils/calc_v2.js')).toBe('src/utils/calc_v2.js');

    const rejected = [
      '',
      '../secret.py',
      'src/../../etc/passwd',
      '/etc/passwd',
      'C:/Windows/System32/cmd.exe',
      'src\\app.js',
      '.env',
      'config/.env.production',
      '.git/config',
      'CON.py',
      'NUL',
      'id_rsa',
      'server.pem',
      'private.key',
      'docker-compose.yml',
      'a/b/c/d/e/too_deep.py',
      'bad\0name.py',
      'leading space.py',
      'src//double.py',
    ];

    for (const name of rejected) {
      expect(() => validateSafeFilename(name)).toThrowError(/Unsafe artifact filename/);
    }
  });

  it('enforces UTF-8 byte limits and rejects empty or oversized artifacts', () => {
    expect(() => validateArtifactSize('', 100)).toThrowError();
    expect(validateArtifactSize('hello', 100)).toBe(5);
    expect(() => validateArtifactSize('🚀'.repeat(30), 100)).toThrowError(/exceeds maximum/);
    expect(computeArtifactHash('abc')).toBe(computeArtifactHash('abc'));
  });
});

describe('Coding Tools, Permissions, Overwrite Approval & User Isolation', () => {
  it('enforces scopes, cross-user isolation, and mandatory HITL approval for overwrites', async () => {
    const repo = createMemoryArtifactRepo();
    const runner = new DockerSandboxRunner({
      config: { ...LIVE_SANDBOX_CONFIG, enabled: false },
    });
    const engine = buildCodingEngine(runner, repo);

    // Missing scope fails closed
    await expect(
      engine.execute({
        toolId: 'code.save_artifact',
        input: { filename: 'main.py', language: 'python', content: 'print(1)', verified: true },
        userId: USER_A,
        userRole: 'user',
        userScopes: ['artifacts:read'],
        taskId: TASK_ID,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_PERMISSION_DENIED' });

    // Create new artifact succeeds for USER_A
    const created = await engine.execute({
      toolId: 'code.save_artifact',
      input: { filename: 'main.py', language: 'python', content: 'print(1)', verified: true },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    expect(created.status).toBe('completed');
    const createdId = (created.output as { id: string }).id;

    // Cross-user isolation: USER_B cannot see or delete USER_A's artifact
    expect(await repo.findById(USER_B, createdId)).toBeNull();
    expect(await repo.findByFilename(USER_B, 'main.py')).toBeNull();
    expect(await repo.deleteById(USER_B, createdId)).toBe(false);

    // code.save_artifact refuses to overwrite existing artifact
    const dupSave = await engine.execute({
      toolId: 'code.save_artifact',
      input: { filename: 'main.py', language: 'python', content: 'print(2)', verified: true },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 1,
    });
    expect(dupSave.status).toBe('failed');
    expect(dupSave.errorCode).toBe('TOOL_APPROVAL_REQUIRED');

    // code.overwrite_artifact requires explicit approval bound to exact inputHash
    const overwriteInput = {
      filename: 'main.py',
      language: 'python' as const,
      content: 'print(2)',
      verified: true,
    };
    await expect(
      engine.execute({
        toolId: 'code.overwrite_artifact',
        input: overwriteInput,
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 2,
        executionId: 'exec-ov-1',
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_REQUIRED' });

    const validApproval: VerifiedApprovalBinding = {
      approvalId: 'appr-ov-1',
      userId: USER_A,
      taskId: TASK_ID,
      stepIndex: 2,
      toolId: 'code.overwrite_artifact',
      executionId: 'exec-ov-1',
      inputHash: computeInputHash(overwriteInput),
      status: 'approved',
      expiresAt: new Date(Date.now() + 60_000),
    };

    const overwritten = await engine.execute({
      toolId: 'code.overwrite_artifact',
      input: overwriteInput,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 2,
      executionId: 'exec-ov-1',
      approval: validApproval,
    });
    expect(overwritten.status).toBe('completed');
    expect((overwritten.output as { version: number }).version).toBe(2);
    expect((await repo.findByFilename(USER_A, 'main.py'))?.content).toBe('print(2)');
  });
});

describe('CodingAgent Registration & Fail-Closed Behavior', () => {
  it('registers CodingAgent under Development alongside all 5 specialist agents', () => {
    const registry = createDefaultAgentRegistry();
    expect(registry.has('Development')).toBe(true);
    expect(registry.has('Research')).toBe(true);
    expect(registry.has('DataAnalysis')).toBe(true);
    expect(registry.has('Productivity')).toBe(true);
    expect(registry.has('Finance')).toBe(true);
  });

  it('fails honestly when Docker is disabled and never runs on host or saves unverified artifact', async () => {
    const repo = createMemoryArtifactRepo();
    const disabledRunner = new DockerSandboxRunner({
      config: { ...LIVE_SANDBOX_CONFIG, enabled: false },
    });
    const engine = buildCodingEngine(disabledRunner, repo);
    const agent = new CodingAgent({ maxDebugIterations: 2 });

    const llm = makeFakeLLM(() => ({
      filename: 'hello.py',
      language: 'python',
      code: 'print("should never execute on host")',
      explanation: 'Simple hello script',
    }));

    const res = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Write hello world',
      step: {
        stepIndex: 0,
        title: 'Create hello.py',
        description: 'Print greeting',
        agent: 'Development',
        toolName: 'sandbox.execute_code',
        requiresApproval: false,
        riskLevel: 'medium',
        approvalReason: null,
        acceptanceCriteria: 'Runs in Docker with exit 0',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: llm,
      remainingDurationMs: 15_000,
      toolExecutor: engine,
    });

    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('DOCKER_DISABLED');
    expect(repo.items.size).toBe(0);
  });
});

// Real Docker integration tests — runs CodingAgent -> ToolExecutionEngine -> DockerSandboxRunner
// against live python:3.12-alpine and node:22-alpine containers.
describe('CodingAgent Live Docker Integration', () => {
  it('generates, executes, debugs real JS bug in Docker, verifies Python, handles failures, and gates overwrites', async () => {
    const liveRunner = new DockerSandboxRunner({ config: LIVE_SANDBOX_CONFIG });
    const availability = await liveRunner.checkAvailability(5000);
    if (!availability.available) {
      expect(typeof availability.reason).toBe('string');
      return;
    }

    const repo = createMemoryArtifactRepo();
    const engine = buildCodingEngine(liveRunner, repo);
    const agent = new CodingAgent({ maxDebugIterations: 1 });

    // 1. Live Python: succeeds first attempt, persists verified artifact
    const pyLlm = makeFakeLLM(() => ({
      filename: 'math/fib.py',
      language: 'python',
      code: 'a, b = 0, 1\nout = []\nfor _ in range(6):\n    out.append(a)\n    a, b = b, a + b\nprint("FIB=" + ",".join(map(str, out)))',
      explanation: 'Prints first 6 Fibonacci numbers',
    }));

    const pyResult = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Compute Fibonacci numbers in Python',
      step: {
        stepIndex: 0,
        title: 'Write fib.py',
        description: 'Fibonacci script',
        agent: 'Development',
        toolName: 'sandbox.execute_code',
        requiresApproval: false,
        riskLevel: 'medium',
        approvalReason: null,
        acceptanceCriteria: 'Outputs first 6 Fibonacci numbers',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: pyLlm,
      remainingDurationMs: 25_000,
      toolExecutor: engine,
    });

    expect(pyResult.success).toBe(true);
    expect((pyResult.output as { stdout: string }).stdout).toContain('FIB=0,1,1,2,3,5');
    expect((pyResult.output as { verified: boolean }).verified).toBe(true);
    expect((await repo.findByFilename(USER_A, 'math/fib.py'))?.verified).toBe(true);

    // 2. Live JavaScript: buggy code fails in Docker -> debug fix -> passes -> saved!
    const jsLlm = makeFakeLLM((schemaName) => {
      if (schemaName === 'GeneratedCodeArtifact') {
        return {
          filename: 'sum.js',
          language: 'javascript',
          code: 'console.log("SUM=" + undefinedVar);', // Real ReferenceError inside Node container!
          explanation: 'Intentionally buggy initial draft',
        };
      }
      return {
        diagnosis: 'undefinedVar is not defined (ReferenceError)',
        fixedCode: 'const nums = [10, 20, 12]; console.log("SUM=" + nums.reduce((a, b) => a + b, 0));',
        changeSummary: 'Defined nums array and computed sum',
      };
    });

    const jsResult = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Sum numbers in JS',
      step: {
        stepIndex: 1,
        title: 'Write sum.js',
        description: 'Sum array',
        agent: 'Development',
        toolName: 'sandbox.execute_code',
        requiresApproval: false,
        riskLevel: 'medium',
        approvalReason: null,
        acceptanceCriteria: 'Prints SUM=42',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: jsLlm,
      remainingDurationMs: 25_000,
      toolExecutor: engine,
    });

    expect(jsResult.success).toBe(true);
    expect((jsResult.output as { debugIterations: number }).debugIterations).toBe(1);
    expect((jsResult.output as { stdout: string }).stdout).toContain('SUM=42');
    expect((await repo.findByFilename(USER_A, 'sum.js'))?.verified).toBe(true);

    // 3. Persistent failure exhausting debug budget: fails honestly & does NOT persist!
    const failLlm = makeFakeLLM((schemaName) => {
      if (schemaName === 'GeneratedCodeArtifact') {
        return {
          filename: 'broken.py',
          language: 'python',
          code: 'raise RuntimeError("REAL_CRASH_1")',
          explanation: 'Broken script',
        };
      }
      return {
        diagnosis: 'Still failing',
        fixedCode: 'raise RuntimeError("REAL_CRASH_2")',
        changeSummary: 'Attempted fix still raises',
      };
    });

    const failResult = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Broken task',
      step: {
        stepIndex: 2,
        title: 'Write broken.py',
        description: 'Fails honestly',
        agent: 'Development',
        toolName: 'sandbox.execute_code',
        requiresApproval: false,
        riskLevel: 'medium',
        approvalReason: null,
        acceptanceCriteria: 'Exits 0',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: failLlm,
      remainingDurationMs: 25_000,
      toolExecutor: engine,
    });

    expect(failResult.success).toBe(false);
    expect(failResult.errorCode).toBe('SANDBOX_EXECUTION_FAILED');
    expect(failResult.error).toContain('REAL_CRASH_2');
    expect(await repo.findByFilename(USER_A, 'broken.py')).toBeNull();

    // 4. Overwriting existing math/fib.py WITHOUT approval fails honestly & preserves v1
    const overwriteRes = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Overwrite fib.py',
      step: {
        stepIndex: 3,
        title: 'Overwrite math/fib.py',
        description: 'Replace script',
        agent: 'Development',
        toolName: 'sandbox.execute_code',
        requiresApproval: false,
        riskLevel: 'medium',
        approvalReason: null,
        acceptanceCriteria: 'Updated only if approved',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: makeFakeLLM(() => ({
        filename: 'math/fib.py',
        language: 'python',
        code: 'print("REPLACED")',
        explanation: 'Replacement version',
      })),
      remainingDurationMs: 25_000,
      toolExecutor: engine,
    });

    expect(overwriteRes.success).toBe(false);
    expect(overwriteRes.errorCode).toBe('TOOL_APPROVAL_REQUIRED');
    expect((await repo.findByFilename(USER_A, 'math/fib.py'))?.version).toBe(1);
    expect((await repo.findByFilename(USER_A, 'math/fib.py'))?.content).toContain('FIB=');
  }, 60_000);
});
