import {
  ToolError,
  type ToolDefinition,
  type ToolPublicMetadata,
} from './types.js';

const TOOL_ID_PATTERN = /^[a-z][a-z0-9._-]{1,99}$/;

/**
 * Centralized, extensible registry for AutoMate AI tools.
 * Enforces unique tool IDs, Zod input schemas, and duplicate prevention.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register<TSchema extends import('zod').ZodTypeAny, TOutput>(
    definition: ToolDefinition<TSchema, TOutput>,
  ): void {
    if (!definition.id || !TOOL_ID_PATTERN.test(definition.id)) {
      throw new ToolError(
        `Invalid tool ID "${definition.id}". Use lowercase alphanumeric characters, dots, underscores, or hyphens.`,
        {
          code: 'TOOL_INVALID_DEFINITION',
          statusCode: 400,
          retryable: false,
        },
      );
    }

    if (!definition.name?.trim() || !definition.description?.trim()) {
      throw new ToolError(
        `Tool "${definition.id}" must define non-empty name and description.`,
        {
          code: 'TOOL_INVALID_DEFINITION',
          statusCode: 400,
          retryable: false,
        },
      );
    }

    if (!definition.inputSchema || typeof definition.inputSchema.safeParse !== 'function') {
      throw new ToolError(
        `Tool "${definition.id}" must provide a valid Zod inputSchema.`,
        {
          code: 'TOOL_INVALID_DEFINITION',
          statusCode: 400,
          retryable: false,
        },
      );
    }

    if (!Number.isFinite(definition.timeoutMs) || definition.timeoutMs < 100) {
      throw new ToolError(
        `Tool "${definition.id}" must define a valid timeoutMs >= 100.`,
        {
          code: 'TOOL_INVALID_DEFINITION',
          statusCode: 400,
          retryable: false,
        },
      );
    }

    if (this.tools.has(definition.id)) {
      throw new ToolError(`Tool "${definition.id}" is already registered.`, {
        code: 'DUPLICATE_TOOL',
        statusCode: 409,
        retryable: false,
      });
    }

    this.tools.set(definition.id, definition as unknown as ToolDefinition);
  }

  has(toolId: string): boolean {
    return this.tools.has(toolId);
  }

  get(toolId: string): ToolDefinition | undefined {
    return this.tools.get(toolId);
  }

  getOrThrow(toolId: string): ToolDefinition {
    const tool = this.tools.get(toolId);
    if (!tool) {
      throw new ToolError(`Tool "${toolId}" is not registered.`, {
        code: 'TOOL_NOT_REGISTERED',
        statusCode: 404,
        retryable: false,
      });
    }
    return tool;
  }

  listIds(): string[] {
    return Array.from(this.tools.keys());
  }

  listMetadata(): ToolPublicMetadata[] {
    return Array.from(this.tools.values()).map((tool) => ({
      id: tool.id,
      name: tool.name,
      description: tool.description,
      riskLevel: tool.riskLevel,
      permissions: {
        ...tool.permissions,
        allowedRoles: [...tool.permissions.allowedRoles],
        scopes: [...tool.permissions.scopes],
      },
      timeoutMs: tool.timeoutMs,
    }));
  }
}
