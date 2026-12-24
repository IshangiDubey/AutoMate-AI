import type { LLMProvider, LLMUsageMetadata } from '../llm/types.js';
import { createUnavailableUsage } from '../llm/usage.js';
import {
  verificationOutputSchema,
  type ApprovalDecision,
  type PlannedStep,
  type StepObservation,
  type VerificationCheck,
  type VerificationResult,
} from './types.js';

export interface VerifyOutcomeInput {
  objective: string;
  plan: PlannedStep[];
  observations: StepObservation[];
  approvalDecisions: ApprovalDecision[];
  timeoutMs?: number;
}

export interface VerifyOutcomeOutput {
  result: VerificationResult;
  finalAnswer: string | null;
  usage: LLMUsageMetadata;
}

/**
 * Runs deterministic completion/safety checks first, then (only if they pass)
 * asks the provider-agnostic LLMProvider to verify acceptance criteria.
 *
 * Guarantees the orchestrator never claims completion when steps failed,
 * were skipped unexpectedly, or lacked step-level human approval.
 */
export async function verifyTaskOutcome(
  input: VerifyOutcomeInput,
  llmProvider?: LLMProvider,
): Promise<VerifyOutcomeOutput> {
  const checks: VerificationCheck[] = [];

  const incompleteSteps = input.plan.filter((s) => s.status !== 'completed');
  checks.push({
    name: 'all_steps_completed',
    passed: input.plan.length > 0 && incompleteSteps.length === 0,
    detail:
      input.plan.length === 0
        ? 'No plan steps were produced.'
        : incompleteSteps.length === 0
          ? `All ${input.plan.length} planned step(s) completed.`
          : `${incompleteSteps.length} step(s) not completed: ${incompleteSteps.map((s) => `#${s.stepIndex} (${s.status})`).join(', ')}.`,
  });

  const completedObservations = input.observations.filter(
    (o) => o.status === 'completed',
  );
  checks.push({
    name: 'has_completed_observations',
    passed: completedObservations.length > 0,
    detail:
      completedObservations.length > 0
        ? `${completedObservations.length} completed step observation(s) recorded.`
        : 'No completed execution observations were recorded.',
  });

  const approvedStepIndices = new Set(
    input.approvalDecisions
      .filter((d) => d.decision === 'approved')
      .map((d) => d.stepIndex),
  );
  const rejectedStepIndices = new Set(
    input.approvalDecisions
      .filter((d) => d.decision === 'rejected')
      .map((d) => d.stepIndex),
  );

  const missingApprovals = input.plan.filter(
    (s) =>
      s.requiresApproval &&
      (!approvedStepIndices.has(s.stepIndex) ||
        rejectedStepIndices.has(s.stepIndex)),
  );

  checks.push({
    name: 'approvals_satisfied',
    passed: missingApprovals.length === 0,
    detail:
      missingApprovals.length === 0
        ? 'All required human approvals were granted.'
        : `Missing valid approval for step(s): ${missingApprovals.map((s) => `#${s.stepIndex}`).join(', ')}.`,
  });

  const deterministicPassed = checks.every((c) => c.passed);

  if (!deterministicPassed) {
    return {
      result: {
        passed: false,
        summary: 'Verification failed deterministic execution or safety checks.',
        checks,
      },
      finalAnswer: null,
      usage: createUnavailableUsage(),
    };
  }

  const fallbackFinalAnswer = completedObservations
    .map((o) => `**${o.title}** (${o.agent}): ${o.outputSummary}`)
    .join('\n\n');

  if (!llmProvider) {
    return {
      result: {
        passed: true,
        summary: 'All deterministic verification checks passed.',
        checks,
      },
      finalAnswer: fallbackFinalAnswer,
      usage: createUnavailableUsage(),
    };
  }

  const systemPrompt = [
    'You are the Verification Agent for AutoMate AI.',
    'Review the user objective, planned acceptance criteria, and actual execution observations.',
    'Set passed=true ONLY if the observations genuinely satisfy the objective and acceptance criteria.',
    'Do not fabricate results that are not present in the observations.',
    'Provide a concise, grounded finalAnswer summarizing verified outputs.',
  ].join('\n');

  const userPrompt = JSON.stringify(
    {
      objective: input.objective,
      plan: input.plan.map((s) => ({
        stepIndex: s.stepIndex,
        title: s.title,
        agent: s.agent,
        acceptanceCriteria: s.acceptanceCriteria,
        status: s.status,
      })),
      observations: completedObservations.map((o) => ({
        stepIndex: o.stepIndex,
        title: o.title,
        agent: o.agent,
        outputSummary: o.outputSummary,
        output: o.output,
      })),
    },
    null,
    2,
  );

  const response = await llmProvider.generateStructured({
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    schema: verificationOutputSchema,
    schemaName: 'VerificationResult',
    schemaDescription:
      'Verification verdict, checks, summary, and grounded final answer.',
    temperature: 0.1,
    timeoutMs: input.timeoutMs,
  });

  return {
    result: {
      passed: response.data.passed,
      summary: response.data.summary,
      checks: [...checks, ...response.data.checks],
    },
    finalAnswer: response.data.passed ? response.data.finalAnswer : null,
    usage: response.usage,
  };
}
