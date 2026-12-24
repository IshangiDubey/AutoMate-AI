import { SPECIALIST_AGENT_NAMES, type SpecialistAgentName } from '../agents/types.js';
import type { LLMProvider, LLMUsageMetadata } from '../llm/types.js';
import type { AgentType } from '../models/index.js';
import { intentDetectionSchema, type IntentDetectionResult } from './types.js';

const SENSITIVE_ACTION_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'destructive_delete', regex: /\b(delete|remove|drop|wipe|purge|destroy|truncate)\b/i },
  { label: 'external_send', regex: /\b(send email|email|post to|tweet|publish|broadcast|notify)\b/i },
  { label: 'financial_action', regex: /\b(transfer|pay|purchase|buy|charge|withdraw|wire)\b/i },
  { label: 'deployment_or_prod', regex: /\b(deploy|production|release|push to main|force push)\b/i },
  { label: 'overwrite_data', regex: /\b(overwrite|replace all|reset database|migrate)\b/i },
];

export function detectRiskKeywords(text: string): string[] {
  const matches: string[] = [];
  for (const pattern of SENSITIVE_ACTION_PATTERNS) {
    if (pattern.regex.test(text)) {
      matches.push(pattern.label);
    }
  }
  return matches;
}

export interface DetectIntentInput {
  objective: string;
  preferredAgent?: AgentType;
  timeoutMs?: number;
}

export async function detectIntentAndRoute(
  input: DetectIntentInput,
  llmProvider: LLMProvider,
): Promise<{ result: IntentDetectionResult; usage: LLMUsageMetadata }> {
  const validPreferred =
    input.preferredAgent && input.preferredAgent !== 'Auto'
      ? (input.preferredAgent as SpecialistAgentName)
      : undefined;

  const systemPrompt = [
    'You are the Intent Detection and Agent Router for AutoMate AI.',
    `Available specialised agents: ${SPECIALIST_AGENT_NAMES.join(', ')}.`,
    'Analyze the user objective and return JSON with:',
    '- intent: concise snake_case or short phrase describing user intent',
    '- primaryAgent: best primary specialist agent from the available list',
    '- selectedAgents: ordered non-empty array of agents needed (1 to 5)',
    '- confidence: number between 0 and 1',
    '- reasoning: brief explanation of routing choice',
    '- riskFlags: array of sensitive/irreversible risk labels (empty if none)',
    validPreferred
      ? `The user explicitly selected "${validPreferred}" as the preferred agent; prefer it unless clearly impossible.`
      : 'Choose agents strictly based on the objective.',
  ].join('\n');

  const response = await llmProvider.generateStructured({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `Objective:\n${input.objective}` },
    ],
    schema: intentDetectionSchema,
    schemaName: 'IntentDetectionResult',
    schemaDescription: 'Intent classification, agent routing, and risk flags.',
    temperature: 0.1,
    timeoutMs: input.timeoutMs,
  });

  const primaryAgent = validPreferred ?? response.data.primaryAgent;
  const dedupedAgents = Array.from(
    new Set<SpecialistAgentName>([primaryAgent, ...response.data.selectedAgents]),
  );

  const keywordRisks = detectRiskKeywords(input.objective);
  const mergedRisks = Array.from(
    new Set([...response.data.riskFlags, ...keywordRisks]),
  );

  return {
    result: {
      ...response.data,
      primaryAgent,
      selectedAgents: dedupedAgents,
      riskFlags: mergedRisks,
    },
    usage: response.usage,
  };
}
