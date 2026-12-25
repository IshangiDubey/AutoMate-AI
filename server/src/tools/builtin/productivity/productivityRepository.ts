import {
  ProductivityItemModel,
  type ProductivityItemType,
  type ProductivityNotificationStatus,
  type ProductivityPriority,
  type ProductivityStatus,
} from '../../../models/index.js';

export interface ProductivityItemRecord {
  id: string;
  userId: string;
  type: ProductivityItemType;
  title: string;
  description: string;
  status: ProductivityStatus;
  priority: ProductivityPriority;
  dueAt: string | null;
  timezone: string | null;
  notificationStatus: ProductivityNotificationStatus;
  deliveredAt?: string | null;
  tags: string[];
  completedAt: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface CreateProductivityItemData {
  userId: string;
  type: ProductivityItemType;
  title: string;
  description?: string;
  status?: ProductivityStatus;
  priority?: ProductivityPriority;
  dueAt?: Date | null;
  timezone?: string | null;
  notificationStatus?: ProductivityNotificationStatus;
  tags?: string[];
  completedAt?: Date | null;
}

export interface UpdateProductivityItemData {
  title?: string;
  description?: string;
  status?: ProductivityStatus;
  priority?: ProductivityPriority;
  dueAt?: Date | null;
  timezone?: string | null;
  notificationStatus?: ProductivityNotificationStatus;
  claimedAt?: Date | null;
  claimedBy?: string | null;
  deliveredAt?: Date | null;
  tags?: string[];
  completedAt?: Date | null;
}

export interface ProductivityListFilters {
  type?: ProductivityItemType;
  status?: ProductivityStatus;
  priority?: ProductivityPriority;
  search?: string;
  dueFrom?: Date;
  dueTo?: Date;
  limit?: number;
}

export interface ProductivitySummaryResult {
  window: 'daily' | 'weekly';
  referenceIso: string;
  windowStartIso: string;
  windowEndIso: string;
  timezone: string;
  totalItems: number;
  completedCount: number;
  inProgressCount: number;
  pendingCount: number;
  cancelledCount: number;
  overdueCount: number;
  dueInWindowCount: number;
  completedInWindowCount: number;
  remindersNotScheduledCount: number;
  byPriority: Record<ProductivityPriority, number>;
  byType: Record<ProductivityItemType, number>;
}

export interface ProductivityItemRepository {
  create(data: CreateProductivityItemData): Promise<ProductivityItemRecord>;
  findById(
    userId: string,
    itemId: string,
  ): Promise<ProductivityItemRecord | null>;
  listByUser(
    userId: string,
    filters?: ProductivityListFilters,
  ): Promise<ProductivityItemRecord[]>;
  updateById(
    userId: string,
    itemId: string,
    patch: UpdateProductivityItemData,
  ): Promise<ProductivityItemRecord | null>;
  deleteById(userId: string, itemId: string): Promise<boolean>;
  bulkDeleteByIds(userId: string, itemIds: string[]): Promise<number>;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toRecord(doc: Record<string, unknown>): ProductivityItemRecord {
  return {
    id: String(doc._id),
    userId: String(doc.userId),
    type: doc.type as ProductivityItemType,
    title: String(doc.title),
    description: typeof doc.description === 'string' ? doc.description : '',
    status: doc.status as ProductivityStatus,
    priority: doc.priority as ProductivityPriority,
    dueAt: doc.dueAt instanceof Date ? doc.dueAt.toISOString() : null,
    timezone: typeof doc.timezone === 'string' ? doc.timezone : null,
    notificationStatus:
      (doc.notificationStatus as ProductivityNotificationStatus | undefined) ?? 'none',
    deliveredAt:
      doc.deliveredAt instanceof Date ? doc.deliveredAt.toISOString() : null,
    tags: Array.isArray(doc.tags) ? doc.tags.map(String) : [],
    completedAt:
      doc.completedAt instanceof Date ? doc.completedAt.toISOString() : null,
    createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : undefined,
    updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.toISOString() : undefined,
  };
}

export class MongoProductivityItemRepository
  implements ProductivityItemRepository
{
  async create(
    data: CreateProductivityItemData,
  ): Promise<ProductivityItemRecord> {
    const created = await ProductivityItemModel.create({
      userId: data.userId,
      type: data.type,
      title: data.title,
      description: data.description ?? '',
      status: data.status ?? 'pending',
      priority: data.priority ?? 'medium',
      dueAt: data.dueAt ?? null,
      timezone: data.timezone ?? null,
      notificationStatus:
        data.notificationStatus ??
        (data.type === 'reminder'
          ? data.dueAt
            ? 'scheduled'
            : 'not_scheduled'
          : 'none'),
      tags: data.tags ?? [],
      completedAt: data.completedAt ?? null,
    });
    return toRecord(created.toObject() as unknown as Record<string, unknown>);
  }

  async findById(
    userId: string,
    itemId: string,
  ): Promise<ProductivityItemRecord | null> {
    const doc = await ProductivityItemModel.findOne({
      _id: itemId,
      userId,
    }).lean();
    return doc ? toRecord(doc as Record<string, unknown>) : null;
  }

  async listByUser(
    userId: string,
    filters: ProductivityListFilters = {},
  ): Promise<ProductivityItemRecord[]> {
    const query: Record<string, unknown> = { userId };

    if (filters.type) query.type = filters.type;
    if (filters.status) query.status = filters.status;
    if (filters.priority) query.priority = filters.priority;

    if (filters.dueFrom || filters.dueTo) {
      const range: Record<string, Date> = {};
      if (filters.dueFrom) range.$gte = filters.dueFrom;
      if (filters.dueTo) range.$lte = filters.dueTo;
      query.dueAt = range;
    }

    if (filters.search?.trim()) {
      const safeRegex = new RegExp(escapeRegex(filters.search.trim()), 'i');
      query.$or = [
        { title: safeRegex },
        { description: safeRegex },
        { tags: safeRegex },
      ];
    }

    const limit = Math.min(200, Math.max(1, filters.limit ?? 50));
    const docs = await ProductivityItemModel.find(query)
      .sort({ dueAt: 1, createdAt: -1 })
      .limit(limit)
      .lean();
    return docs.map((d) => toRecord(d as Record<string, unknown>));
  }

  async updateById(
    userId: string,
    itemId: string,
    patch: UpdateProductivityItemData,
  ): Promise<ProductivityItemRecord | null> {
    const updated = await ProductivityItemModel.findOneAndUpdate(
      { _id: itemId, userId },
      { $set: patch },
      { returnDocument: 'after' },
    ).lean();
    return updated ? toRecord(updated as Record<string, unknown>) : null;
  }

  async deleteById(userId: string, itemId: string): Promise<boolean> {
    const deleted = await ProductivityItemModel.findOneAndDelete({
      _id: itemId,
      userId,
    }).lean();
    return Boolean(deleted);
  }

  async bulkDeleteByIds(userId: string, itemIds: string[]): Promise<number> {
    if (itemIds.length === 0) return 0;
    const result = await ProductivityItemModel.deleteMany({
      userId,
      _id: { $in: itemIds },
    });
    return result.deletedCount ?? 0;
  }
}

/**
 * Deterministic daily/weekly productivity aggregation over persisted records.
 * Never delegates counting or date comparisons to an LLM.
 */
export function computeProductivitySummary(
  items: ProductivityItemRecord[],
  options: {
    window: 'daily' | 'weekly';
    referenceDate: Date;
    timezone: string;
  },
): ProductivitySummaryResult {
  const refMs = options.referenceDate.getTime();
  const windowStartMs = refMs;
  const windowEndMs =
    refMs + (options.window === 'daily' ? 24 : 7 * 24) * 60 * 60 * 1000;

  let completedCount = 0;
  let inProgressCount = 0;
  let pendingCount = 0;
  let cancelledCount = 0;
  let overdueCount = 0;
  let dueInWindowCount = 0;
  let completedInWindowCount = 0;
  let remindersNotScheduledCount = 0;

  const byPriority: Record<ProductivityPriority, number> = {
    low: 0,
    medium: 0,
    high: 0,
    urgent: 0,
  };
  const byType: Record<ProductivityItemType, number> = {
    task: 0,
    note: 0,
    reminder: 0,
  };

  for (const item of items) {
    byPriority[item.priority] += 1;
    byType[item.type] += 1;

    if (item.status === 'completed') completedCount += 1;
    else if (item.status === 'in_progress') inProgressCount += 1;
    else if (item.status === 'pending') pendingCount += 1;
    else if (item.status === 'cancelled') cancelledCount += 1;

    if (item.type === 'reminder' && item.notificationStatus === 'not_scheduled') {
      remindersNotScheduledCount += 1;
    }

    if (item.dueAt) {
      const dueMs = new Date(item.dueAt).getTime();
      if (Number.isFinite(dueMs)) {
        if (
          dueMs < refMs &&
          item.status !== 'completed' &&
          item.status !== 'cancelled'
        ) {
          overdueCount += 1;
        }
        if (dueMs >= windowStartMs && dueMs <= windowEndMs) {
          dueInWindowCount += 1;
        }
      }
    }

    if (item.completedAt) {
      const completedMs = new Date(item.completedAt).getTime();
      if (
        Number.isFinite(completedMs) &&
        completedMs >= refMs - (options.window === 'daily' ? 24 : 7 * 24) * 60 * 60 * 1000 &&
        completedMs <= refMs
      ) {
        completedInWindowCount += 1;
      }
    }
  }

  return {
    window: options.window,
    referenceIso: options.referenceDate.toISOString(),
    windowStartIso: new Date(windowStartMs).toISOString(),
    windowEndIso: new Date(windowEndMs).toISOString(),
    timezone: options.timezone,
    totalItems: items.length,
    completedCount,
    inProgressCount,
    pendingCount,
    cancelledCount,
    overdueCount,
    dueInWindowCount,
    completedInWindowCount,
    remindersNotScheduledCount,
    byPriority,
    byType,
  };
}
