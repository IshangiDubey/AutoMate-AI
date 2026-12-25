import { Annotation } from '@langchain/langgraph';
import type { AgentApprovalRequest } from '../agents/types.js';
import type { AgentType, TaskStatus } from '../models/index.js';
import type {
  ApprovalDecision,
  IntentDetectionResult,
  PendingApproval,
  PlannedStep,
  StepObservation,
  TaskBudget,
  TaskUsage,
  VerificationResult,
} from './types.js';

/**
 * Typed LangGraph.js state definition for the AutoMate AI orchestrator.
 * Every transition updates explicit fields so state can be persisted to MongoDB,
 * inspected during verification, paused on approval interrupts, and resumed.
 */
export const OrchestratorStateAnnotation = Annotation.Root({
  taskId: Annotation<string>,
  userId: Annotation<string>,
  userRole: Annotation<'user' | 'admin'>,
  userScopes: Annotation<string[]>,
  requireApprovalForMediumRisk: Annotation<boolean>,
  defaultCurrency: Annotation<string>,
  conversationId: Annotation<string>,
  objective: Annotation<string>,
  preferredAgent: Annotation<AgentType>,
  budget: Annotation<TaskBudget>,
  usage: Annotation<TaskUsage>,
  startedAtMs: Annotation<number>,
  status: Annotation<TaskStatus>,
  intentResult: Annotation<IntentDetectionResult | null>,
  planSummary: Annotation<string | null>,
  plan: Annotation<PlannedStep[]>,
  currentStepIndex: Annotation<number | null>,
  stepAttempts: Annotation<Record<string, number>>,
  observations: Annotation<StepObservation[]>,
  pendingApproval: Annotation<PendingApproval | null>,
  pendingApprovalRequest: Annotation<AgentApprovalRequest | null>,
  approvalDecisions: Annotation<ApprovalDecision[]>,
  lastFailureDiagnosis: Annotation<string | null>,
  lastError: Annotation<string | null>,
  lastErrorCode: Annotation<string | null>,
  lastErrorRetryable: Annotation<boolean>,
  verification: Annotation<VerificationResult | null>,
  finalAnswer: Annotation<string | null>,
  error: Annotation<string | null>,
  iterationCount: Annotation<number>,
  maxGraphIterations: Annotation<number>,
  nextRoute: Annotation<string>,
});

export type OrchestratorGraphState = typeof OrchestratorStateAnnotation.State;
export type OrchestratorGraphUpdate = typeof OrchestratorStateAnnotation.Update;
