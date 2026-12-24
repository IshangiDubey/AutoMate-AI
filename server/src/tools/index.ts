import { getTaskEventEmitter } from '../realtime/emitterRegistry.js';
import { createSandboxCodeTool } from './builtin/sandboxCodeTool.js';
import { ToolExecutionEngine } from './executionEngine.js';
import { MongoToolExecutionPersistence } from './mongoPersistence.js';
import { ToolRegistry } from './registry.js';
import { DockerSandboxRunner } from './sandbox/dockerRunner.js';

export function createDefaultToolRegistry(
  sandboxRunner: DockerSandboxRunner,
): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(createSandboxCodeTool(sandboxRunner));
  return registry;
}

let defaultSandboxRunner: DockerSandboxRunner | null = null;
let defaultToolRegistry: ToolRegistry | null = null;
let defaultToolExecutionEngine: ToolExecutionEngine | null = null;

export function getDockerSandboxRunner(): DockerSandboxRunner {
  if (!defaultSandboxRunner) {
    defaultSandboxRunner = new DockerSandboxRunner({
      getEventSink: getTaskEventEmitter,
    });
  }
  return defaultSandboxRunner;
}

export function getToolRegistry(): ToolRegistry {
  if (!defaultToolRegistry) {
    defaultToolRegistry = createDefaultToolRegistry(getDockerSandboxRunner());
  }
  return defaultToolRegistry;
}

export function getToolExecutionEngine(): ToolExecutionEngine {
  if (!defaultToolExecutionEngine) {
    defaultToolExecutionEngine = new ToolExecutionEngine({
      registry: getToolRegistry(),
      persistence: new MongoToolExecutionPersistence(),
      getEventSink: getTaskEventEmitter,
    });
  }
  return defaultToolExecutionEngine;
}

export * from './types.js';
export { ToolRegistry } from './registry.js';
export {
  checkToolPermissions,
  computeInputHash,
  doesToolRequireApproval,
  getApprovalReason,
  verifyToolApproval,
} from './policy.js';
export {
  ToolExecutionEngine,
  type ToolExecutionEngineOptions,
} from './executionEngine.js';
export { MongoToolExecutionPersistence } from './mongoPersistence.js';
export {
  assertSafeSandboxConfig,
  getSandboxConfigFromEnv,
  type SandboxConfig,
} from './sandbox/config.js';
export { buildDockerRunArgs } from './sandbox/dockerArgs.js';
export {
  DockerSandboxRunner,
  type DockerAvailabilityResult,
  type SandboxExecutionInput,
  type SandboxExecutionResult,
} from './sandbox/dockerRunner.js';
export {
  createSandboxCodeTool,
  sandboxCodeInputSchema,
} from './builtin/sandboxCodeTool.js';
