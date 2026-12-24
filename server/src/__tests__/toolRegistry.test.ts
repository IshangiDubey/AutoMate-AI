import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ToolRegistry } from '../tools/registry.js';
import { ToolError, type ToolDefinition } from '../tools/types.js';

function makeTool(overrides?: Partial<ToolDefinition>): ToolDefinition {
  return {
    id: 'test.echo',
    name: 'Echo Tool',
    description: 'Echoes validated input back.',
    inputSchema: z.object({ message: z.string().min(1) }),
    riskLevel: 'low',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['tools:read'],
      requiresApproval: false,
      requiresSandbox: false,
      allowExternal: false,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 5000,
    async execute(input) {
      return {
        success: true,
        outputSummary: String((input as { message: string }).message),
        output: input as Record<string, unknown>,
      };
    },
    ...overrides,
  };
}

describe('ToolRegistry', () => {
  it('registers valid tools, checks lookup, and returns public metadata without handlers', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool());

    expect(registry.has('test.echo')).toBe(true);
    expect(registry.has('test.missing')).toBe(false);
    expect(registry.listIds()).toEqual(['test.echo']);

    const meta = registry.listMetadata();
    expect(meta).toHaveLength(1);
    expect(meta[0].id).toBe('test.echo');
    expect('execute' in meta[0]).toBe(false);
    expect('inputSchema' in meta[0]).toBe(false);
  });

  it('rejects duplicate tool IDs with DUPLICATE_TOOL error', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool());

    try {
      registry.register(makeTool());
      expect.fail('Expected DUPLICATE_TOOL error');
    } catch (err) {
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).toolCode).toBe('DUPLICATE_TOOL');
      expect((err as ToolError).statusCode).toBe(409);
    }
  });

  it('throws structured TOOL_NOT_REGISTERED error for unknown tools', () => {
    const registry = new ToolRegistry();
    try {
      registry.getOrThrow('unknown.tool');
      expect.fail('Expected TOOL_NOT_REGISTERED error');
    } catch (err) {
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).toolCode).toBe('TOOL_NOT_REGISTERED');
      expect((err as ToolError).statusCode).toBe(404);
      expect((err as ToolError).retryable).toBe(false);
    }
  });

  it('rejects invalid tool IDs, missing metadata, invalid schema, and bad timeout', () => {
    const registry = new ToolRegistry();
    expect(() => registry.register(makeTool({ id: 'BAD ID!' }))).toThrowError(
      ToolError,
    );
    expect(() => registry.register(makeTool({ name: '   ' }))).toThrowError(
      ToolError,
    );
    expect(() =>
      registry.register(
        makeTool({
          id: 'test.bad_schema',
          inputSchema: {} as z.ZodTypeAny,
        }),
      ),
    ).toThrowError(ToolError);
    expect(() =>
      registry.register(makeTool({ id: 'test.bad_timeout', timeoutMs: 10 })),
    ).toThrowError(ToolError);
  });
});
