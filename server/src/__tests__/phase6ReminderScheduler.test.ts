/**
 * Phase 6 verification tests: Persistent MongoDB ReminderScheduler.
 *
 * Uses controlled time (`now`) against live MongoDB (`automate_ai_phase6_test`)
 * to verify atomic multi-instance claiming, timezone-aware due checks, owner
 * room isolation, cancelled/deleted skipping, stale lease recovery, and clean stop.
 */
import net from 'node:net';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductivityItemModel, UserModel } from '../models/index.js';
import {
  ReminderScheduler,
  type ReminderEventSink,
} from '../services/reminderScheduler.js';

const TEST_MONGO_URI =
  process.env.MONGODB_TEST_URI ?? 'mongodb://127.0.0.1:27017/automate_ai_phase6_test';

function isMongoReachable(uri: string, timeoutMs = 1500): Promise<boolean> {
  let host = '127.0.0.1';
  let port = 27017;
  try {
    const parsed = new URL(uri);
    host = parsed.hostname || host;
    port = parsed.port ? Number(parsed.port) : 27017;
  } catch {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: timeoutMs }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

describe('Phase 6 — Persistent ReminderScheduler (Live MongoDB + Controlled Time)', () => {
  let mongoAvailable = false;
  let userAId = '';
  let userBId = '';

  beforeAll(async () => {
    const reachable = await isMongoReachable(TEST_MONGO_URI);
    if (!reachable) {
      console.warn(
        `[NOT RUN — MONGODB UNAVAILABLE] Cannot reach ${TEST_MONGO_URI} for Phase 6 tests.`,
      );
      return;
    }

    await mongoose.connect(TEST_MONGO_URI, {
      serverSelectionTimeoutMS: 5000,
      autoIndex: true,
    });
    if (!mongoose.connection.name.endsWith('_test')) {
      await mongoose.disconnect();
      throw new Error('Refusing to run tests on non-test database');
    }
    await mongoose.connection.dropDatabase();
    mongoAvailable = true;

    const [a, b] = await Promise.all([
      UserModel.create({
        name: 'Rem User A',
        email: 'rem-a@example.com',
        passwordHash: 'hash',
      }),
      UserModel.create({
        name: 'Rem User B',
        email: 'rem-b@example.com',
        passwordHash: 'hash',
      }),
    ]);
    userAId = String(a._id);
    userBId = String(b._id);
  });

  beforeEach(async () => {
    if (mongoAvailable) {
      await ProductivityItemModel.deleteMany({});
    }
  });

  afterAll(async () => {
    if (mongoAvailable && mongoose.connection.readyState === 1) {
      if (mongoose.connection.name.endsWith('_test')) {
        await mongoose.connection.dropDatabase();
      }
      await mongoose.disconnect();
    }
  });

  it('delivers due reminders exactly once across concurrent scheduler instances and skips future/cancelled/unscheduled items', async () => {
    if (!mongoAvailable) return;

    const baseTime = new Date('2026-06-01T10:00:00Z');
    const dueItem = await ProductivityItemModel.create({
      userId: userAId,
      type: 'reminder',
      title: 'Standup meeting',
      priority: 'high',
      status: 'pending',
      dueAt: new Date('2026-06-01T15:29:00+05:30'), // 09:59:00Z -> due
      timezone: 'Asia/Kolkata',
      notificationStatus: 'scheduled',
    });
    await ProductivityItemModel.create({
      userId: userAId,
      type: 'reminder',
      title: 'Future reminder',
      priority: 'low',
      status: 'pending',
      dueAt: new Date('2026-06-01T12:00:00Z'), // future
      timezone: 'UTC',
      notificationStatus: 'scheduled',
    });
    await ProductivityItemModel.create({
      userId: userBId,
      type: 'reminder',
      title: 'Cancelled reminder',
      priority: 'medium',
      status: 'cancelled',
      dueAt: new Date('2026-06-01T09:00:00Z'),
      timezone: 'UTC',
      notificationStatus: 'cancelled',
    });
    await ProductivityItemModel.create({
      userId: userBId,
      type: 'reminder',
      title: 'No due date',
      priority: 'low',
      status: 'pending',
      dueAt: null,
      notificationStatus: 'not_scheduled',
    });

    const delivered: Array<{ userId: string; itemId: string; title: string }> = [];
    const sink: ReminderEventSink = {
      emitReminderDue(ownerUserId, payload) {
        delivered.push({
          userId: ownerUserId,
          itemId: payload.itemId,
          title: payload.title,
        });
      },
    };

    const sched1 = new ReminderScheduler({
      instanceId: 'inst-1',
      now: () => baseTime,
      getEventSink: () => sink,
    });
    const sched2 = new ReminderScheduler({
      instanceId: 'inst-2',
      now: () => baseTime,
      getEventSink: () => sink,
    });

    // Run TWO instances concurrently against MongoDB — only ONE may deliver!
    const [c1, c2] = await Promise.all([sched1.tick(), sched2.tick()]);
    expect(c1 + c2).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toEqual({
      userId: userAId,
      itemId: String(dueItem._id),
      title: 'Standup meeting',
    });

    const persisted = await ProductivityItemModel.findById(dueItem._id);
    expect(persisted?.notificationStatus).toBe('delivered');
    expect(persisted?.deliveredAt).toBeInstanceOf(Date);

    // Subsequent tick delivers 0
    expect(await sched1.tick()).toBe(0);
  });

  it('reclaims stale processing leases after simulated crash and stops cleanly', async () => {
    if (!mongoAvailable) return;

    const now = new Date('2026-06-01T10:05:00Z');
    const stale = await ProductivityItemModel.create({
      userId: userBId,
      type: 'reminder',
      title: 'Stale lease reminder',
      priority: 'urgent',
      status: 'pending',
      dueAt: new Date('2026-06-01T10:00:00Z'),
      timezone: 'UTC',
      notificationStatus: 'processing',
      claimedAt: new Date('2026-06-01T10:00:00Z'), // 5m old > 60s lease
      claimedBy: 'crashed-instance',
    });

    const emitSpy = vi.fn();
    const scheduler = new ReminderScheduler({
      instanceId: 'recovery-inst',
      leaseMs: 60_000,
      pollIntervalMs: 60_000,
      now: () => now,
      getEventSink: () => ({ emitReminderDue: emitSpy }),
    });

    expect(await scheduler.tick()).toBe(1);
    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy).toHaveBeenCalledWith(
      userBId,
      expect.objectContaining({
        itemId: String(stale._id),
        title: 'Stale lease reminder',
      }),
    );

    scheduler.start();
    await scheduler.stop();
  });
});
