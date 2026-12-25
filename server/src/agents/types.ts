import type { LLMProvider, LLMUsageMetadata } from '../llm/types.js';
import type {
  PlannedStep,
  RiskLevel,
  StepObservation,
} from '../orchestrator/types.js';
import type { ToolExecutionEngine } from '../tools/executionEngine.js';
import type {
  ToolExecutionRecord,
  VerifiedApprovalBinding,
} from '../tools/types.js';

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
  requireApprovalForMediumRisk?: boolean;
  /** User's preferred ISO 4217 currency code (defaults to 'INR' when omitted). */
  defaultCurrency?: string;
  allowApprovalPause?: boolean;
}

export interface AgentApprovalRequest {
  toolId: string;
  executionId: string;
  inputHash: string;
  riskLevel: RiskLevel;
  summary: string;
  payload?: Record<string, unknown>;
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
  approvalRequest?: AgentApprovalRequest;
}

export function buildApprovalPauseResult(
  record: ToolExecutionRecord,
  usage?: LLMUsageMetadata,
): AgentStepResult {
  const summary =
    record.error ?? `Approval required for tool "${record.toolId}".`;
  return {
    success: false,
    outputSummary: summary,
    error: summary,
    errorCode: 'TOOL_APPROVAL_REQUIRED',
    retryable: false,
    usage,
    toolName: record.toolId,
    approvalRequest: {
      toolId: record.toolId,
      executionId: record.executionId,
      inputHash: record.inputHash,
      riskLevel: record.riskLevel,
      summary,
      payload: {
        sanitizedInput: record.sanitizedInput,
        inputHash: record.inputHash,
        executionId: record.executionId,
      },
    },
  };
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
