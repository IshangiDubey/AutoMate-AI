import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../services/api';
import { connectSocket, getSocket } from '../services/socket';
import type {
  ServerToClientEvents,
  SocketConnectionStatus,
  TaskSubscriptionAck,
} from '../types/agent';

export interface TaskSnapshotResponse {
  success: boolean;
  task: Record<string, unknown>;
  steps: Array<Record<string, unknown>>;
}

export interface UseTaskStreamOptions {
  enabled: boolean;
  taskId?: string | null;
  onEvent?: <K extends keyof ServerToClientEvents>(
    event: K,
    payload: Parameters<ServerToClientEvents[K]>[0],
  ) => void;
  onReconnectSync?: (snapshot: TaskSnapshotResponse) => void;
  onSubscriptionError?: (ack: TaskSubscriptionAck) => void;
}

const TRACKED_EVENTS: Array<keyof ServerToClientEvents> = [
  'task:created',
  'task:plan',
  'step:started',
  'step:completed',
  'step:failed',
  'approval:requested',
  'approval:resolved',
  'task:completed',
  'task:failed',
];

/**
 * Subscribes to authenticated real-time task events over Socket.IO.
 * On reconnect, re-subscribes to the active task and refreshes its snapshot
 * from `GET /api/tasks/:id` so missed events are recovered.
 */
export function useTaskStream(options: UseTaskStreamOptions) {
  const { enabled, taskId, onEvent, onReconnectSync, onSubscriptionError } =
    options;
  const [status, setStatus] = useState<SocketConnectionStatus>('disconnected');
  const [lastError, setLastError] = useState<string | null>(null);
  const hasConnectedOnceRef = useRef(false);

  const onEventRef = useRef(onEvent);
  const onReconnectSyncRef = useRef(onReconnectSync);
  const onSubscriptionErrorRef = useRef(onSubscriptionError);

  useEffect(() => {
    onEventRef.current = onEvent;
    onReconnectSyncRef.current = onReconnectSync;
    onSubscriptionErrorRef.current = onSubscriptionError;
  }, [onEvent, onReconnectSync, onSubscriptionError]);

  useEffect(() => {
    if (!enabled) {
      hasConnectedOnceRef.current = false;
      return;
    }

    let active = true;
    const socket = getSocket();

    const subscribeAndSync = (isReconnect: boolean) => {
      if (!taskId) return;

      socket.emit('task:subscribe', { taskId }, (ack) => {
        if (!active) return;

        if (!ack.ok) {
          setLastError(ack.error ?? 'Failed to subscribe to task updates.');
          onSubscriptionErrorRef.current?.(ack);
          return;
        }

        if (isReconnect) {
          apiFetch<TaskSnapshotResponse>(`/tasks/${encodeURIComponent(taskId)}`)
            .then((snapshot) => {
              if (!active) return;
              onReconnectSyncRef.current?.(snapshot);
            })
            .catch(() => {
              // Caller can surface retry UI if needed
            });
        }
      });
    };

    const handleConnect = () => {
      if (!active) return;
      const isReconnect = hasConnectedOnceRef.current;
      hasConnectedOnceRef.current = true;
      setStatus('connected');
      setLastError(null);
      subscribeAndSync(isReconnect);
    };

    const handleDisconnect = () => {
      if (!active) return;
      setStatus('disconnected');
    };

    const handleConnectError = (err: Error) => {
      if (!active) return;
      setStatus('error');
      setLastError(err.message);
    };

    socket.on('connect', handleConnect);
    socket.on('disconnect', handleDisconnect);
    socket.on('connect_error', handleConnectError);

    const listeners = TRACKED_EVENTS.map((eventName) => {
      const handler = (
        payload: Parameters<ServerToClientEvents[typeof eventName]>[0],
      ) => {
        if (
          !taskId ||
          ('taskId' in payload && payload.taskId === taskId)
        ) {
          onEventRef.current?.(eventName, payload);
        }
      };
      socket.on(
        eventName,
        handler as unknown as ServerToClientEvents[typeof eventName],
      );
      return { eventName, handler };
    });

    if (socket.connected) {
      hasConnectedOnceRef.current = true;
      queueMicrotask(() => {
        if (!active) return;
        setStatus('connected');
        setLastError(null);
      });
      subscribeAndSync(false);
    } else {
      queueMicrotask(() => {
        if (!active) return;
        setStatus('connecting');
      });
      connectSocket();
    }

    return () => {
      active = false;
      if (taskId && socket.connected) {
        socket.emit('task:unsubscribe', { taskId });
      }
      socket.off('connect', handleConnect);
      socket.off('disconnect', handleDisconnect);
      socket.off('connect_error', handleConnectError);
      for (const { eventName, handler } of listeners) {
        socket.off(
          eventName,
          handler as unknown as ServerToClientEvents[typeof eventName],
        );
      }
    };
  }, [enabled, taskId]);

  const effectiveStatus: SocketConnectionStatus = enabled
    ? status
    : 'disconnected';

  return { status: effectiveStatus, lastError: enabled ? lastError : null };
}
