import { z } from 'zod';
import {
  DEFAULT_MAX_INPUT_FILE_BYTES,
  type DockerSandboxRunner,
} from '../sandbox/dockerRunner.js';
import type { ToolDefinition } from '../types.js';

export const sandboxCodeInputSchema = z.object({
  language: z.enum(['python', 'javascript']),
  code: z
    .string()
    .min(1, 'Code must not be empty')
    .max(100_000, 'Code must not exceed 100,000 characters'),
  stdin: z.string().max(65_536).optional(),
  /**
   * Optional bounded UTF-8 payload mounted strictly read-only at `/sandbox/input.json`.
   * Callers cannot specify host or container paths.
   */
  inputFileContent: z
    .string()
    .min(1)
    .max(DEFAULT_MAX_INPUT_FILE_BYTES)
    .optional(),
  timeoutMs: z.number().int().min(500).max(60_000).optional(),
});

export type SandboxCodeInput = z.output<typeof sandboxCodeInputSchema>;

export function createSandboxCodeTool(
  runner: DockerSandboxRunner,
): ToolDefinition<typeof sandboxCodeInputSchema> {
  return {
    id: 'sandbox.execute_code',
    name: 'Isolated Code Execution Sandbox',
    description:
      'Executes Python or JavaScript code inside an ephemeral, non-root, network-isolated Docker container with strict CPU, memory, PID, and timeout limits.',
    inputSchema: sandboxCodeInputSchema,
    riskLevel: 'medium',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['sandbox:execute'],
      requiresApproval: false,
      requiresSandbox: true,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: runner.getConfig().timeoutMs,
    async execute(input, context) {
      const result = await runner.run({
        language: input.language,
        code: input.code,
        stdin: input.stdin,
        inputFileContent: input.inputFileContent,
        timeoutMs: Math.min(context.timeoutMs, input.timeoutMs ?? context.timeoutMs),
        signal: context.signal,
        userId: context.userId,
        taskId: context.taskId,
        executionId: context.executionId,
      });

      if (result.timedOut) {
        return {
          success: false,
          outputSummary: `Sandbox execution timed out after ${result.durationMs}ms.`,
          output: {
            stdout: result.stdout,
            stderr: result.stderr,
            stdoutTruncated: result.stdoutTruncated,
            stderrTruncated: result.stderrTruncated,
            image: result.image,
          },
          exitCode: result.exitCode,
          error: 'Sandbox execution exceeded timeout limit.',
          errorCode: 'TOOL_TIMEOUT',
          retryable: true,
          sandboxContainerName: result.containerName,
        };
      }

      if (result.cancelled) {
        return {
          success: false,
          outputSummary: 'Sandbox execution was cancelled.',
          output: {
            stdout: result.stdout,
            stderr: result.stderr,
          },
          exitCode: result.exitCode,
          error: 'Sandbox execution was cancelled.',
          errorCode: 'TOOL_CANCELLED',
          retryable: false,
          sandboxContainerName: result.containerName,
        };
      }

      const succeeded = result.exitCode === 0;
      const summary = succeeded
        ? `Executed ${result.language} code in isolated Docker container (exit 0, ${result.durationMs}ms).`
        : `Sandbox ${result.language} execution exited with code ${result.exitCode}.`;

      return {
        success: succeeded,
        outputSummary: summary,
        output: {
          language: result.language,
          image: result.image,
          stdout: result.stdout,
          stderr: result.stderr,
          stdoutTruncated: result.stdoutTruncated,
          stderrTruncated: result.stderrTruncated,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
        },
        exitCode: result.exitCode,
        error: succeeded
          ? undefined
          : result.stderr.trim() || `Process exited with code ${result.exitCode}`,
        errorCode: succeeded ? undefined : 'SANDBOX_EXECUTION_FAILED',
        retryable: false,
        sandboxContainerName: result.containerName,
      };
    },
  };
}
