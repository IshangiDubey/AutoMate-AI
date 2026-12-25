import { z } from 'zod';
import { accumulateUsage, createUnavailableUsage } from '../llm/usage.js';
import { ToolError } from '../tools/types.js';
import {
  buildApprovalPauseResult,
  type AgentCapabilities,
  type AgentExecutionContext,
  type AgentStepResult,
  type SpecialistAgent,
} from './types.js';

const generatedCodeSchema = z.object({
  filename: z.string().trim().min(1).max(200),
  language: z.enum(['python', 'javascript']),
  code: z.string().min(1).max(100_000),
  stdin: z.string().max(65_536).optional(),
  explanation: z.string().trim().min(1).max(1000),
});

const debugFixSchema = z.object({
  diagnosis: z.string().trim().min(1).max(1000),
  fixedCode: z.string().min(1).max(100_000),
  changeSummary: z.string().trim().min(1).max(600),
});

export interface CodingAgentOptions {
  maxDebugIterations?: number;
}

interface DebugAttemptLog {
  iteration: number;
  executionId: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  diagnosis?: string;
}

/**
 * Specialised Coding / Development Agent (registered under `'Development'`).
 *
 * - Uses only the provider-agnostic `LLMProvider` interface.
 * - Executes ALL validation, Docker sandbox runs, and artifact persistence
 *   strictly through `ToolExecutionEngine` (enforcing Zod validation, user
 *   role/scopes, HITL approval binding, idempotency, and audit records).
 * - Never executes generated code on the host.
 * - Never persists an unverified artifact or reports fabricated success.
 */
export class CodingAgent implements SpecialistAgent {
  public readonly name = 'Development' as const;
  private readonly maxDebugIterations: number;

  constructor(options: CodingAgentOptions = {}) {
    this.maxDebugIterations = Math.min(
      3,
      Math.max(0, options.maxDebugIterations ?? 2),
    );
  }

  getCapabilities(): AgentCapabilities {
    return {
      name: this.name,
      description:
        'Generates Python or JavaScript code, validates artifact safety, executes inside the isolated Docker sandbox, debugs failures iteratively, and persists verified user-scoped ProjectArtifacts.',
      supportedRiskLevels: ['low', 'medium', 'high'],
      requiresSandbox: true,
    };
  }

  async executeStep(context: AgentExecutionContext): Promise<AgentStepResult> {
    if (!context.toolExecutor) {
      return {
        success: false,
        outputSummary: 'Tool execution engine is unavailable for CodingAgent.',
        error: 'CodingAgent requires ToolExecutionEngine to validate, execute, and save code.',
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: false,
      };
    }

    let totalUsage = createUnavailableUsage();

    // 1. Generate initial code via LLMProvider
    let draft: z.output<typeof generatedCodeSchema>;
    try {
      const genRes = await context.llmProvider.generateStructured({
        messages: [
          {
            role: 'system',
            content: [
              'You are a careful software engineer generating clean, self-contained executable code.',
              'Allowed executable languages: "python" or "javascript" (Node.js CommonJS, no external npm/pip packages).',
              'Choose a safe relative filename (no path traversal, no leading slashes, no dotfiles, no backslashes).',
              'Do NOT reference host files, environment secrets, or network access — code runs inside an isolated offline Docker container.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: JSON.stringify({
              objective: context.objective,
              stepTitle: context.step.title,
              stepDescription: context.step.description,
              acceptanceCriteria: context.step.acceptanceCriteria,
              previousDiagnosis: context.lastFailureDiagnosis ?? null,
            }),
          },
        ],
        schema: generatedCodeSchema,
        schemaName: 'GeneratedCodeArtifact',
        temperature: 0.1,
        timeoutMs: Math.min(context.remainingDurationMs, 25_000),
        signal: context.signal,
      });
      totalUsage = accumulateUsage(totalUsage, genRes.usage);
      draft = genRes.data;
    } catch (err) {
      return {
        success: false,
        outputSummary: 'Code generation failed.',
        error: err instanceof Error ? err.message : 'LLM code generation error.',
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: true,
        usage: totalUsage,
      };
    }

    let currentCode = draft.code;
    let artifactExists = false;
    let validatedFilename = draft.filename;

    // 2. Validate artifact safety before running anything
    const validateInitial = await this.validateArtifact(
      context,
      validatedFilename,
      draft.language,
      currentCode,
      'initial',
    );
    if (!validateInitial.ok) {
      return {
        success: false,
        outputSummary: validateInitial.error,
        error: validateInitial.error,
        errorCode: validateInitial.errorCode,
        retryable: false,
        usage: totalUsage,
        toolName: 'code.validate_artifact',
      };
    }
    validatedFilename = validateInitial.filename;
    artifactExists = validateInitial.exists;

    // 3. Execute -> Diagnose -> Fix bounded loop inside isolated Docker sandbox
    const attemptLogs: DebugAttemptLog[] = [];
    let lastExecutionId = '';
    let lastStdout = '';
    let lastStderr = '';
    let lastExitCode: number | null = null;
    let verified = false;

    for (let iter = 0; iter <= this.maxDebugIterations; iter++) {
      const idempotencyKey = `${context.taskId}:step:${context.step.stepIndex}:attempt:${context.attempt}:sandbox:${iter}`;
      let execRecord;
      try {
        execRecord = await context.toolExecutor.execute({
          toolId: 'sandbox.execute_code',
          input: {
            language: draft.language,
            code: currentCode,
            ...(draft.stdin !== undefined ? { stdin: draft.stdin } : {}),
          },
          userId: context.userId,
          userRole: context.userRole,
          userScopes: context.userScopes,
          taskId: context.taskId,
          stepIndex: context.step.stepIndex,
          executionId:
            context.approval?.toolId === 'sandbox.execute_code' &&
            context.approval.executionId
              ? context.approval.executionId
              : undefined,
          idempotencyKey,
          timeoutMs: Math.min(context.remainingDurationMs, 20_000),
          signal: context.signal,
          approval:
            context.approval?.toolId === 'sandbox.execute_code'
              ? context.approval
              : null,
          requireApprovalForMediumRisk: context.requireApprovalForMediumRisk,
          allowApprovalPause: context.allowApprovalPause,
        });
      } catch (err) {
        const toolErr = err instanceof ToolError ? err : null;
        const msg =
          err instanceof Error ? err.message : 'Sandbox tool execution failed.';
        return {
          success: false,
          outputSummary: msg,
          error: msg,
          errorCode: toolErr?.toolCode ?? 'TOOL_EXECUTION_FAILED',
          retryable: toolErr?.retryable ?? false,
          usage: totalUsage,
          toolName: 'sandbox.execute_code',
        };
      }

      if (execRecord.status === 'awaiting_approval') {
        return buildApprovalPauseResult(execRecord, totalUsage);
      }

      const out = (execRecord.output ?? {}) as {
        stdout?: string;
        stderr?: string;
      };
      lastExecutionId = execRecord.executionId;
      lastStdout = String(out.stdout ?? '');
      lastStderr = String(out.stderr ?? execRecord.error ?? '');
      lastExitCode = execRecord.exitCode;

      if (execRecord.status === 'completed' && execRecord.exitCode === 0) {
        attemptLogs.push({
          iteration: iter,
          executionId: lastExecutionId,
          exitCode: 0,
          stdout: lastStdout,
          stderr: lastStderr,
        });
        verified = true;
        break;
      }

      // Stop immediately on infrastructure/policy errors (never retry or host-fallback!)
      if (
        execRecord.errorCode === 'DOCKER_DISABLED' ||
        execRecord.errorCode === 'DOCKER_UNAVAILABLE' ||
        execRecord.errorCode === 'TOOL_PERMISSION_DENIED' ||
        execRecord.errorCode === 'TOOL_CANCELLED'
      ) {
        return {
          success: false,
          outputSummary: execRecord.outputSummary ?? lastStderr,
          error: execRecord.error ?? lastStderr,
          errorCode: execRecord.errorCode,
          retryable: execRecord.retryable,
          usage: totalUsage,
          toolName: 'sandbox.execute_code',
        };
      }

      const logEntry: DebugAttemptLog = {
        iteration: iter,
        executionId: lastExecutionId,
        exitCode: lastExitCode,
        stdout: lastStdout,
        stderr: lastStderr,
      };
      attemptLogs.push(logEntry);

      if (iter >= this.maxDebugIterations) {
        break;
      }

      // Diagnose and produce corrected code via LLMProvider
      try {
        const fixRes = await context.llmProvider.generateStructured({
          messages: [
            {
              role: 'system',
              content:
                'Diagnose the failure from the isolated Docker execution output and return corrected complete code. Keep the same language and safe offline behavior.',
            },
            {
              role: 'user',
              content: JSON.stringify({
                objective: context.objective,
                language: draft.language,
                filename: validatedFilename,
                currentCode,
                exitCode: lastExitCode,
                stdout: lastStdout,
                stderr: lastStderr,
              }),
            },
          ],
          schema: debugFixSchema,
          schemaName: 'CodeDebugFix',
          temperature: 0.1,
          timeoutMs: Math.min(context.remainingDurationMs, 20_000),
          signal: context.signal,
        });
        totalUsage = accumulateUsage(totalUsage, fixRes.usage);
        logEntry.diagnosis = `${fixRes.data.diagnosis} (${fixRes.data.changeSummary})`;
        currentCode = fixRes.data.fixedCode;

        // Re-validate fixed artifact before executing again
        const recheck = await this.validateArtifact(
          context,
          validatedFilename,
          draft.language,
          currentCode,
          `fix-${iter + 1}`,
        );
        if (!recheck.ok) {
          return {
            success: false,
            outputSummary: recheck.error,
            error: recheck.error,
            errorCode: recheck.errorCode,
            retryable: false,
            usage: totalUsage,
            toolName: 'code.validate_artifact',
          };
        }
        artifactExists = recheck.exists;
      } catch (err) {
        return {
          success: false,
          outputSummary: 'Debug iteration failed while fixing code.',
          error: err instanceof Error ? err.message : 'Debug fix LLM call failed.',
          errorCode: 'SANDBOX_EXECUTION_FAILED',
          retryable: false,
          output: {
            filename: validatedFilename,
            language: draft.language,
            verified: false,
            attempts: attemptLogs,
          },
          usage: totalUsage,
          toolName: 'sandbox.execute_code',
        };
      }
    }

    if (!verified) {
      return {
        success: false,
        outputSummary: `Code failed Docker verification after ${attemptLogs.length} attempt(s) (last exit code: ${lastExitCode}). Artifact was NOT saved.`,
        output: {
          filename: validatedFilename,
          language: draft.language,
          verified: false,
          exitCode: lastExitCode,
          stdout: lastStdout,
          stderr: lastStderr,
          attempts: attemptLogs,
        },
        error: lastStderr || `Sandbox exited with code ${lastExitCode}`,
        errorCode: 'SANDBOX_EXECUTION_FAILED',
        retryable: false,
        usage: totalUsage,
        toolName: 'sandbox.execute_code',
      };
    }

    // 4. Persist verified artifact (create new vs approval-gated overwrite)
    const persistToolId = artifactExists
      ? 'code.overwrite_artifact'
      : 'code.save_artifact';

    const persistInput = {
      filename: validatedFilename,
      language: draft.language,
      content: currentCode,
      lastExecutionId,
      verified: true,
    };

    try {
      const saveRecord = await context.toolExecutor.execute({
        toolId: persistToolId,
        input: persistInput,
        userId: context.userId,
        userRole: context.userRole,
        userScopes: context.userScopes,
        taskId: context.taskId,
        stepIndex: context.step.stepIndex,
        executionId:
          context.approval?.toolId === persistToolId &&
          context.approval.executionId
            ? context.approval.executionId
            : undefined,
        idempotencyKey: `${context.taskId}:step:${context.step.stepIndex}:attempt:${context.attempt}:persist`,
        timeoutMs: Math.min(context.remainingDurationMs, 10_000),
        signal: context.signal,
        approval:
          context.approval?.toolId === persistToolId ? context.approval : null,
        requireApprovalForMediumRisk: context.requireApprovalForMediumRisk,
        allowApprovalPause: context.allowApprovalPause,
      });

      if (saveRecord.status === 'awaiting_approval') {
        return buildApprovalPauseResult(saveRecord, totalUsage);
      }

      if (saveRecord.status !== 'completed') {
        return {
          success: false,
          outputSummary:
            saveRecord.outputSummary ?? `Failed to persist artifact via ${persistToolId}.`,
          error: saveRecord.error ?? `Artifact persistence ended with status ${saveRecord.status}.`,
          errorCode: saveRecord.errorCode ?? 'TOOL_EXECUTION_FAILED',
          retryable: false,
          usage: totalUsage,
          toolName: persistToolId,
        };
      }

      return {
        success: true,
        outputSummary: `Verified ${draft.language} artifact "${validatedFilename}" in Docker (exit 0) across ${attemptLogs.length} run(s) and saved via ${persistToolId}.`,
        output: {
          filename: validatedFilename,
          language: draft.language,
          explanation: draft.explanation,
          verified: true,
          executionId: lastExecutionId,
          exitCode: 0,
          stdout: lastStdout,
          stderr: lastStderr,
          debugIterations: attemptLogs.length - 1,
          attempts: attemptLogs,
          artifact: saveRecord.output,
        },
        usage: totalUsage,
        toolName: 'sandbox.execute_code',
      };
    } catch (err) {
      const toolErr = err instanceof ToolError ? err : null;
      const msg =
        err instanceof Error ? err.message : 'Artifact persistence failed.';
      return {
        success: false,
        outputSummary: msg,
        error: msg,
        errorCode: toolErr?.toolCode ?? 'TOOL_EXECUTION_FAILED',
        retryable: false,
        output: {
          filename: validatedFilename,
          language: draft.language,
          verified: true,
          executionId: lastExecutionId,
          stdout: lastStdout,
          stderr: lastStderr,
        },
        usage: totalUsage,
        toolName: persistToolId,
      };
    }
  }

  private async validateArtifact(
    context: AgentExecutionContext,
    filename: string,
    language: 'python' | 'javascript',
    content: string,
    tag: string,
  ): Promise<
    | { ok: true; filename: string; exists: boolean }
    | { ok: false; error: string; errorCode: string }
  > {
    try {
      const rec = await context.toolExecutor!.execute({
        toolId: 'code.validate_artifact',
        input: { filename, language, content },
        userId: context.userId,
        userRole: context.userRole,
        userScopes: context.userScopes,
        taskId: context.taskId,
        stepIndex: context.step.stepIndex,
        idempotencyKey: `${context.taskId}:step:${context.step.stepIndex}:attempt:${context.attempt}:validate:${tag}`,
        timeoutMs: Math.min(context.remainingDurationMs, 5_000),
        signal: context.signal,
      });

      if (rec.status !== 'completed') {
        return {
          ok: false,
          error: rec.error ?? 'Artifact validation failed.',
          errorCode: rec.errorCode ?? 'TOOL_INPUT_INVALID',
        };
      }

      const out = (rec.output ?? {}) as { filename?: string; exists?: boolean };
      return {
        ok: true,
        filename: out.filename ?? filename,
        exists: Boolean(out.exists),
      };
    } catch (err) {
      const toolErr = err instanceof ToolError ? err : null;
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Artifact validation failed.',
        errorCode: toolErr?.toolCode ?? 'TOOL_INPUT_INVALID',
      };
    }
  }
}
