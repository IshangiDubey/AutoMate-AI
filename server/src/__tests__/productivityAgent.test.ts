import { describe, expect, it } from 'vitest';
import { ProductivityAgent } from '../agents/productivityAgent.js';
import { createDefaultAgentRegistry } from '../agents/registry.js';
import type { LLMProvider } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import {
  ToolExecutionEngine,
  ToolRegistry,
  computeInputHash,
  createProductivityBulkDeleteTool,
  createProductivityCreateItemTool,
  createProductivityDeleteItemTool,
  createProductivityListItemsTool,
  createProductivitySummaryTool,
  createProductivityUpdateItemTool,
  type ProductivityItemRecord,
  type ProductivityItemRepository,
  type ToolExecutionPersistence,
  type ToolExecutionRecord,
  type VerifiedApprovalBinding,
} from '../tools/index.js';

const USER_A = '507f1f77bcf86cd799439011';
const USER_B = '507f1f77bcf86cd799439022';
const TASK_ID = '507f1f77bcf86cd7994390aa';
const FULL_SCOPES = ['tools:read', 'productivity:read', 'productivity:write'];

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

function createMemoryProductivityRepo(): ProductivityItemRepository & {
  items: Map<string, ProductivityItemRecord>;
} {
  const items = new Map<string, ProductivityItemRecord>();
  let seq = 0;

  return {
    items,
    async create(data) {
      seq += 1;
      const id = `507f1f77bcf86cd7994300${seq.toString(16).padStart(2, '0')}`;
      const rec: ProductivityItemRecord = {
        id,
        userId: data.userId,
        type: data.type,
        title: data.title,
        description: data.description ?? '',
        status: data.status ?? 'pending',
        priority: data.priority ?? 'medium',
        dueAt: data.dueAt ? data.dueAt.toISOString() : null,
        timezone: data.timezone ?? null,
        notificationStatus:
          data.notificationStatus ??
          (data.type === 'reminder' ? 'not_scheduled' : 'none'),
        tags: data.tags ?? [],
        completedAt: data.completedAt ? data.completedAt.toISOString() : null,
      };
      items.set(id, rec);
      return { ...rec };
    },
    async findById(userId, itemId) {
      const rec = items.get(itemId);
      if (!rec || rec.userId !== userId) return null;
      return { ...rec };
    },
    async listByUser(userId, filters = {}) {
      let result = Array.from(items.values()).filter((i) => i.userId === userId);
      if (filters.type) result = result.filter((i) => i.type === filters.type);
      if (filters.status) result = result.filter((i) => i.status === filters.status);
      if (filters.priority) result = result.filter((i) => i.priority === filters.priority);
      if (filters.dueFrom) {
        const ms = filters.dueFrom.getTime();
        result = result.filter((i) => i.dueAt && new Date(i.dueAt).getTime() >= ms);
      }
      if (filters.dueTo) {
        const ms = filters.dueTo.getTime();
        result = result.filter((i) => i.dueAt && new Date(i.dueAt).getTime() <= ms);
      }
      if (filters.search?.trim()) {
        const q = filters.search.trim().toLowerCase();
        result = result.filter(
          (i) =>
            i.title.toLowerCase().includes(q) ||
            i.description.toLowerCase().includes(q) ||
            i.tags.some((t) => t.toLowerCase().includes(q)),
        );
      }
      return result.slice(0, filters.limit ?? 50).map((i) => ({ ...i }));
    },
    async updateById(userId, itemId, patch) {
      const rec = items.get(itemId);
      if (!rec || rec.userId !== userId) return null;
      const updated: ProductivityItemRecord = {
        ...rec,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
        ...(patch.dueAt !== undefined
          ? { dueAt: patch.dueAt ? patch.dueAt.toISOString() : null }
          : {}),
        ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.completedAt !== undefined
          ? { completedAt: patch.completedAt ? patch.completedAt.toISOString() : null }
          : {}),
      };
      items.set(itemId, updated);
      return { ...updated };
    },
    async deleteById(userId, itemId) {
      const rec = items.get(itemId);
      if (!rec || rec.userId !== userId) return false;
      items.delete(itemId);
      return true;
    },
    async bulkDeleteByIds(userId, itemIds) {
      let deleted = 0;
      for (const id of itemIds) {
        const rec = items.get(id);
        if (rec && rec.userId === userId) {
          items.delete(id);
          deleted += 1;
        }
      }
      return deleted;
    },
  };
}

function buildEngine(repo: ProductivityItemRepository) {
  const registry = new ToolRegistry();
  const opts = { repository: repo };
  registry.register(createProductivityCreateItemTool(opts));
  registry.register(createProductivityListItemsTool(opts));
  registry.register(createProductivityUpdateItemTool(opts));
  registry.register(createProductivitySummaryTool(opts));
  registry.register(createProductivityDeleteItemTool(opts));
  registry.register(createProductivityBulkDeleteTool(opts));
  return new ToolExecutionEngine({
    registry,
    persistence: createMemoryToolPersistence(),
  });
}

function makeFakeLLM(output: unknown): LLMProvider {
  return {
    getMetadata: () => ({
      provider: 'gemini',
      model: 'fake-prod-test-model',
      configured: true,
      supportsStructuredOutput: true,
      supportsUsageMetadata: false,
    }),
    async generateText() {
      return {
        content: 'ok',
        provider: 'gemini',
        model: 'fake-prod-test-model',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
    async generateStructured(req) {
      return {
        data: req.schema.parse(output),
        rawContent: JSON.stringify(output),
        provider: 'gemini',
        model: 'fake-prod-test-model',
        finishReason: 'stop',
        latencyMs: 1,
        usage: createUnavailableUsage(),
      };
    },
  };
}

describe('Productivity Tools: CRUD, Validation, Summary & Reminder Honesty', () => {
  it('supports create, filter, search, update, complete, and deterministic daily/weekly summaries', async () => {
    const repo = createMemoryProductivityRepo();
    const engine = buildEngine(repo);

    // 1. Create high-priority task with explicit timezone deadline
    const t1 = await engine.execute({
      toolId: 'productivity.create_item',
      input: {
        type: 'task',
        title: 'Submit PBL report',
        priority: 'high',
        dueAt: '2026-12-26T10:00:00+05:30',
        timezone: 'Asia/Kolkata',
        tags: ['university', 'pbl'],
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    expect(t1.status).toBe('completed');
    const t1Id = (t1.output as { item: ProductivityItemRecord }).item.id;

    // 2. Create overdue task
    await engine.execute({
      toolId: 'productivity.create_item',
      input: {
        type: 'task',
        title: 'Renew domain',
        priority: 'urgent',
        dueAt: '2026-12-20T00:00:00Z',
        timezone: 'UTC',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 1,
    });

    // 3a. Create reminder WITH explicit dueAt -> scheduled for ReminderScheduler
    const rem = await engine.execute({
      toolId: 'productivity.create_item',
      input: {
        type: 'reminder',
        title: 'Call mentor',
        dueAt: '2026-12-26T18:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 2,
    });
    expect(rem.status).toBe('completed');
    const remOut = rem.output as { item: ProductivityItemRecord };
    expect(remOut.item.notificationStatus).toBe('scheduled');

    // 3b. Create reminder WITHOUT dueAt -> honestly reports not_scheduled
    const remNoDue = await engine.execute({
      toolId: 'productivity.create_item',
      input: {
        type: 'reminder',
        title: 'Unscheduled reminder',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 3,
    });
    const remNoDueOut = remNoDue.output as {
      item: ProductivityItemRecord;
      limitationNotice: string;
    };
    expect(remNoDueOut.item.notificationStatus).toBe('not_scheduled');
    expect(remNoDueOut.limitationNotice).toContain('without a dueAt');

    // 4. Filter by priority and search
    const filtered = await engine.execute({
      toolId: 'productivity.list_items',
      input: { priority: 'high', search: 'PBL' },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 3,
    });
    expect((filtered.output as { count: number }).count).toBe(1);

    // 5. Complete task
    const completed = await engine.execute({
      toolId: 'productivity.update_item',
      input: { itemId: t1Id, status: 'completed' },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 4,
    });
    expect((completed.output as { item: ProductivityItemRecord }).item.completedAt).toBeTruthy();

    // 6. Deterministic daily summary
    const summaryRec = await engine.execute({
      toolId: 'productivity.get_summary',
      input: {
        window: 'daily',
        referenceDate: '2026-12-25T20:00:00Z',
        timezone: 'UTC',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 5,
    });
    const summary = (summaryRec.output as {
      summary: {
        totalItems: number;
        completedCount: number;
        overdueCount: number;
        dueInWindowCount: number;
        remindersNotScheduledCount: number;
      };
    }).summary;
    expect(summary.totalItems).toBe(4);
    expect(summary.completedCount).toBe(1);
    expect(summary.overdueCount).toBe(1);
    expect(summary.dueInWindowCount).toBe(2);
    expect(summary.remindersNotScheduledCount).toBe(1);
  });

  it('rejects malformed dates, timezone-naive dates, invalid priorities, and reversed date ranges', async () => {
    const engine = buildEngine(createMemoryProductivityRepo());

    // Timezone-naive date rejected
    await expect(
      engine.execute({
        toolId: 'productivity.create_item',
        input: { title: 'Bad TZ', dueAt: '2026-12-30T10:00:00' },
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_INPUT_INVALID' });

    // Malformed date rejected
    await expect(
      engine.execute({
        toolId: 'productivity.create_item',
        input: { title: 'Garbage date', dueAt: 'not-a-date' },
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 1,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_INPUT_INVALID' });

    // Invalid priority rejected
    await expect(
      engine.execute({
        toolId: 'productivity.create_item',
        input: { title: 'Bad prio', priority: 'super-critical' },
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 2,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_INPUT_INVALID' });

    // Reversed date range rejected
    const badRange = await engine.execute({
      toolId: 'productivity.list_items',
      input: {
        dueFrom: '2026-12-30T00:00:00Z',
        dueTo: '2026-12-01T00:00:00Z',
      },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 3,
    });
    expect(badRange.status).toBe('failed');
    expect(badRange.errorCode).toBe('TOOL_INPUT_INVALID');
  });
});

describe('Productivity Security: Ownership, Scopes, HITL Approval & DB Failure Honesty', () => {
  it('enforces cross-user isolation, fail-closed scopes, and HITL approvals on delete/bulk delete', async () => {
    const repo = createMemoryProductivityRepo();
    const engine = buildEngine(repo);

    // Missing scope rejected
    await expect(
      engine.execute({
        toolId: 'productivity.create_item',
        input: { title: 'No scope' },
        userId: USER_A,
        userRole: 'user',
        userScopes: ['productivity:read'],
        taskId: TASK_ID,
        stepIndex: 0,
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_PERMISSION_DENIED' });

    const createdA1 = await engine.execute({
      toolId: 'productivity.create_item',
      input: { title: 'User A secret task 1' },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });
    const createdA2 = await engine.execute({
      toolId: 'productivity.create_item',
      input: { title: 'User A secret task 2' },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 1,
    });
    const id1 = (createdA1.output as { item: ProductivityItemRecord }).item.id;
    const id2 = (createdA2.output as { item: ProductivityItemRecord }).item.id;

    // USER_B cannot list or update USER_A's items
    const listB = await engine.execute({
      toolId: 'productivity.list_items',
      input: {},
      userId: USER_B,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 2,
    });
    expect((listB.output as { count: number }).count).toBe(0);

    const updateB = await engine.execute({
      toolId: 'productivity.update_item',
      input: { itemId: id1, status: 'completed' },
      userId: USER_B,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 3,
    });
    expect(updateB.status).toBe('failed');
    expect(updateB.error).toContain('not found');

    // USER_B cannot bulk-delete USER_A's items even WITH approval for USER_B
    const bulkInput = { itemIds: [id1, id2] };
    const bApproval: VerifiedApprovalBinding = {
      approvalId: 'appr-b-1',
      userId: USER_B,
      taskId: TASK_ID,
      stepIndex: 4,
      toolId: 'productivity.bulk_delete_items',
      executionId: 'exec-b-1',
      inputHash: computeInputHash(bulkInput),
      status: 'approved',
      expiresAt: new Date(Date.now() + 60_000),
    };
    const bulkB = await engine.execute({
      toolId: 'productivity.bulk_delete_items',
      input: bulkInput,
      userId: USER_B,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 4,
      executionId: 'exec-b-1',
      approval: bApproval,
    });
    expect((bulkB.output as { deletedCount: number }).deletedCount).toBe(0);
    expect(repo.items.size).toBe(2);

    // USER_A bulk delete WITHOUT approval is blocked
    await expect(
      engine.execute({
        toolId: 'productivity.bulk_delete_items',
        input: bulkInput,
        userId: USER_A,
        userRole: 'user',
        userScopes: FULL_SCOPES,
        taskId: TASK_ID,
        stepIndex: 5,
        executionId: 'exec-a-1',
      }),
    ).rejects.toMatchObject({ toolCode: 'TOOL_APPROVAL_REQUIRED' });

    // USER_A bulk delete WITH exact approval succeeds
    const aApproval: VerifiedApprovalBinding = {
      approvalId: 'appr-a-1',
      userId: USER_A,
      taskId: TASK_ID,
      stepIndex: 5,
      toolId: 'productivity.bulk_delete_items',
      executionId: 'exec-a-1',
      inputHash: computeInputHash(bulkInput),
      status: 'approved',
      expiresAt: new Date(Date.now() + 60_000),
    };
    const bulkA = await engine.execute({
      toolId: 'productivity.bulk_delete_items',
      input: bulkInput,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 5,
      executionId: 'exec-a-1',
      approval: aApproval,
    });
    expect((bulkA.output as { deletedCount: number }).deletedCount).toBe(2);
    expect(repo.items.size).toBe(0);
  });

  it('reports repository/database unavailability honestly without fabricating results', async () => {
    const failingRepo: ProductivityItemRepository = {
      create: async () => { throw new Error('MongoDB connection unavailable'); },
      findById: async () => { throw new Error('MongoDB connection unavailable'); },
      listByUser: async () => { throw new Error('MongoDB connection unavailable'); },
      updateById: async () => { throw new Error('MongoDB connection unavailable'); },
      deleteById: async () => { throw new Error('MongoDB connection unavailable'); },
      bulkDeleteByIds: async () => { throw new Error('MongoDB connection unavailable'); },
    };

    const engine = buildEngine(failingRepo);
    const res = await engine.execute({
      toolId: 'productivity.create_item',
      input: { title: 'Test offline DB' },
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      taskId: TASK_ID,
      stepIndex: 0,
    });

    expect(res.status).toBe('failed');
    expect(res.error).toContain('MongoDB connection unavailable');
  });
});

describe('ProductivityAgent & AgentRegistry', () => {
  it('registers Productivity alongside all 5 specialist agents', () => {
    const registry = createDefaultAgentRegistry();
    expect(registry.listRegisteredNames()).toEqual([
      'Research',
      'Development',
      'DataAnalysis',
      'Productivity',
      'Finance',
    ]);
    expect(registry.has('Finance')).toBe(true);
  });

  it('executes natural-language instructions through ToolExecutionEngine and never invents deadlines', async () => {
    const repo = createMemoryProductivityRepo();
    const engine = buildEngine(repo);
    const agent = new ProductivityAgent();

    const createRes = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Add a task to prepare placement resume',
      step: {
        stepIndex: 0,
        title: 'Create task',
        description: 'No deadline given',
        agent: 'Productivity',
        toolName: null,
        requiresApproval: false,
        riskLevel: 'low',
        approvalReason: null,
        acceptanceCriteria: 'Task persisted without invented deadline',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: makeFakeLLM({
        action: 'create_item',
        type: 'task',
        title: 'Prepare placement resume',
        priority: 'high',
        dueAt: null,
      }),
      remainingDurationMs: 10_000,
      toolExecutor: engine,
    });

    expect(createRes.success).toBe(true);
    const createdItem = ((createRes.output as { data: { item: ProductivityItemRecord } }).data.item);
    expect(createdItem.title).toBe('Prepare placement resume');
    expect(createdItem.dueAt).toBeNull();

    // Reminder surfaces honest limitation
    const remRes = await agent.executeStep({
      taskId: TASK_ID,
      userId: USER_A,
      userRole: 'user',
      userScopes: FULL_SCOPES,
      objective: 'Remind me tomorrow to submit form',
      step: {
        stepIndex: 1,
        title: 'Save reminder',
        description: 'Save reminder record',
        agent: 'Productivity',
        toolName: null,
        requiresApproval: false,
        riskLevel: 'low',
        approvalReason: null,
        acceptanceCriteria: 'Reports scheduling limitation honestly',
        status: 'running',
      },
      attempt: 1,
      previousObservations: [],
      llmProvider: makeFakeLLM({
        action: 'create_item',
        type: 'reminder',
        title: 'Submit form',
        dueAt: '2026-12-26T09:00:00Z',
        timezone: 'UTC',
      }),
      remainingDurationMs: 10_000,
      toolExecutor: engine,
    });

    expect(remRes.success).toBe(true);
    expect(remRes.outputSummary).toContain('Scheduled reminder');
  });
});
