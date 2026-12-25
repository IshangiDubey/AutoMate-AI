import { z } from 'zod';
import { DATASET_FORMATS } from '../../../models/index.js';
import { ToolError, type ToolDefinition } from '../../types.js';
import { parseAndValidateDataset } from './datasetParser.js';
import type { DatasetRepository } from './datasetRepository.js';

export const parseDatasetInputSchema = z.object({
  name: z.string().min(1).max(120),
  format: z.enum(DATASET_FORMATS),
  content: z.string().min(1),
  persist: z.boolean().default(false),
});

export const queryUploadedInputSchema = z.object({
  datasetId: z
    .string()
    .regex(/^[a-f\d]{24}$/i, 'Invalid dataset ID format'),
  includeRows: z.boolean().default(true),
  maxPreviewRows: z.number().int().min(1).max(20).default(5),
});

export const deleteDatasetInputSchema = z.object({
  datasetId: z
    .string()
    .regex(/^[a-f\d]{24}$/i, 'Invalid dataset ID format'),
});

export interface DataToolsOptions {
  repository: DatasetRepository;
  maxBytes: number;
  maxRows: number;
}

export function createParseDatasetTool(
  options: DataToolsOptions,
): ToolDefinition<typeof parseDatasetInputSchema> {
  return {
    id: 'data.parse_dataset',
    name: 'Parse & Validate Dataset',
    description:
      'Parses and validates CSV, JSON, or TXT datasets with size/row limits, type inference, missing-value detection, and optional user-scoped persistence.',
    inputSchema: parseDatasetInputSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['data:write'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const parsed = parseAndValidateDataset({
        name: input.name,
        format: input.format,
        content: input.content,
        maxBytes: options.maxBytes,
        maxRows: options.maxRows,
      });

      let savedId: string | null = null;
      if (input.persist) {
        const saved = await options.repository.create({
          userId: context.userId,
          name: parsed.name,
          format: parsed.format,
          sizeBytes: parsed.sizeBytes,
          contentHash: parsed.contentHash,
          rowCount: parsed.rowCount,
          columns: parsed.columns,
          columnTypes: parsed.columnTypes,
          warnings: parsed.warnings,
          content: input.content,
        });
        savedId = saved.id;
      }

      return {
        success: true,
        outputSummary: `Parsed ${parsed.format.toUpperCase()} dataset "${parsed.name}" (${parsed.rowCount} row(s), ${parsed.columns.length} column(s))${savedId ? ` and saved as ${savedId}` : ''}.`,
        output: {
          datasetId: savedId,
          name: parsed.name,
          format: parsed.format,
          sizeBytes: parsed.sizeBytes,
          contentHash: parsed.contentHash,
          rowCount: parsed.rowCount,
          columns: parsed.columns,
          columnTypes: parsed.columnTypes,
          warnings: parsed.warnings,
          previewRows: parsed.previewRows,
          rows: parsed.rows,
          lines: parsed.lines,
        },
        exitCode: 0,
      };
    },
  };
}

export function createQueryUploadedDatasetTool(
  options: DataToolsOptions,
): ToolDefinition<typeof queryUploadedInputSchema> {
  return {
    id: 'data.query_uploaded',
    name: 'Query Uploaded Dataset',
    description:
      'Loads and parses a user-scoped uploaded dataset by ID for inspection and Python sandbox analysis.',
    inputSchema: queryUploadedInputSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['data:read'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const record = await options.repository.findById(
        context.userId,
        input.datasetId,
      );

      if (!record) {
        throw new ToolError('Dataset not found.', {
          code: 'TOOL_EXECUTION_FAILED',
          statusCode: 404,
          retryable: false,
        });
      }

      const parsed = parseAndValidateDataset({
        name: record.name,
        format: record.format,
        content: record.content,
        maxBytes: options.maxBytes,
        maxRows: options.maxRows,
        previewLimit: input.maxPreviewRows,
      });

      return {
        success: true,
        outputSummary: `Loaded dataset "${record.name}" (${parsed.rowCount} row(s), ${parsed.columns.length} column(s)).`,
        output: {
          datasetId: record.id,
          name: record.name,
          format: record.format,
          sizeBytes: record.sizeBytes,
          contentHash: record.contentHash,
          rowCount: parsed.rowCount,
          columns: parsed.columns,
          columnTypes: parsed.columnTypes,
          warnings: parsed.warnings,
          previewRows: parsed.previewRows,
          ...(input.includeRows ? { rows: parsed.rows, lines: parsed.lines } : {}),
        },
        exitCode: 0,
      };
    },
  };
}

export function createDeleteDatasetTool(
  options: DataToolsOptions,
): ToolDefinition<typeof deleteDatasetInputSchema> {
  return {
    id: 'data.delete_dataset',
    name: 'Delete Dataset',
    description:
      'Permanently deletes a user-scoped dataset from MongoDB. Requires explicit human approval.',
    inputSchema: deleteDatasetInputSchema,
    riskLevel: 'high',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['data:write'],
      requiresApproval: true,
      requiresSandbox: false,
      allowExternal: false,
      destructive: true,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const deleted = await options.repository.deleteById(
        context.userId,
        input.datasetId,
      );

      if (!deleted) {
        throw new ToolError('Dataset not found.', {
          code: 'TOOL_EXECUTION_FAILED',
          statusCode: 404,
          retryable: false,
        });
      }

      return {
        success: true,
        outputSummary: `Deleted dataset "${input.datasetId}".`,
        output: { datasetId: input.datasetId, deleted: true },
        exitCode: 0,
      };
    },
  };
}
