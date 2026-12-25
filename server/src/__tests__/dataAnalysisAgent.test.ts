import { describe, expect, it } from 'vitest';
import { DataAnalysisAgent } from '../agents/dataAnalysisAgent.js';
import { createDefaultAgentRegistry } from '../agents/registry.js';
import type { LLMProvider } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import {
  DockerSandboxRunner,
  ToolExecutionEngine,
  ToolRegistry,
  computeInputHash,
  createDeleteDatasetTool,
  createParseDatasetTool,
  createQueryUploadedDatasetTool,
  createSandboxCodeTool,
  parseAndValidateDataset,
  validateDatasetName,
  type DatasetRecord,
  type DatasetRepository,
  type ToolExecutionPersistence,
  type ToolExecutionRecord,
  type VerifiedApprovalBinding,
} from '../tools/index.js';
import type { SandboxConfig } from '../tools/sandbox/config.js';

const USER_A = '507f1f77bcf86cd799439011';
const USER_B = '507f1f77bcf86cd799439022';
const TASK_ID = '507f1f77bcf86cd7994390aa';
const DATASET_ID = '507f1f77bcf86cd7994390dd';
const FULL_SCOPES = ['tools:read', 'sandbox:execute', 'data:read', 'data:write'];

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

function createMemoryDatasetRepo(): DatasetRepository & {
  items: Map<string, DatasetRecord>;
} {
  const items = new Map<string, DatasetRecord>();
  let seq = 0;

  return {
    items,
    async findById(userId, datasetId) {
      const rec = items.get(datasetId);
      if (!rec || rec.userId !== userId) return null;
      return { ...rec };
    },
    async listByUser(userId) {
      return Array.from(items.values())
        .filter((r) => r.userId === userId)
        .map(({ content: _c, ...meta }) => {
          void _c;
          return meta;
        });
    },
    async create(data) {
      seq += 1;
      const id = DATASET_ID.slice(0, -1) + seq.toString(16);
      const rec: DatasetRecord = { id, ...data };
      items.set(id, rec);
      return { ...rec };
    },
    async deleteById(userId, datasetId) {
      const rec = items.get(datasetId);
      if (!rec || rec.userId !== userId) return false;
      items.delete(datasetId);
      return true;
    },
  };
}

function makeFakeLLM(handler: (schemaName: string) => unknown): LLMProvider {
  return {
    getMetadata: () => ({
      provider: 'gemini',
      model: 'fake-data-test-model',
      configured: true,
      supportsStructuredOutput: true,
      supportsUsageMetadata: false,
    }),
    async generateText() {
      return {
        content: 'ok',
        provider: 'gemini',
        model: 'fake-data-test-model',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
    async generateStructured(req) {
      const raw = handler(req.schemaName);
      return {
        data: req.schema.parse(raw),
        rawContent: JSON.stringify(raw),
        provider: 'gemini',
        model: 'fake-data-test-model',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
  };
}

function buildDataEngine(
  runner: DockerSandboxRunner,
  repo: DatasetRepository,
  maxBytes = 1024 * 1024,
  maxRows = 10_000,
) {
  const registry = new ToolRegistry();
  registry.register(createSandboxCodeTool(runner));
  const opts = { repository: repo, maxBytes, maxRows };
  registry.register(createParseDatasetTool(opts));
  registry.register(createQueryUploadedDatasetTool(opts));
  registry.register(createDeleteDatasetTool(opts));
  return new ToolExecutionEngine({
    registry,
    persistence: createMemoryToolPersistence(),
  });
}

describe('Dataset Parser & Validator Security (Unit Tests)', () => {
  it('parses CSV (quoted commas, missing values, formula warning), JSON, and TXT cleanly', () => {
    const csv = [
      'date,category,amount,note',
      '2026-01-01,"Food, Dining",10.5,"ok"',
      '2026-01-02,Travel,20,"=CMD|calc"',
      '2026-01-03,Food,,NA',
    ].join('\n');

    const parsedCsv = parseAndValidateDataset({
      name: 'expenses_jan.csv',
      format: 'csv',
      content: csv,
      maxBytes: 100_000,
      maxRows: 100,
    });
    expect(parsedCsv.rowCount).toBe(3);
    expect(parsedCsv.columns).toEqual(['date', 'category', 'amount', 'note']);
    expect(parsedCsv.columnTypes.amount).toBe('number');
    expect(parsedCsv.columnTypes.date).toBe('date');
    expect(parsedCsv.rows[0].category).toBe('Food, Dining');
    expect(parsedCsv.rows[2].amount).toBeNull();
    expect(parsedCsv.warnings.some((w) => w.includes('missing/null'))).toBe(true);
    expect(parsedCsv.warnings.some((w) => w.includes('formula-like'))).toBe(true);

    const parsedJson = parseAndValidateDataset({
      name: 'metrics.json',
      format: 'json',
      content: JSON.stringify([
        { x: 1, y: 2 },
        { x: 2, y: 4 },
      ]),
      maxBytes: 100_000,
      maxRows: 100,
    });
    expect(parsedJson.rowCount).toBe(2);
    expect(parsedJson.columnTypes).toEqual({ x: 'number', y: 'number' });

    const parsedTxt = parseAndValidateDataset({
      name: 'notes.txt',
      format: 'txt',
      content: 'Revenue grew 10\nExpenses dropped 5\n\nRevenue grew 20',
      maxBytes: 100_000,
      maxRows: 100,
    });
    expect(parsedTxt.rowCount).toBe(3);
    expect(parsedTxt.lines).toHaveLength(3);
  });

  it('rejects empty, malformed, oversized, row-exceeded, and traversal names', () => {
    expect(() => validateDatasetName('../secret.csv')).toThrowError();
    expect(() => validateDatasetName('/etc/passwd')).toThrowError();
    expect(() => validateDatasetName('.env')).toThrowError();
    expect(() => validateDatasetName('a\\b.csv')).toThrowError();

    expect(() =>
      parseAndValidateDataset({
        name: 'empty.csv',
        format: 'csv',
        content: '   \n  ',
        maxBytes: 1000,
        maxRows: 10,
      }),
    ).toThrowError();

    expect(() =>
      parseAndValidateDataset({
        name: 'header_only.csv',
        format: 'csv',
        content: 'a,b,c\n',
        maxBytes: 1000,
        maxRows: 10,
      }),
    ).toThrowError();

    expect(() =>
      parseAndValidateDataset({
        name: 'bad_json.json',
        format: 'json',
        content: '{broken',
        maxBytes: 1000,
        maxRows: 10,
      }),
    ).toThrowError();

    expect(() =>
      parseAndValidateDataset({
        name: 'big.txt',
        format: 'txt',
        content: 'x'.repeat(2000),
        maxBytes: 1000,
        maxRows: 10,
      }),
    ).toThrowError(/exceeds maximum/);

    expect(() =>
      parseAndValidateDataset({
        name: 'many.csv',
        format: 'csv',
        content: ['x', '1', '2', '3', '4'].join('\n'),
        maxBytes: 1000,
        maxRows: 2,
      }),
    ).toThrowError(/row count/);
  });
});

describe('Data Tools: Isolation, Approval & Fail-Closed Docker', () => {
  it('enforces cross-user isolation and HITL approval on destructive dataset deletion', async () => {
    const repo = createMemoryDatasetRepo();
    const runner = new DockerSandboxRunner({
      config: { ...LIVE_SANDBOX_CONFIG, enabled: false },
    });
    const engine = buildDataEngine(runner, repo);

    const parsed = await engine.execute({
      toolId: 'data.parse_dataset',
      input: {
        name: 'sales.csv',
        format: 'csv',
        content: 'month,sales\nJan,100\nFeb,120',
        persist: true,
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    expect(parsed.status).toBe('completed');
    const savedId = (parsed.output as { datasetId: string }).datasetId;

    // Cross-user isolation: USER_B cannot query or delete USER_A's dataset
    const otherQuery = await engine.execute({
      toolId: 'data.query_uploaded',
      input: { datasetId: savedId },
      userId: USER_B,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 1,
    });
    expect(otherQuery.status).toBe('failed');
    expect(otherQuery.error).toContain('Dataset not found');

    // Delete requires explicit approval bound to exact inputHash
    const deleteInput = { datasetId: savedId };
    await expect(
      engine.execute({
        toolId: 'data.delete_dataset',
        input: deleteInput,
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 2,
        executionId: 'exec-del-1',
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_REQUIRED' });

    const approval: VerifiedApprovalBinding = {
      approvalId: 'appr-del-1',
      userId: USER_A,
      taskId: TASK_ID,
      stepIndex: 2,
      toolId: 'data.delete_dataset',
      executionId: 'exec-del-1',
      inputHash: computeInputHash(deleteInput),
      status: 'approved',
      expiresAt: new Date(Date.now() + 60_000),
    };

    const deleted = await engine.execute({
      toolId: 'data.delete_dataset',
      input: deleteInput,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 2,
      executionId: 'exec-del-1',
      approval,
    });
    expect(deleted.status).toBe('completed');
    expect(await repo.findById(USER_A, savedId)).toBeNull();
  });

  it('registers DataAnalysis alongside all 5 specialist agents, and fails honestly when Docker is disabled', async () => {
    const registry = createDefaultAgentRegistry();
    expect(registry.has('DataAnalysis')).toBe(true);
    expect(registry.has('Research')).toBe(true);
    expect(registry.has('Development')).toBe(true);
    expect(registry.has('Productivity')).toBe(true);
    expect(registry.has('Finance')).toBe(true);

    const repo = createMemoryDatasetRepo();
    const disabledRunner = new DockerSandboxRunner({
      config: { ...LIVE_SANDBOX_CONFIG, enabled: false },
    });
    const engine = buildDataEngine(disabledRunner, repo);
    const agent = new DataAnalysisAgent();

    const res = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Analyze sales',
      step: {
        stepIndex: 0,
        title: 'Analyze CSV',
        description: 'Compute stats',
        agent: 'DataAnalysis',
        toolName: 'sandbox.execute_code',
        toolInput: {
          name: 'sales.csv',
          format: 'csv',
          content: 'x,y\n1,2\n2,4\n3,6',
        },
        requiresApproval: false,
        riskLevel: 'medium',
        approvalReason: null,
        acceptanceCriteria: 'Real Python stats computed',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: makeFakeLLM(() => ({})),
      remainingDurationMs: 15_000,
      toolExecutor: engine,
    });

    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('DOCKER_DISABLED');
  });
});

// Live Docker integration tests — verifies REAL Python statistical accuracy,
// trends, Pearson correlation, IQR/Z-score anomalies, chart-ready JSON, and TXT analysis.
describe('DataAnalysisAgent Live Docker Python Execution', () => {
  it('computes accurate statistics, trends, correlations, anomalies, and TXT metrics inside real Docker', async () => {
    const liveRunner = new DockerSandboxRunner({ config: LIVE_SANDBOX_CONFIG });
    const availability = await liveRunner.checkAvailability(5000);
    if (!availability.available) {
      expect(typeof availability.reason).toBe('string');
      return;
    }

    const repo = createMemoryDatasetRepo();
    const engine = buildDataEngine(liveRunner, repo);
    const agent = new DataAnalysisAgent();

    const llm = makeFakeLLM(() => ({
      summary: 'Strong positive correlation and one high outlier detected.',
      keyInsights: ['Metric y increases linearly with x.'],
      answer: 'Exact statistics are attached from Python execution.',
      caveats: [],
    }));

    // Linear series (x vs y perfectly correlated) + clear outlier in z
    const csv = [
      'x,y,z,label',
      '1,10,5,alpha',
      '2,20,5,alpha',
      '3,30,5,beta',
      '4,40,6,alpha',
      '5,50,5,beta',
      '6,60,5,alpha',
      '7,70,5,beta',
      '8,80,100,alpha',
    ].join('\n');

    const csvRes = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Find stats, trend, correlation, and anomalies',
      step: {
        stepIndex: 0,
        title: 'Analyze metrics CSV',
        description: 'Run full Python analysis',
        agent: 'DataAnalysis',
        toolName: 'sandbox.execute_code',
        toolInput: {
          name: 'metrics.csv',
          format: 'csv',
          content: csv,
          persist: true,
        },
        requiresApproval: false,
        riskLevel: 'medium',
        approvalReason: null,
        acceptanceCriteria: 'Exact statistics returned',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: llm,
      remainingDurationMs: 25_000,
      toolExecutor: engine,
    });

    expect(csvRes.success).toBe(true);
    const out = csvRes.output as {
      datasetId: string;
      computedAnalysis: {
        statistics: Record<string, { mean?: number; median?: number; min?: number; max?: number; sum?: number; uniqueCount?: number }>;
        trends: Record<string, { slope: number; rSquared: number; direction: string }>;
        correlations: Record<string, Record<string, number>>;
        anomalies: Array<{ column: string; rowIndex: number; value: number }>;
        charts: Array<{ id: string; type: string; data: unknown[] }>;
      };
    };

    expect(out.datasetId).toBeTruthy();
    expect(out.computedAnalysis.statistics.y.mean).toBe(45);
    expect(out.computedAnalysis.statistics.y.median).toBe(45);
    expect(out.computedAnalysis.statistics.y.min).toBe(10);
    expect(out.computedAnalysis.statistics.y.max).toBe(80);
    expect(out.computedAnalysis.statistics.y.sum).toBe(360);
    expect(out.computedAnalysis.statistics.label.uniqueCount).toBe(2);
    expect(out.computedAnalysis.trends.y.slope).toBe(10);
    expect(out.computedAnalysis.trends.y.rSquared).toBe(1);
    expect(out.computedAnalysis.trends.y.direction).toBe('increasing');
    expect(out.computedAnalysis.correlations.x.y).toBe(1);
    expect(
      out.computedAnalysis.anomalies.some(
        (a) => a.column === 'z' && a.rowIndex === 7 && a.value === 100,
      ),
    ).toBe(true);
    expect(out.computedAnalysis.charts.length).toBeGreaterThanOrEqual(4);

    // Also test TXT analysis + malicious injection payload stays pure data via stdin
    const txtRes = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Analyze notes text safely',
      step: {
        stepIndex: 1,
        title: 'Analyze TXT',
        description: 'Word & numeric summary',
        agent: 'DataAnalysis',
        toolName: 'sandbox.execute_code',
        toolInput: {
          name: 'notes.txt',
          format: 'txt',
          content: '__import__("os").system("echo PWNED")\nalpha 10\nalpha 20\nbeta 30',
        },
        requiresApproval: false,
        riskLevel: 'medium',
        approvalReason: null,
        acceptanceCriteria: 'TXT analyzed safely without code execution',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: llm,
      remainingDurationMs: 25_000,
      toolExecutor: engine,
    });

    expect(txtRes.success).toBe(true);
    const txtOut = txtRes.output as {
      computedAnalysis: {
        statistics: {
          lineCount: number;
          numericTokensSummary: { mean: number; sum: number };
        };
      };
    };
    expect(txtOut.computedAnalysis.statistics.lineCount).toBe(4);
    expect(txtOut.computedAnalysis.statistics.numericTokensSummary.mean).toBe(20);
    expect(txtOut.computedAnalysis.statistics.numericTokensSummary.sum).toBe(60);
    // Injection text was treated strictly as plain data, never executed
    expect(JSON.stringify(txtOut.computedAnalysis)).not.toContain('PWNED');
  }, 60_000);
});
