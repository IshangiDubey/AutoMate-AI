import { z } from 'zod';
import { ARTIFACT_LANGUAGES } from '../../../models/index.js';
import { ToolError, type ToolDefinition } from '../../types.js';
import type { ProjectArtifactRepository } from './artifactRepository.js';
import {
  computeArtifactHash,
  validateArtifactSize,
  validateSafeFilename,
} from './artifactValidator.js';

export const validateArtifactInputSchema = z.object({
  filename: z.string().min(1).max(200),
  language: z.enum(ARTIFACT_LANGUAGES),
  content: z.string().min(1),
});

export const saveArtifactInputSchema = z.object({
  filename: z.string().min(1).max(200),
  language: z.enum(ARTIFACT_LANGUAGES),
  content: z.string().min(1),
  conversationId: z
    .string()
    .regex(/^[a-f\d]{24}$/i, 'Invalid conversation ID format')
    .nullable()
    .optional(),
  lastExecutionId: z.string().max(120).nullable().optional(),
  verified: z.boolean().default(false),
});

export interface CodingToolsOptions {
  repository: ProjectArtifactRepository;
  maxBytes: number;
}

export function createValidateArtifactTool(
  options: CodingToolsOptions,
): ToolDefinition<typeof validateArtifactInputSchema> {
  return {
    id: 'code.validate_artifact',
    name: 'Validate Code Artifact',
    description:
      'Validates an artifact filename (traversal/unsafe names), language, UTF-8 byte size, content hash, and whether an artifact with that name already exists.',
    inputSchema: validateArtifactInputSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['artifacts:read'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 5_000,
    async execute(input, context) {
      const filename = validateSafeFilename(input.filename);
      const sizeBytes = validateArtifactSize(input.content, options.maxBytes);
      const contentHash = computeArtifactHash(input.content);
      const existing = await options.repository.findByFilename(
        context.userId,
        filename,
      );

      return {
        success: true,
        outputSummary: existing
          ? `Artifact "${filename}" is valid (${sizeBytes} bytes) and already exists (v${existing.version}). Overwrite requires approval.`
          : `Artifact "${filename}" is valid (${sizeBytes} bytes) and ready to save.`,
        output: {
          filename,
          language: input.language,
          sizeBytes,
          contentHash,
          exists: Boolean(existing),
          existingVersion: existing?.version ?? null,
          existingArtifactId: existing?.id ?? null,
        },
        exitCode: 0,
      };
    },
  };
}

export function createSaveArtifactTool(
  options: CodingToolsOptions,
): ToolDefinition<typeof saveArtifactInputSchema> {
  return {
    id: 'code.save_artifact',
    name: 'Save New Code Artifact',
    description:
      'Persists a new user-scoped code artifact in MongoDB. Refuses to overwrite an existing artifact.',
    inputSchema: saveArtifactInputSchema,
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['artifacts:write'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const filename = validateSafeFilename(input.filename);
      const sizeBytes = validateArtifactSize(input.content, options.maxBytes);
      const contentHash = computeArtifactHash(input.content);

      const existing = await options.repository.findByFilename(
        context.userId,
        filename,
      );
      if (existing) {
        throw new ToolError(
          `Artifact "${filename}" already exists (v${existing.version}). Use code.overwrite_artifact with explicit human approval to replace it.`,
          {
            code: 'TOOL_APPROVAL_REQUIRED',
            statusCode: 409,
            retryable: false,
            details: { existingArtifactId: existing.id, existingVersion: existing.version },
          },
        );
      }

      const saved = await options.repository.createNew({
        userId: context.userId,
        taskId: context.taskId,
        conversationId: input.conversationId ?? null,
        filename,
        language: input.language,
        content: input.content,
        sizeBytes,
        contentHash,
        lastExecutionId: input.lastExecutionId ?? null,
        verified: input.verified,
      });

      return {
        success: true,
        outputSummary: `Saved new artifact "${saved.filename}" (v${saved.version}, ${saved.sizeBytes} bytes, verified=${saved.verified}).`,
        output: {
          id: saved.id,
          filename: saved.filename,
          language: saved.language,
          sizeBytes: saved.sizeBytes,
          contentHash: saved.contentHash,
          version: saved.version,
          verified: saved.verified,
          lastExecutionId: saved.lastExecutionId,
        },
        exitCode: 0,
      };
    },
  };
}

export function createOverwriteArtifactTool(
  options: CodingToolsOptions,
): ToolDefinition<typeof saveArtifactInputSchema> {
  return {
    id: 'code.overwrite_artifact',
    name: 'Overwrite Existing Code Artifact',
    description:
      'Overwrites an existing user-scoped code artifact in MongoDB (increments version). Requires explicit human approval.',
    inputSchema: saveArtifactInputSchema,
    riskLevel: 'high',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['artifacts:write'],
      requiresApproval: true,
      requiresSandbox: false,
      allowExternal: false,
      destructive: true,
      productionImpact: false,
    },
    timeoutMs: 10_000,
    async execute(input, context) {
      const filename = validateSafeFilename(input.filename);
      const sizeBytes = validateArtifactSize(input.content, options.maxBytes);
      const contentHash = computeArtifactHash(input.content);

      const updated = await options.repository.overwriteExisting({
        userId: context.userId,
        taskId: context.taskId,
        conversationId: input.conversationId ?? null,
        filename,
        language: input.language,
        content: input.content,
        sizeBytes,
        contentHash,
        lastExecutionId: input.lastExecutionId ?? null,
        verified: input.verified,
      });

      if (!updated) {
        throw new ToolError(
          `Artifact "${filename}" does not exist to overwrite.`,
          {
            code: 'TOOL_EXECUTION_FAILED',
            statusCode: 404,
            retryable: false,
          },
        );
      }

      return {
        success: true,
        outputSummary: `Overwrote artifact "${updated.filename}" (v${updated.version}, ${updated.sizeBytes} bytes, verified=${updated.verified}).`,
        output: {
          id: updated.id,
          filename: updated.filename,
          language: updated.language,
          sizeBytes: updated.sizeBytes,
          contentHash: updated.contentHash,
          version: updated.version,
          verified: updated.verified,
          lastExecutionId: updated.lastExecutionId,
        },
        exitCode: 0,
      };
    },
  };
}
