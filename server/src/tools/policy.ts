import { createHash } from 'node:crypto';
import type {
  ToolDefinition,
  ToolExecutionRequest,
  VerifiedApprovalBinding,
} from './types.js';
import { ToolError } from './types.js';

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }

  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) {
      sorted[key] = canonicalize(record[key]);
    }
  }
  return sorted;
}

/**
 * Computes a deterministic SHA-256 hash over a canonicalized JSON payload.
 * Used to bind human approvals to the exact validated tool input.
 */
export function computeInputHash(input: unknown): string {
  const serialized = JSON.stringify(canonicalize(input)) ?? 'undefined';
  return createHash('sha256').update(serialized).digest('hex');
}

export interface ApprovalPolicyOptions {
  requireApprovalForMediumRisk?: boolean;
}

export function doesToolRequireApproval(
  tool: ToolDefinition,
  options?: ApprovalPolicyOptions,
): boolean {
  return (
    tool.riskLevel === 'high' ||
    (Boolean(options?.requireApprovalForMediumRisk) && tool.riskLevel === 'medium') ||
    tool.permissions.requiresApproval ||
    tool.permissions.destructive ||
    tool.permissions.allowExternal ||
    tool.permissions.productionImpact
  );
}

export function getApprovalReason(
  tool: ToolDefinition,
  options?: ApprovalPolicyOptions,
): string {
  const reasons: string[] = [];
  if (tool.permissions.destructive) reasons.push('destructive operation');
  if (tool.permissions.allowExternal) reasons.push('external communication/access');
  if (tool.permissions.productionImpact) reasons.push('production-impacting action');
  if (tool.riskLevel === 'high') reasons.push('high-risk classification');
  if (
    tool.riskLevel === 'medium' &&
    Boolean(options?.requireApprovalForMediumRisk)
  ) {
    reasons.push('user preference requires approval for medium-risk tools');
  }
  if (reasons.length === 0 && tool.permissions.requiresApproval) {
    reasons.push('tool policy requires explicit approval');
  }
  return `Approval required for tool "${tool.id}" (${reasons.join(', ')}).`;
}

export function checkToolPermissions(
  tool: ToolDefinition,
  request: ToolExecutionRequest,
): void {
  const userRole = request.userRole ?? 'user';

  if (!tool.permissions.allowedRoles.includes(userRole)) {
    throw new ToolError(
      `Role "${userRole}" is not permitted to execute tool "${tool.id}".`,
      {
        code: 'TOOL_PERMISSION_DENIED',
        statusCode: 403,
        retryable: false,
      },
    );
  }

  if (tool.permissions.scopes.length > 0) {
    // Fail closed: missing or non-array scopes must never silently bypass checks.
    if (!Array.isArray(request.userScopes)) {
      throw new ToolError(
        `Missing required permission scopes for tool "${tool.id}".`,
        {
          code: 'TOOL_PERMISSION_DENIED',
          statusCode: 403,
          retryable: false,
        },
      );
    }

    const scopeSet = new Set(request.userScopes);
    const missing = tool.permissions.scopes.filter((s) => !scopeSet.has(s));
    if (missing.length > 0) {
      throw new ToolError(
        `Missing required permission scope(s) for tool "${tool.id}": ${missing.join(', ')}.`,
        {
          code: 'TOOL_PERMISSION_DENIED',
          statusCode: 403,
          retryable: false,
        },
      );
    }
  }
}

export function verifyToolApproval(
  tool: ToolDefinition,
  request: ToolExecutionRequest,
  inputHash: string,
  executionId: string,
  nowMs: number = Date.now(),
): { satisfied: boolean; approvalId: string | null; reason?: string } {
  const policyOptions: ApprovalPolicyOptions = {
    requireApprovalForMediumRisk: request.requireApprovalForMediumRisk,
  };
  if (!doesToolRequireApproval(tool, policyOptions)) {
    return { satisfied: true, approvalId: null };
  }

  const approval: VerifiedApprovalBinding | null | undefined = request.approval;
  if (!approval) {
    return {
      satisfied: false,
      approvalId: null,
      reason: getApprovalReason(tool, policyOptions),
    };
  }

  if (approval.status === 'rejected') {
    throw new ToolError(
      approval.decisionNote
        ? `Tool "${tool.id}" approval was rejected: ${approval.decisionNote}`
        : `Tool "${tool.id}" approval was rejected.`,
      {
        code: 'TOOL_APPROVAL_INVALID',
        statusCode: 403,
        retryable: false,
      },
    );
  }

  if (approval.status === 'expired') {
    throw new ToolError(`Approval for tool "${tool.id}" has expired.`, {
      code: 'TOOL_APPROVAL_INVALID',
      statusCode: 409,
      retryable: false,
    });
  }

  if (approval.status !== 'approved') {
    return {
      satisfied: false,
      approvalId: approval.approvalId,
      reason: `Approval "${approval.approvalId}" is still ${approval.status}.`,
    };
  }

  if (approval.expiresAt) {
    const expiresAtMs =
      approval.expiresAt instanceof Date
        ? approval.expiresAt.getTime()
        : new Date(approval.expiresAt).getTime();
    if (Number.isFinite(expiresAtMs) && expiresAtMs < nowMs) {
      throw new ToolError(`Approval for tool "${tool.id}" has expired.`, {
        code: 'TOOL_APPROVAL_INVALID',
        statusCode: 409,
        retryable: false,
      });
    }
  }

  if (approval.userId !== request.userId) {
    throw new ToolError('Approval user mismatch.', {
      code: 'TOOL_APPROVAL_INVALID',
      statusCode: 403,
      retryable: false,
    });
  }

  if (approval.taskId !== request.taskId) {
    throw new ToolError('Approval task mismatch.', {
      code: 'TOOL_APPROVAL_INVALID',
      statusCode: 403,
      retryable: false,
    });
  }

  if (approval.stepIndex !== request.stepIndex) {
    throw new ToolError('Approval step mismatch.', {
      code: 'TOOL_APPROVAL_INVALID',
      statusCode: 403,
      retryable: false,
    });
  }

  if (approval.toolId !== tool.id) {
    throw new ToolError(
      `Approval tool mismatch (expected "${tool.id}", got "${approval.toolId}").`,
      {
        code: 'TOOL_APPROVAL_INVALID',
        statusCode: 403,
        retryable: false,
      },
    );
  }

  if (approval.executionId && approval.executionId !== executionId) {
    throw new ToolError('Approval execution ID mismatch.', {
      code: 'TOOL_APPROVAL_INVALID',
      statusCode: 403,
      retryable: false,
    });
  }

  if (approval.inputHash && approval.inputHash !== inputHash) {
    throw new ToolError(
      'Approved input hash does not match the current validated tool input.',
      {
        code: 'TOOL_APPROVAL_INVALID',
        statusCode: 403,
        retryable: false,
      },
    );
  }

  return { satisfied: true, approvalId: approval.approvalId };
}
