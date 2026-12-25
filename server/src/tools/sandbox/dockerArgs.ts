import type { SandboxLanguage } from '../types.js';
import { ToolError } from '../types.js';
import { assertSafeSandboxConfig, type SandboxConfig } from './config.js';

export interface DockerRunArgsInput {
  containerName: string;
  language: SandboxLanguage;
  hostScriptDir: string;
  scriptFileName: string;
  config: SandboxConfig;
}

const SAFE_CONTAINER_NAME = /^automate-sbx-[a-z0-9-]+$/i;

export function getImageForLanguage(
  language: SandboxLanguage,
  config: SandboxConfig,
): string {
  switch (language) {
    case 'python':
      return config.pythonImage;
    case 'javascript':
      return config.nodeImage;
  }
}

export function getScriptFileName(language: SandboxLanguage): string {
  return language === 'python' ? 'script.py' : 'script.js';
}

export function getRuntimeCommand(
  language: SandboxLanguage,
  scriptFileName: string,
): string[] {
  const containerPath = `/sandbox/${scriptFileName}`;
  switch (language) {
    case 'python':
      // -I: isolated mode (ignores PYTHONPATH / user site), -B: no .pyc writes
      return ['python3', '-I', '-B', containerPath];
    case 'javascript':
      // --disallow-code-generation-from-strings omitted to keep normal JS valid;
      // container isolation + non-root + read-only + network none enforce boundary.
      return ['node', containerPath];
  }
}

/**
 * Builds a hardened `docker run` argument array (never invoked through a shell).
 *
 * Security invariants enforced:
 * - Non-root user (`--user`), never 0/root
 * - `--privileged=false`
 * - `--cap-drop ALL`
 * - `--security-opt no-new-privileges:true`
 * - `--read-only` root filesystem
 * - Restricted `--tmpfs /tmp:rw,noexec,nosuid,size=<mb>m`
 * - Strict `--memory`, `--memory-swap`, `--cpus`, `--pids-limit`
 * - `--network none` & `--ipc none`
 * - Zero host env vars/secrets passed; zero Docker socket exposure
 * - Single isolated ephemeral script directory mounted strictly read-only (`:ro`)
 */
export function buildDockerRunArgs(input: DockerRunArgsInput): string[] {
  assertSafeSandboxConfig(input.config);

  if (!SAFE_CONTAINER_NAME.test(input.containerName)) {
    throw new ToolError('Invalid sandbox container name.', {
      code: 'SANDBOX_POLICY_VIOLATION',
      statusCode: 500,
      retryable: false,
    });
  }

  const image = getImageForLanguage(input.language, input.config);
  const expectedScriptFileName = getScriptFileName(input.language);
  if (input.scriptFileName !== expectedScriptFileName) {
    throw new ToolError('Invalid sandbox script filename.', {
      code: 'SANDBOX_POLICY_VIOLATION',
      statusCode: 500,
      retryable: false,
    });
  }
  const runtimeCommand = getRuntimeCommand(input.language, input.scriptFileName);

  // Never allow Docker socket path anywhere in mounts
  if (input.hostScriptDir.toLowerCase().includes('docker.sock')) {
    throw new ToolError('Refusing to mount Docker socket path.', {
      code: 'SANDBOX_POLICY_VIOLATION',
      statusCode: 500,
      retryable: false,
    });
  }

  return [
    'run',
    '--rm',
    '-i',
    '--name',
    input.containerName,
    '--user',
    input.config.user,
    '--privileged=false',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--read-only',
    '--tmpfs',
    `/tmp:rw,noexec,nosuid,size=${input.config.tmpfsMb}m`,
    '--memory',
    `${input.config.memoryMb}m`,
    '--memory-swap',
    `${input.config.memoryMb}m`,
    '--cpus',
    String(input.config.cpus),
    '--pids-limit',
    String(input.config.pidsLimit),
    '--network',
    input.config.networkMode,
    '--ipc',
    'none',
    '--workdir',
    '/tmp',
    '-e',
    'HOME=/tmp',
    '-v',
    `${input.hostScriptDir}:/sandbox:ro`,
    image,
    ...runtimeCommand,
  ];
}
