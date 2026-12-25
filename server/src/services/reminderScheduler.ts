import { randomUUID } from 'node:crypto';
import { isDatabaseConnected } from '../config/db.js';
import { ProductivityItemModel } from '../models/index.js';
import type { ReminderDueEvent } from '../realtime/events.js';
import { logger } from '../utils/logger.js';

export interface ReminderEventSink {
  emitReminderDue(
    ownerUserId: string,
    payload: Omit<ReminderDueEvent, 'emittedAt'>,
  ): void;
}

export interface ReminderSchedulerOptions {
  instanceId?: string;
  pollIntervalMs?: number;
  leaseMs?: number;
  maxBatchSize?: number;
  now?: () => Date;
  getEventSink: () => ReminderEventSink | null;
}

/**
 * Persistent, MongoDB-backed reminder scheduler using atomic `findOneAndUpdate`
 * lease claiming so multiple server instances never deliver the same reminder twice.
 *
 * Delivers due reminders strictly to the owner's authenticated Socket.IO user room.
 */
export class ReminderScheduler {
  private readonly instanceId: string;
  private readonly pollIntervalMs: number;
  private readonly leaseMs: number;
  private readonly maxBatchSize: number;
  private readonly nowFn: () => Date;
  private readonly getEventSink: () => ReminderEventSink | null;
  private timer: NodeJS.Timeout | null = null;
  private inFlightTick: Promise<number> | null = null;
  private stopped = false;

  constructor(options: ReminderSchedulerOptions) {
    this.instanceId = options.instanceId ?? `scheduler-${randomUUID().slice(0, 8)}`;
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
    this.leaseMs = options.leaseMs ?? 60_000;
    this.maxBatchSize = options.maxBatchSize ?? 25;
    this.nowFn = options.now ?? (() => new Date());
    this.getEventSink = options.getEventSink;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      if (!this.inFlightTick) {
        this.inFlightTick = this.tick()
          .catch((err) => {
            logger.error({ err }, 'ReminderScheduler tick failed');
            return 0;
          })
          .finally(() => {
            this.inFlightTick = null;
          });
      }
    }, this.pollIntervalMs);
    this.timer.unref?.();
    logger.info(
      { instanceId: this.instanceId, pollIntervalMs: this.pollIntervalMs },
      'ReminderScheduler started',
    );
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlightTick) {
      await this.inFlightTick;
    }
    logger.info({ instanceId: this.instanceId }, 'ReminderScheduler stopped');
  }

  /**
   * Claims and delivers due reminders atomically. Safe to invoke concurrently
   * from multiple scheduler instances or directly in deterministic unit/DB tests.
   */
  async tick(): Promise<number> {
    if (this.stopped || !isDatabaseConnected()) {
      return 0;
    }

    const now = this.nowFn();
    const staleLeaseCutoff = new Date(now.getTime() - this.leaseMs);
    let deliveredCount = 0;

    for (let i = 0; i < this.maxBatchSize; i++) {
      if (this.stopped) break;

      const claimed = await ProductivityItemModel.findOneAndUpdate(
        {
          type: 'reminder',
          status: { $in: ['pending', 'in_progress'] },
          dueAt: { $ne: null, $lte: now },
          $or: [
            { notificationStatus: 'scheduled' },
            {
              notificationStatus: 'processing',
              claimedAt: { $lte: staleLeaseCutoff },
            },
          ],
        },
        {
          $set: {
            notificationStatus: 'processing',
            claimedAt: now,
            claimedBy: this.instanceId,
          },
        },
        {
          sort: { dueAt: 1 },
          returnDocument: 'after',
        },
      );

      if (!claimed) {
        break;
      }

      const ownerUserId = String(claimed.userId);
      const itemId = String(claimed._id);

      try {
        const sink = this.getEventSink();
        sink?.emitReminderDue(ownerUserId, {
          itemId,
          title: claimed.title,
          description: claimed.description ?? '',
          priority: claimed.priority,
          dueAt:
            claimed.dueAt instanceof Date
              ? claimed.dueAt.toISOString()
              : String(claimed.dueAt),
          timezone: claimed.timezone ?? null,
        });

        await ProductivityItemModel.updateOne(
          {
            _id: claimed._id,
            notificationStatus: 'processing',
            claimedBy: this.instanceId,
          },
          {
            $set: {
              notificationStatus: 'delivered',
              deliveredAt: this.nowFn(),
            },
          },
        );
        deliveredCount += 1;
      } catch (err) {
        logger.error(
          { err, itemId, userId: ownerUserId },
          'Failed to deliver reminder notification',
        );
        // Release lease so a future tick retries delivery
        await ProductivityItemModel.updateOne(
          {
            _id: claimed._id,
            notificationStatus: 'processing',
            claimedBy: this.instanceId,
          },
          {
            $set: {
              notificationStatus: 'scheduled',
              claimedAt: null,
              claimedBy: null,
            },
          },
        );
      }
    }

    return deliveredCount;
  }
}
