import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../../utils/logger.js';
import { ToolError, type SandboxLanguage, type ToolEventSink } from '../types.js';
import {
  assertSafeSandboxConfig,
  getSandboxConfigFromEnv,
  type SandboxConfig,
} from './config.js';
import {
  buildDockerRunArgs,
  getImageForLanguage,
  getScriptFileName,
} from './dockerArgs.js';

export const SANDBOX_INPUT_FILENAME = 'input.json';
export const DEFAULT_MAX_INPUT_FILE_BYTES = 10 * 1024 * 1024; // 10 MB hard ceiling

export interface SandboxExecutionInput {
  language: SandboxLanguage;
  code: string;
  stdin?: string;
  /**
   * Optional UTF-8 payload written to a dedicated read-only temp file
   * (`/sandbox/input.json`) inside the ephemeral `:ro` mount. Never accepts
   * user-supplied host or container paths.
   */
  inputFileContent?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  userId?: string;
  taskId?: string;
  executionId?: string;
}

export interface SandboxExecutionResult {
  containerName: string;
  image: string;
  language: SandboxLanguage;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

export interface DockerAvailabilityResult {
  available: boolean;
  serverVersion?: string;
  reason?: string;
}

export interface SandboxProcessSpawner {
  (command: string, args: string[]): ChildProcess;
}

export interface DockerSandboxRunnerOptions {
  config?: SandboxConfig;
  getEventSink?: () => ToolEventSink | null;
  spawner?: SandboxProcessSpawner;
  maxInputFileBytes?: number;
}

function defaultSpawner(command: string, args: string[]): ChildProcess {
  return spawn(command, args, {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function appendBounded(
  current: Buffer[],
  currentBytes: number,
  chunk: Buffer,
  maxBytes: number,
): { bytes: number; truncated: boolean } {
  if (currentBytes >= maxBytes) {
    return { bytes: currentBytes, truncated: true };
  }

  const remaining = maxBytes - currentBytes;
  if (chunk.length > remaining) {
    current.push(chunk.subarray(0, remaining));
    return { bytes: maxBytes, truncated: true };
  }

  current.push(chunk);
  return { bytes: currentBytes + chunk.length, truncated: false };
}

/**
 * Executes generated code strictly inside an ephemeral, hardened Docker container.
 *
 * Never executes generated code directly on the host — if Docker is disabled or
 * unavailable, throws a structured `DOCKER_DISABLED` or `DOCKER_UNAVAILABLE` error.
 */
export class DockerSandboxRunner {
  private readonly config: SandboxConfig;
  private readonly getEventSink?: () => ToolEventSink | null;
  private readonly spawner: SandboxProcessSpawner;
  private readonly maxInputFileBytes: number;

  constructor(options: DockerSandboxRunnerOptions = {}) {
    this.config = options.config ?? getSandboxConfigFromEnv();
    this.getEventSink = options.getEventSink;
    this.spawner = options.spawner ?? defaultSpawner;
    this.maxInputFileBytes =
      options.maxInputFileBytes ?? DEFAULT_MAX_INPUT_FILE_BYTES;
  }

  getMaxInputFileBytes(): number {
    return this.maxInputFileBytes;
  }

  getConfig(): SandboxConfig {
    return { ...this.config };
  }

  async checkAvailability(timeoutMs = 3000): Promise<DockerAvailabilityResult> {
    if (!this.config.enabled) {
      return {
        available: false,
        reason: 'Docker sandbox is disabled (DOCKER_SANDBOX_ENABLED=false).',
      };
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = (result: DockerAvailabilityResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      let child: ChildProcess;
      try {
        child = this.spawner('docker', ['info', '--format', '{{.ServerVersion}}']);
      } catch (err) {
        done({
          available: false,
          reason:
            err instanceof Error
              ? err.message
              : 'Unable to invoke docker CLI.',
        });
        return;
      }

      const out: Buffer[] = [];
      const errBuf: Buffer[] = [];

      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        done({
          available: false,
          reason: `Docker daemon availability check timed out after ${timeoutMs}ms.`,
        });
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => errBuf.push(chunk));

      child.once('error', (err) => {
        done({
          available: false,
          reason: `Docker CLI unavailable: ${err.message}`,
        });
      });

      child.once('close', (code) => {
        if (code === 0) {
          done({
            available: true,
            serverVersion: Buffer.concat(out).toString('utf8').trim(),
          });
        } else {
          const stderrText = Buffer.concat(errBuf).toString('utf8').trim();
          done({
            available: false,
            reason: stderrText || `Docker daemon returned exit code ${code}.`,
          });
        }
      });
    });
  }

  private async forceRemoveContainer(containerName: string): Promise<void> {
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = this.spawner('docker', ['rm', '-f', containerName]);
      } catch {
        resolve();
        return;
      }

      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 5000);
      timer.unref?.();

      child.once('error', () => {
        clearTimeout(timer);
        resolve();
      });
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async run(input: SandboxExecutionInput): Promise<SandboxExecutionResult> {
    if (!this.config.enabled) {
      throw new ToolError(
        'Docker code-execution sandbox is disabled. Set DOCKER_SANDBOX_ENABLED=true to enable isolated execution. Host execution is strictly forbidden.',
        {
          code: 'DOCKER_DISABLED',
          statusCode: 503,
          retryable: false,
        },
      );
    }

    assertSafeSandboxConfig(this.config);

    const availability = await this.checkAvailability();
    if (!availability.available) {
      throw new ToolError(
        `Docker sandbox is unavailable: ${availability.reason ?? 'daemon unreachable'}. Refusing to execute code on the host.`,
        {
          code: 'DOCKER_UNAVAILABLE',
          statusCode: 503,
          retryable: true,
        },
      );
    }

    if (input.inputFileContent !== undefined) {
      const payloadBytes = Buffer.byteLength(input.inputFileContent, 'utf8');
      if (payloadBytes > this.maxInputFileBytes) {
        throw new ToolError(
          `Sandbox input file (${payloadBytes} bytes) exceeds maximum allowed (${this.maxInputFileBytes} bytes).`,
          {
            code: 'TOOL_INPUT_INVALID',
            statusCode: 400,
            retryable: false,
          },
        );
      }
    }

    if (input.signal?.aborted) {
      return {
        containerName: `automate-sbx-${randomUUID().slice(0, 12)}`,
        image: getImageForLanguage(input.language, this.config),
        language: input.language,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        exitCode: null,
        timedOut: false,
        cancelled: true,
        durationMs: 0,
      };
    }

    const containerName = `automate-sbx-${randomUUID().slice(0, 12)}`;
    const image = getImageForLanguage(input.language, this.config);
    const scriptFileName = getScriptFileName(input.language);
    const timeoutMs = Math.min(
      this.config.timeoutMs,
      Math.max(500, input.timeoutMs ?? this.config.timeoutMs),
    );
    const eventSink = this.getEventSink ? this.getEventSink() : null;

    let tempDir: string | null = null;
    let startedAtMs = Date.now();
    let timedOut = false;
    let cancelled = false;
    let containerStarted = false;

    try {
      tempDir = await mkdtemp(join(tmpdir(), 'automate-sbx-'));
      // Allow non-root container UID (e.g. 65534) to traverse the :ro mount on native Linux hosts.
      await chmod(tempDir, 0o755).catch(() => {
        // Windows chmod is limited; Docker mounts directory read-only (:ro)
      });
      const scriptPath = join(tempDir, scriptFileName);
      // flag: 'wx' refuses to overwrite or follow any pre-existing symlink/file
      await writeFile(scriptPath, input.code, {
        encoding: 'utf8',
        mode: 0o444,
        flag: 'wx',
      });
      await chmod(scriptPath, 0o444).catch(() => {
        // Windows chmod is limited; Docker mounts directory read-only (:ro)
      });

      if (input.inputFileContent !== undefined) {
        const inputPath = join(tempDir, SANDBOX_INPUT_FILENAME);
        await writeFile(inputPath, input.inputFileContent, {
          encoding: 'utf8',
          mode: 0o444,
          flag: 'wx',
        });
        await chmod(inputPath, 0o444).catch(() => {
          // Windows chmod is limited; Docker mounts directory read-only (:ro)
        });
      }

      const args = buildDockerRunArgs({
        containerName,
        language: input.language,
        hostScriptDir: tempDir,
        scriptFileName,
        config: this.config,
      });

      startedAtMs = Date.now();

      const child = this.spawner('docker', args);
      containerStarted = true;

      if (input.userId && input.taskId && input.executionId) {
        eventSink?.emitSandboxStarted(input.userId, {
          taskId: input.taskId,
          executionId: input.executionId,
          containerName,
          language: input.language,
          image,
        });
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;

      child.stdout?.on('data', (chunk: Buffer) => {
        const res = appendBounded(
          stdoutChunks,
          stdoutBytes,
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
          this.config.maxOutputBytes,
        );
        stdoutBytes = res.bytes;
        if (res.truncated) stdoutTruncated = true;
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        const res = appendBounded(
          stderrChunks,
          stderrBytes,
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
          this.config.maxOutputBytes,
        );
        stderrBytes = res.bytes;
        if (res.truncated) stderrTruncated = true;
      });

      const onAbort = () => {
        cancelled = true;
        void this.forceRemoveContainer(containerName);
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      };

      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const timer = setTimeout(() => {
        timedOut = true;
        void this.forceRemoveContainer(containerName);
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, timeoutMs);

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code) => resolve(code));

        if (child.stdin) {
          if (input.stdin) {
            child.stdin.write(input.stdin);
          }
          child.stdin.end();
        }
      }).finally(() => {
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onAbort);
      });

      const durationMs = Math.max(0, Date.now() - startedAtMs);

      if (input.userId && input.taskId && input.executionId) {
        eventSink?.emitSandboxTerminated(input.userId, {
          taskId: input.taskId,
          executionId: input.executionId,
          containerName,
          exitCode,
          timedOut,
          cancelled,
          durationMs,
        });
      }

      return {
        containerName,
        image,
        language: input.language,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        stdoutTruncated,
        stderrTruncated,
        exitCode,
        timedOut,
        cancelled,
        durationMs,
      };
    } catch (err) {
      if (err instanceof ToolError) {
        throw err;
      }
      throw new ToolError(
        `Docker sandbox execution failed: ${err instanceof Error ? err.message : 'unknown error'}`,
        {
          code: 'SANDBOX_EXECUTION_FAILED',
          statusCode: 500,
          retryable: false,
          cause: err,
        },
      );
    } finally {
      if (containerStarted) {
        await this.forceRemoveContainer(containerName);
      }
      if (tempDir) {
        await rm(tempDir, { recursive: true, force: true }).catch((cleanupErr) => {
          logger.warn(
            { err: cleanupErr, tempDir },
            'Failed to clean up sandbox temp directory',
          );
        });
      }
    }
  }
}
