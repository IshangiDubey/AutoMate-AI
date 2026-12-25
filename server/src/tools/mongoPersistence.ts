import { ToolExecutionModel } from '../models/index.js';
import type {
  ToolExecutionPersistence,
  ToolExecutionRecord,
} from './types.js';

function toRecord(doc: Record<string, unknown>): ToolExecutionRecord {
  return {
    executionId: String(doc.executionId),
    idempotencyKey: doc.idempotencyKey ? String(doc.idempotencyKey) : null,
    userId: String(doc.userId),
    taskId: String(doc.taskId),
    stepIndex: Number(doc.stepIndex),
    toolId: String(doc.toolId),
    status: doc.status as ToolExecutionRecord['status'],
    riskLevel: doc.riskLevel as ToolExecutionRecord['riskLevel'],
    sanitizedInput: doc.sanitizedInput ?? null,
    inputHash: String(doc.inputHash),
    outputSummary: doc.outputSummary ? String(doc.outputSummary) : null,
    output: doc.output ?? null,
    error: doc.error ? String(doc.error) : null,
    errorCode: doc.errorCode ? String(doc.errorCode) : null,
    exitCode: typeof doc.exitCode === 'number' ? doc.exitCode : null,
    retryable: Boolean(doc.retryable),
    approvalId: doc.approvalId ? String(doc.approvalId) : null,
    sandboxContainerName: doc.sandboxContainerName
      ? String(doc.sandboxContainerName)
      : null,
    startedAt:
      doc.startedAt instanceof Date ? doc.startedAt.toISOString() : null,
    completedAt:
      doc.completedAt instanceof Date ? doc.completedAt.toISOString() : null,
    durationMs: typeof doc.durationMs === 'number' ? doc.durationMs : null,
  };
}

export class MongoToolExecutionPersistence implements ToolExecutionPersistence {
  async findByIdempotencyKey(
    idempotencyKey: string,
    userId: string,
  ): Promise<ToolExecutionRecord | null> {
    const doc = await ToolExecutionModel.findOne({
      idempotencyKey,
      userId,
    }).lean();
    return doc ? toRecord(doc as Record<string, unknown>) : null;
  }

  async findByExecutionId(
    executionId: string,
    userId: string,
  ): Promise<ToolExecutionRecord | null> {
    const doc = await ToolExecutionModel.findOne({
      executionId,
      userId,
    }).lean();
    return doc ? toRecord(doc as Record<string, unknown>) : null;
  }

  async save(record: ToolExecutionRecord): Promise<ToolExecutionRecord> {
    const update: Record<string, unknown> = {
      userId: record.userId,
      taskId: record.taskId,
      stepIndex: record.stepIndex,
      toolId: record.toolId,
      status: record.status,
      riskLevel: record.riskLevel,
      sanitizedInput: record.sanitizedInput,
      inputHash: record.inputHash,
      outputSummary: record.outputSummary,
      output: record.output,
      error: record.error,
      errorCode: record.errorCode,
      exitCode: record.exitCode,
      retryable: record.retryable,
      approvalId: record.approvalId,
      sandboxContainerName: record.sandboxContainerName,
      startedAt: record.startedAt ? new Date(record.startedAt) : null,
      completedAt: record.completedAt ? new Date(record.completedAt) : null,
      durationMs: record.durationMs,
    };

    if (typeof record.idempotencyKey === 'string' && record.idempotencyKey.length > 0) {
      update.idempotencyKey = record.idempotencyKey;
    }

    const saved = await ToolExecutionModel.findOneAndUpdate(
      { executionId: record.executionId, userId: record.userId },
      {
        $set: update,
        $setOnInsert: { executionId: record.executionId },
      },
      { upsert: true, returnDocument: 'after' },
    ).lean();

    return saved ? toRecord(saved as Record<string, unknown>) : record;
  }
}
