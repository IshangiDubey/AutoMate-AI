import { env } from '../../config/env.js';
import { ToolError } from '../types.js';

export interface SandboxConfig {
  enabled: boolean;
  pythonImage: string;
  nodeImage: string;
  timeoutMs: number;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  tmpfsMb: number;
  networkMode: 'none';
  user: string;
  maxOutputBytes: number;
}

const SAFE_IMAGE_PATTERN = /^[a-z0-9][a-z0-9._/:@-]{0,200}$/i;
const ROOT_USER_PATTERN = /^(0|root)(:.*)?$/i;

export function getSandboxConfigFromEnv(): SandboxConfig {
  return {
    enabled: env.DOCKER_SANDBOX_ENABLED,
    pythonImage: env.SANDBOX_PYTHON_IMAGE,
    nodeImage: env.SANDBOX_NODE_IMAGE,
    timeoutMs: env.SANDBOX_TIMEOUT_MS,
    memoryMb: env.SANDBOX_MEMORY_MB,
    cpus: env.SANDBOX_CPUS,
    pidsLimit: env.SANDBOX_PIDS_LIMIT,
    tmpfsMb: env.SANDBOX_TMPFS_MB,
    networkMode: env.SANDBOX_NETWORK_MODE,
    user: env.SANDBOX_USER,
    maxOutputBytes: env.SANDBOX_MAX_OUTPUT_BYTES,
  };
}

export function assertSafeSandboxConfig(config: SandboxConfig): void {
  if (ROOT_USER_PATTERN.test(config.user.trim())) {
    throw new ToolError('Sandbox container must not run as root.', {
      code: 'SANDBOX_POLICY_VIOLATION',
      statusCode: 500,
      retryable: false,
    });
  }

  if (config.networkMode !== 'none') {
    throw new ToolError(
      `Unsafe sandbox network mode "${String(config.networkMode)}". Only "none" is allowed by default.`,
      {
        code: 'SANDBOX_POLICY_VIOLATION',
        statusCode: 500,
        retryable: false,
      },
    );
  }

  if (
    !SAFE_IMAGE_PATTERN.test(config.pythonImage) ||
    !SAFE_IMAGE_PATTERN.test(config.nodeImage)
  ) {
    throw new ToolError('Invalid sandbox container image name.', {
      code: 'SANDBOX_POLICY_VIOLATION',
      statusCode: 500,
      retryable: false,
    });
  }

  if (config.memoryMb < 64 || config.memoryMb > 1024) {
    throw new ToolError('Sandbox memoryMb must be between 64 and 1024 MB.', {
      code: 'SANDBOX_POLICY_VIOLATION',
      statusCode: 500,
      retryable: false,
    });
  }

  if (config.cpus < 0.1 || config.cpus > 2) {
    throw new ToolError('Sandbox cpus must be between 0.1 and 2.', {
      code: 'SANDBOX_POLICY_VIOLATION',
      statusCode: 500,
      retryable: false,
    });
  }

  if (config.pidsLimit < 16 || config.pidsLimit > 256) {
    throw new ToolError('Sandbox pidsLimit must be between 16 and 256.', {
      code: 'SANDBOX_POLICY_VIOLATION',
      statusCode: 500,
      retryable: false,
    });
  }
}
