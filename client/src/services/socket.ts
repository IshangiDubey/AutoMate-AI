import { io, type Socket } from 'socket.io-client';
import { API_URL } from './api';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
} from '../types/agent';

export type TypedClientSocket = Socket<
  ServerToClientEvents,
  ClientToServerEvents
>;

function deriveSocketUrl(): string {
  const explicitUrl = import.meta.env.VITE_SOCKET_URL?.trim();
  if (explicitUrl) {
    return explicitUrl.replace(/\/+$/, '');
  }

  try {
    return new URL(API_URL).origin;
  } catch {
    return 'http://localhost:5000';
  }
}

let socketInstance: TypedClientSocket | null = null;

/**
 * Returns a shared Socket.IO client configured to authenticate using the
 * server's existing HTTP-only session cookie (`withCredentials: true`).
 * Never passes client-supplied user IDs for authentication.
 */
export function getSocket(): TypedClientSocket {
  if (!socketInstance) {
    socketInstance = io(deriveSocketUrl(), {
      withCredentials: true,
      autoConnect: false,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 15_000,
    });
  }

  return socketInstance;
}

export function connectSocket(): TypedClientSocket {
  const socket = getSocket();
  if (!socket.connected) {
    socket.connect();
  }
  return socket;
}

export function disconnectSocket(): void {
  if (socketInstance) {
    socketInstance.disconnect();
  }
}
