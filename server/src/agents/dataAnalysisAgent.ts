import { z } from 'zod';
import { accumulateUsage, createUnavailableUsage } from '../llm/usage.js';
import type { DatasetFormat } from '../models/index.js';
import { DEFAULT_MAX_INPUT_FILE_BYTES } from '../tools/sandbox/dockerRunner.js';
import { PYTHON_DATA_ANALYSIS_SCRIPT } from '../tools/builtin/data/pythonAnalysisScript.js';
import { ToolError } from '../tools/types.js';
import {
  buildApprovalPauseResult,
  type AgentCapabilities,
  type AgentExecutionContext,
  type AgentStepResult,
  type SpecialistAgent,
} from './types.js';

const narrativeSchema = z.object({
  summary: z.string().trim().min(1).max(3000),
  keyInsights: z.array(z.string().trim().min(1).max(500)).min(1).max(10),
  answer: z.string().trim().min(1).max(3000),
  caveats: z.array(z.string().trim().min(1).max(400)).max(6).default([]),
});

interface StepDatasetInput {
  datasetId?: string;
  name?: string;
  format?: DatasetFormat;
  content?: string;
  persist?: boolean;
  question?: string;
}

/**
 * Specialised Data Analysis Agent (`DataAnalysis`).
 *
 * - Parses and validates CSV, JSON, and TXT datasets via `ToolExecutionEngine`.
 * - Performs ALL numerical statistics, distributions, linear trends, Pearson
 *   correlations, and IQR/Z-score anomaly detection using deterministic Python
 *   executed strictly inside the isolated Docker sandbox (`sandbox.execute_code`).
 * - Passes untrusted dataset payloads via stdin (never interpolated into code).
 * - Uses `LLMProvider` ONLY to narrate verified Python outputs — never to invent math.
 */
export class DataAnalysisAgent implements SpecialistAgent {
  public readonly name = 'DataAnalysis' as const;

  getCapabilities(): AgentCapabilities {
    return {
      name: this.name,
      description:
        'Parses CSV, JSON, and TXT datasets, computes descriptive statistics, distributions, trends, correlations, and anomalies inside the isolated Docker Python sandbox, and returns chart-ready JSON with grounded narrative insights.',
      supportedRiskLevels: ['low', 'medium', 'high'],
      requiresSandbox: true,
    };
  }

  async executeStep(context: AgentExecutionContext): Promise<AgentStepResult> {
    if (!context.toolExecutor) {
      return {
        success: false,
        outputSummary: 'Tool execution engine is unavailable for DataAnalysisAgent.',
        error: 'DataAnalysisAgent requires ToolExecutionEngine to parse and analyze datasets.',
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: false,
      };
    }

    const input = (context.step.toolInput ?? {}) as StepDatasetInput;
    let totalUsage = createUnavailableUsage();

    // 1. Load uploaded dataset OR parse inline dataset via ToolExecutionEngine
    let datasetPayload: {
      datasetId: string | null;
      name: string;
      format: DatasetFormat;
      rowCount: number;
      columns: string[];
      columnTypes: Record<string, string>;
      warnings: string[];
      rows: Array<Record<string, unknown>>;
      lines: string[];
    };

    try {
      if (input.datasetId) {
        const loadRecord = await context.toolExecutor.execute({
          toolId: 'data.query_uploaded',
          input: {
            datasetId: input.datasetId,
            includeRows: true,
            maxPreviewRows: 5,
          },
          userId: context.userId,
          userRole: context.userRole,
          userScopes: context.userScopes,
          taskId: context.taskId,
          stepIndex: context.step.stepIndex,
          idempotencyKey: `${context.taskId}:step:${context.step.stepIndex}:attempt:${context.attempt}:query`,
          timeoutMs: Math.min(context.remainingDurationMs, 10_000),
          signal: context.signal,
        });

        if (loadRecord.status !== 'completed') {
          return {
            success: false,
            outputSummary: loadRecord.outputSummary ?? 'Failed to load dataset.',
            error: loadRecord.error ?? 'Failed to load uploaded dataset.',
            errorCode: loadRecord.errorCode ?? 'TOOL_EXECUTION_FAILED',
            retryable: false,
            toolName: 'data.query_uploaded',
          };
        }

        const out = (loadRecord.output ?? {}) as Record<string, unknown>;
        datasetPayload = {
          datasetId: (out.datasetId as string) ?? input.datasetId,
          name: String(out.name ?? 'dataset'),
          format: out.format as DatasetFormat,
          rowCount: Number(out.rowCount ?? 0),
          columns: Array.isArray(out.columns) ? out.columns.map(String) : [],
          columnTypes: (out.columnTypes ?? {}) as Record<string, string>,
          warnings: Array.isArray(out.warnings) ? out.warnings.map(String) : [],
          rows: Array.isArray(out.rows)
            ? (out.rows as Array<Record<string, unknown>>)
            : [],
          lines: Array.isArray(out.lines) ? out.lines.map(String) : [],
        };
      } else if (input.content && input.format) {
        const parseRecord = await context.toolExecutor.execute({
          toolId: 'data.parse_dataset',
          input: {
            name: input.name ?? 'dataset',
            format: input.format,
            content: input.content,
            persist: Boolean(input.persist),
          },
          userId: context.userId,
          userRole: context.userRole,
          userScopes: context.userScopes,
          taskId: context.taskId,
          stepIndex: context.step.stepIndex,
          idempotencyKey: `${context.taskId}:step:${context.step.stepIndex}:attempt:${context.attempt}:parse`,
          timeoutMs: Math.min(context.remainingDurationMs, 10_000),
          signal: context.signal,
        });

        if (parseRecord.status !== 'completed') {
          return {
            success: false,
            outputSummary: parseRecord.outputSummary ?? 'Failed to parse dataset.',
            error: parseRecord.error ?? 'Dataset parsing failed.',
            errorCode: parseRecord.errorCode ?? 'TOOL_INPUT_INVALID',
            retryable: false,
            toolName: 'data.parse_dataset',
          };
        }

        const out = (parseRecord.output ?? {}) as Record<string, unknown>;
        datasetPayload = {
          datasetId: (out.datasetId as string | null) ?? null,
          name: String(out.name ?? 'dataset'),
          format: out.format as DatasetFormat,
          rowCount: Number(out.rowCount ?? 0),
          columns: Array.isArray(out.columns) ? out.columns.map(String) : [],
          columnTypes: (out.columnTypes ?? {}) as Record<string, string>,
          warnings: Array.isArray(out.warnings) ? out.warnings.map(String) : [],
          rows: Array.isArray(out.rows)
            ? (out.rows as Array<Record<string, unknown>>)
            : [],
          lines: Array.isArray(out.lines) ? out.lines.map(String) : [],
        };
      } else {
        return {
          success: false,
          outputSummary: 'No dataset provided for analysis.',
          error:
            'Provide either datasetId (for an uploaded dataset) or { name, format, content } in step.toolInput.',
          errorCode: 'TOOL_INPUT_INVALID',
          retryable: false,
          toolName: 'data.parse_dataset',
        };
      }
    } catch (err) {
      const toolErr = err instanceof ToolError ? err : null;
      return {
        success: false,
        outputSummary: err instanceof Error ? err.message : 'Dataset preparation failed.',
        error: err instanceof Error ? err.message : 'Dataset preparation failed.',
        errorCode: toolErr?.toolCode ?? 'TOOL_EXECUTION_FAILED',
        retryable: false,
        toolName: input.datasetId ? 'data.query_uploaded' : 'data.parse_dataset',
      };
    }

    // 2. Execute deterministic Python analysis in isolated Docker sandbox
    // using a read-only ephemeral input file (`/sandbox/input.json`) so datasets
    // larger than 64 KB are handled securely without stdin truncation.
    const serializedPayload = JSON.stringify({
      format: datasetPayload.format,
      columns: datasetPayload.columns,
      rows: datasetPayload.rows,
      lines: datasetPayload.lines,
    });

    const payloadBytes = Buffer.byteLength(serializedPayload, 'utf8');
    if (payloadBytes > DEFAULT_MAX_INPUT_FILE_BYTES) {
      return {
        success: false,
        outputSummary: `Serialized dataset exceeds sandbox input file limit (${payloadBytes} > ${DEFAULT_MAX_INPUT_FILE_BYTES} bytes).`,
        error: `Serialized dataset payload (${payloadBytes} bytes) exceeds the ${DEFAULT_MAX_INPUT_FILE_BYTES}-byte sandbox input file limit.`,
        errorCode: 'TOOL_INPUT_INVALID',
        retryable: false,
        toolName: 'sandbox.execute_code',
      };
    }

    let analysisJson: Record<string, unknown>;
    let sandboxExecutionId: string;

    try {
      const sandboxRecord = await context.toolExecutor.execute({
        toolId: 'sandbox.execute_code',
        input: {
          language: 'python',
          code: PYTHON_DATA_ANALYSIS_SCRIPT,
          inputFileContent: serializedPayload,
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
        idempotencyKey: `${context.taskId}:step:${context.step.stepIndex}:attempt:${context.attempt}:analyze`,
        timeoutMs: Math.min(context.remainingDurationMs, 20_000),
        signal: context.signal,
        approval:
          context.approval?.toolId === 'sandbox.execute_code'
            ? context.approval
            : null,
        requireApprovalForMediumRisk: context.requireApprovalForMediumRisk,
        allowApprovalPause: context.allowApprovalPause,
      });

      if (sandboxRecord.status === 'awaiting_approval') {
        return buildApprovalPauseResult(sandboxRecord, totalUsage);
      }

      sandboxExecutionId = sandboxRecord.executionId;

      if (sandboxRecord.status !== 'completed' || sandboxRecord.exitCode !== 0) {
        return {
          success: false,
          outputSummary:
            sandboxRecord.outputSummary ?? 'Docker Python analysis failed.',
          error:
            sandboxRecord.error ??
            `Sandbox analysis ended with status "${sandboxRecord.status}".`,
          errorCode: sandboxRecord.errorCode ?? 'SANDBOX_EXECUTION_FAILED',
          retryable: sandboxRecord.retryable,
          usage: totalUsage,
          toolName: 'sandbox.execute_code',
        };
      }

      const stdout = String(
        ((sandboxRecord.output ?? {}) as { stdout?: string }).stdout ?? '',
      ).trim();

      analysisJson = JSON.parse(stdout) as Record<string, unknown>;
    } catch (err) {
      const toolErr = err instanceof ToolError ? err : null;
      return {
        success: false,
        outputSummary: err instanceof Error ? err.message : 'Python analysis failed.',
        error: err instanceof Error ? err.message : 'Python analysis failed.',
        errorCode: toolErr?.toolCode ?? 'SANDBOX_EXECUTION_FAILED',
        retryable: toolErr?.retryable ?? false,
        usage: totalUsage,
        toolName: 'sandbox.execute_code',
      };
    }

    // 3. Generate grounded narrative summary STRICTLY from verified Python output
    const question = input.question ?? context.objective;
    let narrative: z.output<typeof narrativeSchema>;

    try {
      const narRes = await context.llmProvider.generateStructured({
        messages: [
          {
            role: 'system',
            content: [
              'You are a Data Analysis Narrator.',
              'Explain ONLY the exact numbers computed by Python in the provided JSON.',
              'NEVER invent, recalculate, round differently, or guess any statistical value.',
              'If the user asks a question the computed JSON cannot answer, state that clearly in caveats.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: JSON.stringify({
              question,
              datasetName: datasetPayload.name,
              format: datasetPayload.format,
              warnings: datasetPayload.warnings,
              computedAnalysis: analysisJson,
            }),
          },
        ],
        schema: narrativeSchema,
        schemaName: 'DataAnalysisNarrative',
        temperature: 0.1,
        timeoutMs: Math.min(context.remainingDurationMs, 20_000),
        signal: context.signal,
      });
      totalUsage = accumulateUsage(totalUsage, narRes.usage);
      narrative = narRes.data;
    } catch (err) {
      return {
        success: false,
        outputSummary: 'Numerical analysis succeeded, but narrative synthesis failed.',
        error: err instanceof Error ? err.message : 'Narrative generation failed.',
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: true,
        output: {
          datasetId: datasetPayload.datasetId,
          datasetName: datasetPayload.name,
          executionId: sandboxExecutionId,
          computedAnalysis: analysisJson,
        },
        usage: totalUsage,
        toolName: 'sandbox.execute_code',
      };
    }

    return {
      success: true,
      outputSummary: `Analyzed ${datasetPayload.format.toUpperCase()} dataset "${datasetPayload.name}" (${datasetPayload.rowCount} row(s)) in isolated Python Docker sandbox.`,
      output: {
        datasetId: datasetPayload.datasetId,
        datasetName: datasetPayload.name,
        format: datasetPayload.format,
        rowCount: datasetPayload.rowCount,
        columns: datasetPayload.columns,
        columnTypes: datasetPayload.columnTypes,
        warnings: datasetPayload.warnings,
        executionId: sandboxExecutionId,
        computedAnalysis: analysisJson,
        narrative,
      },
      usage: totalUsage,
      toolName: 'sandbox.execute_code',
    };
  }
}
