import { z } from 'zod';
import { accumulateUsage, createUnavailableUsage } from '../llm/usage.js';
import type { SearchResultItem } from '../tools/builtin/research/searchProvider.js';
import { ToolError } from '../tools/types.js';
import {
  buildApprovalPauseResult,
  type AgentCapabilities,
  type AgentExecutionContext,
  type AgentStepResult,
  type SpecialistAgent,
} from './types.js';

const queryPlanSchema = z.object({
  queries: z.array(z.string().trim().min(2).max(300)).min(1).max(5),
});

const synthesisSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  keyFindings: z.array(z.string().trim().min(1).max(600)).min(1).max(12),
  citedUrls: z.array(z.string().trim().url()).max(20).default([]),
  gaps: z.array(z.string().trim().min(1).max(400)).max(8).default([]),
});

export interface ResearchAgentOptions {
  maxQueries?: number;
  maxResultsPerQuery?: number;
}

/**
 * Specialised Research Agent.
 *
 * - Uses only the provider-agnostic `LLMProvider` interface.
 * - Executes all external lookups strictly through `ToolExecutionEngine`
 *   (enforcing Zod validation, `research:read` scope, HITL approval, audit logging).
 * - Never fabricates search results when `SEARCH_PROVIDER=none` or lookup fails.
 * - Strips any citation URL not present in retrieved tool outputs.
 */
export class ResearchAgent implements SpecialistAgent {
  public readonly name = 'Research' as const;
  private readonly maxQueries: number;
  private readonly maxResultsPerQuery: number;

  constructor(options: ResearchAgentOptions = {}) {
    this.maxQueries = Math.min(5, Math.max(1, options.maxQueries ?? 3));
    this.maxResultsPerQuery = Math.min(
      10,
      Math.max(1, options.maxResultsPerQuery ?? 5),
    );
  }

  getCapabilities(): AgentCapabilities {
    return {
      name: this.name,
      description:
        'Decomposes research questions, queries the configured external search provider via ToolExecutionEngine, and synthesizes citation-backed reports without fabricating unverified sources.',
      supportedRiskLevels: ['low', 'medium'],
      requiresSandbox: false,
    };
  }

  async executeStep(context: AgentExecutionContext): Promise<AgentStepResult> {
    if (!context.toolExecutor) {
      return {
        success: false,
        outputSummary: 'Tool execution engine is unavailable for ResearchAgent.',
        error: 'ResearchAgent requires ToolExecutionEngine to execute research tools.',
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: false,
      };
    }

    let totalUsage = createUnavailableUsage();

    // 1. Decompose step into focused search queries
    let queries: string[];
    try {
      const planRes = await context.llmProvider.generateStructured({
        messages: [
          {
            role: 'system',
            content: [
              `Decompose the research step into 1 to ${this.maxQueries} focused, concrete web search queries.`,
              'Keep each query concise and factual.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: JSON.stringify({
              objective: context.objective,
              stepTitle: context.step.title,
              stepDescription: context.step.description,
              previousDiagnosis: context.lastFailureDiagnosis ?? null,
            }),
          },
        ],
        schema: queryPlanSchema,
        schemaName: 'ResearchQueryPlan',
        temperature: 0.1,
        timeoutMs: Math.min(context.remainingDurationMs, 20_000),
        signal: context.signal,
      });
      totalUsage = accumulateUsage(totalUsage, planRes.usage);
      queries = planRes.data.queries.slice(0, this.maxQueries);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to generate search queries.';
      return {
        success: false,
        outputSummary: 'Research query decomposition failed.',
        error: msg,
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: true,
        usage: totalUsage,
      };
    }

    // 2. Execute each query strictly via ToolExecutionEngine
    const retrievedSources: SearchResultItem[] = [];
    const seenUrls = new Set<string>();

    for (let i = 0; i < queries.length; i++) {
      const query = queries[i];
      const idempotencyKey = `${context.taskId}:step:${context.step.stepIndex}:attempt:${context.attempt}:search:${i}`;

      try {
        const record = await context.toolExecutor.execute({
          toolId: 'research.web_search',
          input: {
            query,
            maxResults: this.maxResultsPerQuery,
          },
          userId: context.userId,
          userRole: context.userRole,
          userScopes: context.userScopes,
          taskId: context.taskId,
          stepIndex: context.step.stepIndex,
          executionId:
            i === 0 &&
            context.approval?.toolId === 'research.web_search' &&
            context.approval.executionId
              ? context.approval.executionId
              : undefined,
          idempotencyKey,
          timeoutMs: Math.min(context.remainingDurationMs, 15_000),
          signal: context.signal,
          approval:
            context.approval?.toolId === 'research.web_search'
              ? context.approval
              : null,
          requireApprovalForMediumRisk: context.requireApprovalForMediumRisk,
          allowApprovalPause: context.allowApprovalPause,
        });

        if (record.status === 'awaiting_approval') {
          return buildApprovalPauseResult(record, totalUsage);
        }

        if (record.status !== 'completed') {
          return {
            success: false,
            outputSummary:
              record.outputSummary ?? `Search query "${query}" did not complete.`,
            error:
              record.error ??
              `Tool "research.web_search" finished with status "${record.status}".`,
            errorCode: record.errorCode ?? 'TOOL_EXECUTION_FAILED',
            retryable: record.retryable,
            usage: totalUsage,
            toolName: 'research.web_search',
          };
        }

        const out = record.output as { results?: SearchResultItem[] } | null;
        for (const item of out?.results ?? []) {
          if (item?.url && !seenUrls.has(item.url)) {
            seenUrls.add(item.url);
            retrievedSources.push(item);
          }
        }
      } catch (err) {
        const toolErr = err instanceof ToolError ? err : null;
        const message =
          err instanceof Error
            ? err.message
            : 'Research web search tool failed.';

        // Fail honestly — never fabricate research findings.
        return {
          success: false,
          outputSummary: message,
          error: message,
          errorCode: toolErr?.toolCode ?? 'TOOL_EXECUTION_FAILED',
          retryable: toolErr?.retryable ?? false,
          usage: totalUsage,
          toolName: 'research.web_search',
        };
      }
    }

    if (retrievedSources.length === 0) {
      return {
        success: false,
        outputSummary: 'Search returned no verifiable sources.',
        error:
          'No web search results were returned for the planned queries. Refusing to fabricate unverified findings.',
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: false,
        usage: totalUsage,
        toolName: 'research.web_search',
      };
    }

    // 3. Synthesize citation-backed findings strictly from retrieved sources
    try {
      const synthesis = await context.llmProvider.generateStructured({
        messages: [
          {
            role: 'system',
            content: [
              'You are a careful Research Synthesis Agent.',
              'Synthesize findings STRICTLY from the provided retrieved sources.',
              'Cite ONLY URLs that appear verbatim in the sources list.',
              'List open questions or missing evidence in gaps.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: JSON.stringify({
              objective: context.objective,
              stepTitle: context.step.title,
              queries,
              sources: retrievedSources,
            }),
          },
        ],
        schema: synthesisSchema,
        schemaName: 'ResearchSynthesis',
        temperature: 0.1,
        timeoutMs: Math.min(context.remainingDurationMs, 25_000),
        signal: context.signal,
      });
      totalUsage = accumulateUsage(totalUsage, synthesis.usage);

      // Verify citations strictly against retrieved URLs
      const verifiedCitations: string[] = [];
      const unverifiedCitationsRemoved: string[] = [];

      for (const url of synthesis.data.citedUrls) {
        if (seenUrls.has(url)) {
          verifiedCitations.push(url);
        } else {
          unverifiedCitationsRemoved.push(url);
        }
      }

      return {
        success: true,
        outputSummary: `Synthesized ${synthesis.data.keyFindings.length} finding(s) from ${retrievedSources.length} retrieved source(s).`,
        output: {
          queries,
          sources: retrievedSources,
          summary: synthesis.data.summary,
          keyFindings: synthesis.data.keyFindings,
          citedUrls: verifiedCitations,
          unverifiedCitationsRemoved,
          gaps: synthesis.data.gaps,
        },
        usage: totalUsage,
        toolName: 'research.web_search',
      };
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Research synthesis failed.';
      return {
        success: false,
        outputSummary: 'Failed to synthesize retrieved research sources.',
        error: msg,
        errorCode: 'TOOL_EXECUTION_FAILED',
        retryable: true,
        usage: totalUsage,
        toolName: 'research.web_search',
      };
    }
  }
}
