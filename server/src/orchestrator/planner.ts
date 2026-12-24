import { SPECIALIST_AGENT_NAMES } from '../agents/types.js';
import type { LLMProvider, LLMUsageMetadata } from '../llm/types.js';
import { detectRiskKeywords } from './intentRouter.js';
import {
  plannerOutputSchema,
  type IntentDetectionResult,
  type PlannedStep,
  type TaskBudget,
  type TaskPlanResult,
} from './types.js';

export interface CreatePlanInput {
  objective: string;
  intentResult: IntentDetectionResult;
  budget: TaskBudget;
  availableRegisteredAgents: string[];
  timeoutMs?: number;
}

export async function createTaskPlan(
  input: CreatePlanInput,
  llmProvider: LLMProvider,
): Promise<{ plan: TaskPlanResult; usage: LLMUsageMetadata }> {
  const systemPrompt = [
    'You are the Task Planner for AutoMate AI.',
    `Decompose the user objective into 1 to ${input.budget.maxSteps} sequential, concrete, verifiable steps.`,
    `Allowed agent values: ${SPECIALIST_AGENT_NAMES.join(', ')}.`,
    `Preferred routed agents: ${input.intentResult.selectedAgents.join(', ')}.`,
    input.availableRegisteredAgents.length > 0
      ? `Currently registered executable agents: ${input.availableRegisteredAgents.join(', ')}.`
      : 'Note: Specialist agent modules will execute steps via the registry.',
    'Mark requiresApproval=true and riskLevel="high" for ANY sensitive, external, destructive, financial, or irreversible action.',
    'Never plan direct execution of arbitrary generated code on the main host server; code execution must specify an isolated sandbox tool.',
    'Every step must include clear acceptanceCriteria so the verifier can check completion.',
  ].join('\n');

  const userPrompt = [
    `Objective: ${input.objective}`,
    `Detected intent: ${input.intentResult.intent}`,
    `Detected risk flags: ${input.intentResult.riskFlags.join(', ') || 'none'}`,
    `Maximum steps allowed: ${input.budget.maxSteps}`,
  ].join('\n');

  const response = await llmProvider.generateStructured({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    schema: plannerOutputSchema,
    schemaName: 'TaskPlanResult',
    schemaDescription: 'Ordered step-by-step execution plan bounded by maxSteps.',
    temperature: 0.2,
    timeoutMs: input.timeoutMs,
  });

  const boundedSteps = response.data.steps.slice(0, input.budget.maxSteps);

  const normalizedSteps: PlannedStep[] = boundedSteps.map((raw, index) => {
    const stepText = `${raw.title} ${raw.description} ${raw.toolName ?? ''}`;
    const detectedRisks = detectRiskKeywords(stepText);
    const mustApprove =
      raw.requiresApproval ||
      raw.riskLevel === 'high' ||
      detectedRisks.length > 0;

    return {
      stepIndex: index,
      title: raw.title,
      description: raw.description,
      agent: raw.agent,
      toolName: raw.toolName ?? null,
      requiresApproval: mustApprove,
      riskLevel: mustApprove && raw.riskLevel === 'low' ? 'high' : raw.riskLevel,
      approvalReason: mustApprove
        ? raw.approvalReason ??
          (detectedRisks.length > 0
            ? `Sensitive action detected (${detectedRisks.join(', ')}).`
            : 'Explicit human approval required before proceeding.')
        : null,
      acceptanceCriteria: raw.acceptanceCriteria,
      status: 'pending',
    };
  });

  return {
    plan: {
      summary: response.data.summary,
      steps: normalizedSteps,
    },
    usage: response.usage,
  };
}
