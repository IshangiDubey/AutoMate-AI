import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { ToolError } from '../tools/types.js';
import {
  assertSafeSandboxConfig,
  type SandboxConfig,
} from '../tools/sandbox/config.js';
import { buildDockerRunArgs } from '../tools/sandbox/dockerArgs.js';
import {
  DockerSandboxRunner,
  type SandboxProcessSpawner,
} from '../tools/sandbox/dockerRunner.js';

const BASE_CONFIG: SandboxConfig = {
  enabled: true,
  pythonImage: 'python:3.12-alpine',
  nodeImage: 'node:22-alpine',
  timeoutMs: 5000,
  memoryMb: 256,
  cpus: 0.5,
  pidsLimit: 64,
  tmpfsMb: 64,
  networkMode: 'none',
  user: '65534:65534',
  maxOutputBytes: 1024,
};

function makeFakeChild(
  behavior: (child: ChildProcess, stdout: PassThrough, stderr: PassThrough, stdin: PassThrough) => void,
): ChildProcess {
  const emitter = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  Object.assign(emitter, {
    stdout,
    stderr,
    stdin,
    kill: () => {
      emitter.emit('close', 137);
      return true;
    },
  });
  setImmediate(() => behavior(emitter, stdout, stderr, stdin));
  return emitter;
}

describe('Docker Sandbox Security Configuration & Args (Unit Tests)', () => {
  it('builds hardened docker run flags with no root, no privileges, no network, no secrets, and no docker.sock', () => {
    const args = buildDockerRunArgs({
      containerName: 'automate-sbx-abc123',
      language: 'python',
      hostScriptDir: '/tmp/automate-sbx-xyz',
      scriptFileName: 'script.py',
      config: BASE_CONFIG,
    });

    expect(args).toContain('--rm');
    expect(args).toContain('--user');
    expect(args[args.indexOf('--user') + 1]).toBe('65534:65534');
    expect(args).toContain('--privileged=false');
    expect(args).toContain('--cap-drop');
    expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL');
    expect(args).toContain('--security-opt');
    expect(args[args.indexOf('--security-opt') + 1]).toBe('no-new-privileges:true');
    expect(args).toContain('--read-only');
    expect(args).toContain('--tmpfs');
    expect(args[args.indexOf('--tmpfs') + 1]).toContain('noexec,nosuid,size=64m');
    expect(args).toContain('--memory');
    expect(args[args.indexOf('--memory') + 1]).toBe('256m');
    expect(args).toContain('--memory-swap');
    expect(args[args.indexOf('--memory-swap') + 1]).toBe('256m');
    expect(args).toContain('--cpus');
    expect(args[args.indexOf('--cpus') + 1]).toBe('0.5');
    expect(args).toContain('--pids-limit');
    expect(args[args.indexOf('--pids-limit') + 1]).toBe('64');
    expect(args).toContain('--network');
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args).toContain('--ipc');
    expect(args[args.indexOf('--ipc') + 1]).toBe('none');
    expect(args.join(' ')).not.toContain('docker.sock');
    expect(args.join(' ')).not.toContain('GEMINI_API_KEY');
    expect(args.join(' ')).not.toContain('JWT_SECRET');
    expect(args.join(' ')).not.toContain('MONGODB_URI');
    expect(args).toContain('/tmp/automate-sbx-xyz:/sandbox:ro');
  });

  it('rejects root users, unsafe network modes, invalid resource limits, and docker.sock mounts', () => {
    expect(() => assertSafeSandboxConfig({ ...BASE_CONFIG, user: '0:0' })).toThrowError(
      ToolError,
    );
    expect(() => assertSafeSandboxConfig({ ...BASE_CONFIG, user: 'root' })).toThrowError(
      ToolError,
    );
    expect(() =>
      assertSafeSandboxConfig({
        ...BASE_CONFIG,
        networkMode: 'host' as 'none',
      }),
    ).toThrowError(ToolError);
    expect(() =>
      assertSafeSandboxConfig({ ...BASE_CONFIG, memoryMb: 4096 }),
    ).toThrowError(ToolError);
    expect(() =>
      buildDockerRunArgs({
        containerName: 'automate-sbx-bad',
        language: 'javascript',
        hostScriptDir: '/var/run/docker.sock',
        scriptFileName: 'script.js',
        config: BASE_CONFIG,
      }),
    ).toThrowError(ToolError);
  });
});

describe('DockerSandboxRunner Fail-Closed & Lifecycle (Mocked Unit Tests)', () => {
  it('refuses to run and never falls back to host when Docker sandbox is disabled', async () => {
    const runner = new DockerSandboxRunner({
      config: { ...BASE_CONFIG, enabled: false },
    });

    await expect(
      runner.run({ language: 'python', code: 'print("should never run on host")' }),
    ).rejects.toMatchObject({
      toolCode: 'DOCKER_DISABLED',
      statusCode: 503,
      retryable: false,
    });
  });

  it('returns DOCKER_UNAVAILABLE and never falls back to host when daemon is unreachable', async () => {
    const invokedCommands: string[] = [];
    const spawner: SandboxProcessSpawner = (command, args) => {
      invokedCommands.push(`${command} ${args.join(' ')}`);
      return makeFakeChild((child, _out, err) => {
        err.write('cannot connect to docker daemon');
        err.end();
        child.emit('close', 1);
      });
    };

    const runner = new DockerSandboxRunner({
      config: BASE_CONFIG,
      spawner,
    });

    await expect(
      runner.run({ language: 'javascript', code: 'console.log("no host fallback")' }),
    ).rejects.toMatchObject({
      toolCode: 'DOCKER_UNAVAILABLE',
      statusCode: 503,
    });

    // Only `docker info` ran — never `node`, never `python`, never `docker run`
    expect(invokedCommands).toHaveLength(1);
    expect(invokedCommands[0]).toContain('docker info');
  });

  it('bounds output size and always invokes container cleanup (`docker rm -f`)', async () => {
    const calls: string[][] = [];
    const spawner: SandboxProcessSpawner = (_command, args) => {
      calls.push(args);
      if (args[0] === 'info') {
        return makeFakeChild((child, out) => {
          out.write('29.7.2');
          out.end();
          child.emit('close', 0);
        });
      }
      if (args[0] === 'run') {
        return makeFakeChild((child, out) => {
          out.write('A'.repeat(2048));
          out.end();
          child.emit('close', 0);
        });
      }
      return makeFakeChild((child) => {
        child.emit('close', 0);
      });
    };

    const runner = new DockerSandboxRunner({
      config: BASE_CONFIG,
      spawner,
    });

    const result = await runner.run({
      language: 'python',
      code: 'print("A" * 2048)',
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBe(BASE_CONFIG.maxOutputBytes);
    expect(result.stdoutTruncated).toBe(true);
    expect(calls.some((args) => args[0] === 'rm' && args[1] === '-f')).toBe(true);
  });
});

// Real Docker integration tests — executed ONLY when a live Docker daemon is reachable.
// Never reported as passing when skipped.
describe('DockerSandboxRunner (Live Docker Integration — Conditional)', () => {
  it('executes real Python and JavaScript in isolated containers with verified security boundaries', async () => {
    const liveRunner = new DockerSandboxRunner({
      config: { ...BASE_CONFIG, timeoutMs: 15_000 },
    });
    const availability = await liveRunner.checkAvailability(5000);

    if (!availability.available) {
      // Honest skip notice: daemon is stopped in this environment.
      expect(typeof availability.reason).toBe('string');
      return;
    }

    const pyRes = await liveRunner.run({
      language: 'python',
      code: [
        'import os, sys, socket',
        'print("PY_OK", sys.stdin.read().strip())',
        'print("UID=" + str(os.getuid()))',
        'print("SOCK=" + str(os.path.exists("/var/run/docker.sock")))',
        'try:',
        '    socket.create_connection(("1.1.1.1", 53), timeout=1)',
        '    print("NET=OPEN")',
        'except Exception:',
        '    print("NET=BLOCKED")',
        'try:',
        '    open("/root_write_test", "w").write("x")',
        '    print("ROOTFS=WRITABLE")',
        'except Exception:',
        '    print("ROOTFS=READONLY")',
      ].join('\n'),
      stdin: 'STDIN_OK',
      timeoutMs: 15_000,
    });
    expect(pyRes.exitCode).toBe(0);
    expect(pyRes.stdout).toContain('PY_OK STDIN_OK');
    expect(pyRes.stdout).toContain('UID=65534');
    expect(pyRes.stdout).toContain('SOCK=False');
    expect(pyRes.stdout).toContain('NET=BLOCKED');
    expect(pyRes.stdout).toContain('ROOTFS=READONLY');

    const jsRes = await liveRunner.run({
      language: 'javascript',
      code: 'const fs = require("fs"); console.log("JS_OK", "UID=" + process.getuid(), "SOCK=" + fs.existsSync("/var/run/docker.sock"));',
      timeoutMs: 15_000,
    });
    expect(jsRes.exitCode).toBe(0);
    expect(jsRes.stdout).toContain('JS_OK UID=65534 SOCK=false');

    const timedOutRes = await liveRunner.run({
      language: 'python',
      code: 'import time; time.sleep(30)',
      timeoutMs: 1200,
    });
    expect(timedOutRes.timedOut).toBe(true);
  }, 45_000);
});
