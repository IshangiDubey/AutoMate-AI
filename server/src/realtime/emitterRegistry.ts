import type { TaskEventEmitter } from './socket.js';

let activeEmitter: TaskEventEmitter | null = null;

/**
 * Registers the active TaskEventEmitter created during server bootstrap so
 * routes and orchestrator services can emit real-time events without importing
 * `index.ts` (avoiding circular dependencies).
 */
export function setTaskEventEmitter(emitter: TaskEventEmitter): void {
  activeEmitter = emitter;
}

export function getTaskEventEmitter(): TaskEventEmitter | null {
  return activeEmitter;
}

export function clearTaskEventEmitter(): void {
  activeEmitter = null;
}
