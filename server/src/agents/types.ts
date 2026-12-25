import type { LLMProvider, LLMUsageMetadata } from '../llm/types.js';
import type {
  PlannedStep,
  RiskLevel,
  StepObservation,
} from '../orchestrator/types.js';
import type { ToolExecutionEngine } from '../tools/executionEngine.js';
import type { VerifiedApprovalBinding } from '../tools/types.js';

export const SPECIALIST_AGENT_NAMES = [
  'Development',
  'Research',
  'Documents',
  'DataAnalysis',
  'Productivity',
  'Finance',
] as const;

export type SpecialistAgentName = (typeof SPECIALIST_AGENT_NAMES)[number];

export interface AgentCapabilities {
  name: SpecialistAgentName;
  description: string;
  supportedRiskLevels: RiskLevel[];
  requiresSandbox?: boolean;
}

export interface AgentExecutionContext {
  taskId: string;
  userId: string;
  userRole: 'user' | 'admin';
  userScopes: string[];
  objective: string;
  step: PlannedStep;
  attempt: number;
  previousObservations: StepObservation[];
  llmProvider: LLMProvider;
  signal?: AbortSignal;
  remainingDurationMs: number;
  lastFailureDiagnosis?: string | null;
  toolExecutor?: ToolExecutionEngine;
  approval?: VerifiedApprovalBinding | null;
}

export interface AgentStepResult {
  success: boolean;
  outputSummary: string;
  output?: Record<string, unknown>;
  error?: string;
  errorCode?: string;
  retryable?: boolean;
  usage?: LLMUsageMetadata;
  toolName?: string | null;
}

/**
 * Contract implemented by each specialised agent (to be added in Milestone 6).
 * Agents receive the provider-agnostic `LLMProvider` interface rather than a
 * specific vendor client such as GeminiProvider.
 */
export interface SpecialistAgent {
  readonly name: SpecialistAgentName;
  getCapabilities(): AgentCapabilities;
  executeStep(context: AgentExecutionContext): Promise<AgentStepResult>;
}
