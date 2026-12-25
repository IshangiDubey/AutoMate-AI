import { z } from 'zod';
import type { ToolDefinition } from '../../types.js';
import type { SearchProvider } from './searchProvider.js';

export const webSearchInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(2, 'Search query must be at least 2 characters')
    .max(300, 'Search query must be at most 300 characters'),
  maxResults: z.number().int().min(1).max(10).default(5),
});

export type WebSearchInput = z.output<typeof webSearchInputSchema>;

export function createWebSearchTool(
  searchProvider: SearchProvider,
): ToolDefinition<typeof webSearchInputSchema> {
  return {
    id: 'research.web_search',
    name: 'Web Search',
    description:
      'Queries the configured external web search provider and returns source URLs and snippets. Fails honestly if SEARCH_PROVIDER=none.',
    inputSchema: webSearchInputSchema,
    riskLevel: 'medium',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['research:read'],
      requiresApproval: true,
      requiresSandbox: false,
      allowExternal: true,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 15_000,
    async execute(input, context) {
      const response = await searchProvider.search({
        query: input.query,
        maxResults: input.maxResults,
        signal: context.signal,
      });

      return {
        success: true,
        outputSummary: `Retrieved ${response.results.length} result(s) for "${input.query}" via ${response.provider}.`,
        output: {
          provider: response.provider,
          query: response.query,
          results: response.results,
        },
        exitCode: 0,
      };
    },
  };
}
