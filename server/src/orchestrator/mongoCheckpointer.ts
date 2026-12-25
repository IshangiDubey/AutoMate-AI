import type { RunnableConfig } from '@langchain/core/runnables';
import {
  BaseCheckpointSaver,
  WRITES_IDX_MAP,
  compareWritesSortKeys,
  writesSortKey,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointPendingWrite,
  type CheckpointTuple,
  type PendingWrite,
} from '@langchain/langgraph-checkpoint';
import { isDatabaseConnected } from '../config/db.js';
import {
  LangGraphCheckpointModel,
  LangGraphWriteModel,
} from '../models/LangGraphCheckpoint.js';
import { ServiceUnavailableError } from '../utils/errors.js';

/**
 * Builds a deterministic, collision-proof LangGraph thread ID bound to both
 * the authenticated user and the MongoDB task document.
 */
export function buildCheckpointThreadId(userId: string, taskId: string): string {
  const cleanUser = userId.trim();
  const cleanTask = taskId.trim();
  if (!cleanUser || !cleanTask) {
    throw new Error('Both userId and taskId are required to build a checkpoint threadId.');
  }
  return `${cleanUser}:${cleanTask}`;
}

/**
 * Parses a thread ID created by `buildCheckpointThreadId`.
 * Returns null if the thread ID is not in `<userId>:<taskId>` format.
 */
export function parseCheckpointThreadId(
  threadId: string,
): { userId: string; taskId: string } | null {
  const sep = threadId.indexOf(':');
  if (sep <= 0 || sep >= threadId.length - 1) {
    return null;
  }
  const userId = threadId.slice(0, sep);
  const taskId = threadId.slice(sep + 1);
  if (taskId.includes(':')) {
    return null;
  }
  return { userId, taskId };
}

function toNodeBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (
    raw &&
    typeof raw === 'object' &&
    'buffer' in raw &&
    Buffer.isBuffer((raw as { buffer: unknown }).buffer)
  ) {
    return (raw as { buffer: Buffer }).buffer;
  }
  return Buffer.from(String(raw ?? ''), 'base64');
}

function resolveOwnership(
  threadId: string,
  configurable?: Record<string, unknown>,
): { userId: string; taskId: string } {
  const parsed = parseCheckpointThreadId(threadId);
  const cfgUserId =
    typeof configurable?.userId === 'string' && configurable.userId.trim()
      ? configurable.userId.trim()
      : undefined;
  const cfgTaskId =
    typeof configurable?.taskId === 'string' && configurable.taskId.trim()
      ? configurable.taskId.trim()
      : undefined;

  // Reject mismatch between explicit configurable owner and encoded thread ID.
  if (parsed && cfgUserId && parsed.userId !== cfgUserId) {
    throw new Error('Checkpoint ownership mismatch: userId does not match threadId.');
  }
  if (parsed && cfgTaskId && parsed.taskId !== cfgTaskId) {
    throw new Error('Checkpoint ownership mismatch: taskId does not match threadId.');
  }

  const userId = cfgUserId ?? parsed?.userId;
  const taskId = cfgTaskId ?? parsed?.taskId;
  if (!userId || !taskId) {
    throw new Error(
      'Checkpoint threadId must encode "<userId>:<taskId>" or supply configurable.userId and configurable.taskId.',
    );
  }
  return { userId, taskId };
}

/**
 * Persistent MongoDB-backed LangGraph `BaseCheckpointSaver` reusing the
 * application's single shared Mongoose connection.
 *
 * Security & durability invariants:
 * - Fails closed when MongoDB is disconnected (never falls back to MemorySaver).
 * - Enforces explicit `userId` and `taskId` binding on reads and writes.
 * - Preserves pending write ordering via `compareWritesSortKeys`.
 * - No automatic TTL deletion — pending/recoverable checkpoints are preserved.
 */
export class MongoCheckpointer extends BaseCheckpointSaver {
  private ensureConnected(): void {
    if (!isDatabaseConnected()) {
      throw new ServiceUnavailableError(
        'Durable MongoDB checkpointer is unavailable because the database is disconnected.',
      );
    }
  }

  private async loadPendingWrites(
    threadId: string,
    checkpointNs: string,
    checkpointId: string,
    ownerUserId: string,
  ): Promise<CheckpointPendingWrite[]> {
    const docs = await LangGraphWriteModel.find({
      threadId,
      checkpointNs,
      checkpointId,
      ownerUserId,
    }).lean();

    const sorted = [...docs].sort((a, b) =>
      compareWritesSortKeys(
        writesSortKey(String(a.taskPath ?? ''), String(a.taskId), Number(a.idx)),
        writesSortKey(String(b.taskPath ?? ''), String(b.taskId), Number(b.idx)),
      ),
    );

    const results: CheckpointPendingWrite[] = [];
    for (const doc of sorted) {
      const value = await this.serde.loadsTyped(
        String(doc.type),
        toNodeBuffer(doc.value),
      );
      results.push([String(doc.taskId), String(doc.channel), value]);
    }
    return results;
  }

  private async docToTuple(
    doc: Record<string, unknown>,
    threadId: string,
    checkpointNs: string,
  ): Promise<CheckpointTuple> {
    const checkpoint = (await this.serde.loadsTyped(
      String(doc.type),
      toNodeBuffer(doc.checkpoint),
    )) as Checkpoint;
    const metadata = (await this.serde.loadsTyped(
      String(doc.metadataType),
      toNodeBuffer(doc.metadata),
    )) as CheckpointMetadata;
    const checkpointId = String(doc.checkpointId);
    const ownerUserId = String(doc.userId);
    const ownerTaskId = String(doc.taskId);
    const parentCheckpointId =
      typeof doc.parentCheckpointId === 'string' && doc.parentCheckpointId.length > 0
        ? doc.parentCheckpointId
        : undefined;

    const pendingWrites = await this.loadPendingWrites(
      threadId,
      checkpointNs,
      checkpointId,
      ownerUserId,
    );

    return {
      config: {
        configurable: {
          thread_id: threadId,
          checkpoint_ns: checkpointNs,
          checkpoint_id: checkpointId,
          userId: ownerUserId,
          taskId: ownerTaskId,
        },
      },
      checkpoint,
      metadata,
      ...(parentCheckpointId
        ? {
            parentConfig: {
              configurable: {
                thread_id: threadId,
                checkpoint_ns: checkpointNs,
                checkpoint_id: parentCheckpointId,
                userId: ownerUserId,
                taskId: ownerTaskId,
              },
            },
          }
        : {}),
      pendingWrites,
    };
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    this.ensureConnected();
    const configurable = config.configurable ?? {};
    const threadId = configurable.thread_id;
    if (typeof threadId !== 'string' || !threadId) {
      return undefined;
    }

    const checkpointNs =
      typeof configurable.checkpoint_ns === 'string'
        ? configurable.checkpoint_ns
        : '';
    const checkpointId =
      typeof configurable.checkpoint_id === 'string' && configurable.checkpoint_id
        ? configurable.checkpoint_id
        : undefined;

    const owner = resolveOwnership(threadId, configurable);
    const query: Record<string, unknown> = {
      threadId,
      checkpointNs,
      userId: owner.userId,
      taskId: owner.taskId,
    };
    if (checkpointId) {
      query.checkpointId = checkpointId;
    }

    const doc = await LangGraphCheckpointModel.findOne(query)
      .sort({ checkpointId: -1 })
      .lean();

    if (!doc) {
      return undefined;
    }

    return this.docToTuple(doc as Record<string, unknown>, threadId, checkpointNs);
  }

  async *list(
    config: RunnableConfig,
    options?: CheckpointListOptions,
  ): AsyncGenerator<CheckpointTuple> {
    this.ensureConnected();
    const configurable = config.configurable ?? {};
    const threadId = configurable.thread_id;
    if (typeof threadId !== 'string' || !threadId) {
      return;
    }

    const checkpointNs =
      typeof configurable.checkpoint_ns === 'string'
        ? configurable.checkpoint_ns
        : '';
    const owner = resolveOwnership(threadId, configurable);

    const query: Record<string, unknown> = {
      threadId,
      checkpointNs,
      userId: owner.userId,
      taskId: owner.taskId,
    };

    const beforeId = options?.before?.configurable?.checkpoint_id;
    if (typeof beforeId === 'string' && beforeId) {
      query.checkpointId = { $lt: beforeId };
    }

    let cursor = LangGraphCheckpointModel.find(query).sort({ checkpointId: -1 });
    if (options?.limit && options.limit > 0 && !options.filter) {
      cursor = cursor.limit(options.limit);
    }

    const docs = await cursor.lean();
    let yielded = 0;

    for (const doc of docs) {
      const tuple = await this.docToTuple(
        doc as Record<string, unknown>,
        threadId,
        checkpointNs,
      );

      if (options?.filter) {
        const meta = (tuple.metadata ?? {}) as Record<string, unknown>;
        const matches = Object.entries(options.filter).every(
          ([k, v]) => meta[k] === v,
        );
        if (!matches) continue;
      }

      yield tuple;
      yielded += 1;
      if (options?.limit && options.limit > 0 && yielded >= options.limit) {
        return;
      }
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    void _newVersions;
    this.ensureConnected();

    const configurable = config.configurable ?? {};
    const threadId = configurable.thread_id;
    if (typeof threadId !== 'string' || !threadId) {
      throw new Error('Cannot save checkpoint without configurable.thread_id.');
    }

    const checkpointNs =
      typeof configurable.checkpoint_ns === 'string'
        ? configurable.checkpoint_ns
        : '';
    const parentCheckpointId =
      typeof configurable.checkpoint_id === 'string' && configurable.checkpoint_id
        ? configurable.checkpoint_id
        : null;
    const owner = resolveOwnership(threadId, configurable);

    const [[cpType, cpBytes], [metaType, metaBytes]] = await Promise.all([
      this.serde.dumpsTyped(checkpoint),
      this.serde.dumpsTyped(metadata),
    ]);

    await LangGraphCheckpointModel.findOneAndUpdate(
      {
        threadId,
        checkpointNs,
        checkpointId: checkpoint.id,
      },
      {
        $set: {
          parentCheckpointId,
          userId: owner.userId,
          taskId: owner.taskId,
          type: cpType,
          checkpoint: Buffer.from(cpBytes),
          metadataType: metaType,
          metadata: Buffer.from(metaBytes),
        },
        $setOnInsert: {
          threadId,
          checkpointNs,
          checkpointId: checkpoint.id,
        },
      },
      { upsert: true, returnDocument: 'after' },
    );

    return {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: checkpointNs,
        checkpoint_id: checkpoint.id,
        userId: owner.userId,
        taskId: owner.taskId,
      },
    };
  }

  async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    taskPath = '',
  ): Promise<void> {
    this.ensureConnected();

    const configurable = config.configurable ?? {};
    const threadId = configurable.thread_id;
    const checkpointId = configurable.checkpoint_id;
    if (typeof threadId !== 'string' || !threadId) {
      throw new Error('Cannot save checkpoint writes without configurable.thread_id.');
    }
    if (typeof checkpointId !== 'string' || !checkpointId) {
      throw new Error('Cannot save checkpoint writes without configurable.checkpoint_id.');
    }

    const checkpointNs =
      typeof configurable.checkpoint_ns === 'string'
        ? configurable.checkpoint_ns
        : '';
    const owner = resolveOwnership(threadId, configurable);

    if (writes.length === 0) return;

    const ops = await Promise.all(
      writes.map(async ([channel, value], index) => {
        const idx = WRITES_IDX_MAP[channel] ?? index;
        const [valType, valBytes] = await this.serde.dumpsTyped(value);
        return {
          updateOne: {
            filter: {
              threadId,
              checkpointNs,
              checkpointId,
              taskId,
              idx,
            },
            update: {
              $set: {
                taskPath,
                channel,
                type: valType,
                value: Buffer.from(valBytes),
                ownerUserId: owner.userId,
                ownerTaskId: owner.taskId,
              },
              $setOnInsert: {
                threadId,
                checkpointNs,
                checkpointId,
                taskId,
                idx,
              },
            },
            upsert: true,
          },
        };
      }),
    );

    await LangGraphWriteModel.bulkWrite(ops, { ordered: true });
  }

  async deleteThread(threadId: string): Promise<void> {
    this.ensureConnected();
    const owner = parseCheckpointThreadId(threadId);
    const cpFilter = owner
      ? { threadId, userId: owner.userId, taskId: owner.taskId }
      : { threadId };
    const wFilter = owner
      ? { threadId, ownerUserId: owner.userId, ownerTaskId: owner.taskId }
      : { threadId };
    await Promise.all([
      LangGraphCheckpointModel.deleteMany(cpFilter),
      LangGraphWriteModel.deleteMany(wFilter),
    ]);
  }

  /**
   * Explicitly deletes checkpoints ONLY when owned by `userId`.
   * Intended for manual cleanup of terminal tasks — never deletes pending approvals.
   */
  async deleteOwnedThread(threadId: string, userId: string): Promise<void> {
    this.ensureConnected();
    await Promise.all([
      LangGraphCheckpointModel.deleteMany({ threadId, userId }),
      LangGraphWriteModel.deleteMany({ threadId, ownerUserId: userId }),
    ]);
  }
}
