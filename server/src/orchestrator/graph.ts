import {
  END,
  MemorySaver,
  START,
  StateGraph,
  interrupt,
  type BaseCheckpointSaver,
} from '@langchain/langgraph';
import type { AgentRegistry } from '../agents/registry.js';
import type { LLMProvider } from '../llm/types.js';
import type { ToolExecutionEngine } from '../tools/executionEngine.js';
import {
  computeInputHash,
  doesToolRequireApproval,
  getApprovalReason,
} from '../tools/policy.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { VerifiedApprovalBinding } from '../tools/types.js';
import { logger } from '../utils/logger.js';
import {
  canRetryStep,
  checkBudget,
  computeRemainingDurationMs,
  recordLlmUsage,
} from './budget.js';
import { detectIntentAndRoute } from './intentRouter.js';
import { createTaskPlan } from './planner.js';
import {
  OrchestratorStateAnnotation,
  type OrchestratorGraphState,
} from './state.js';
import {
  diagnosisOutputSchema,
  type ApprovalDecision,
  type OrchestratorEventSink,
  type PlannedStep,
  type StepObservation,
  type TaskPersistenceAdapter,
} from './types.js';
import { verifyTaskOutcome } from './verifier.js';

export interface OrchestratorGraphDeps {
  llmProvider: LLMProvider;
  agentRegistry: AgentRegistry;
  persistence: TaskPersistenceAdapter;
  toolRegistry?: ToolRegistry;
  toolExecutionEngine?: ToolExecutionEngine;
  eventSink?: OrchestratorEventSink | null;
  checkpointer?: BaseCheckpointSaver;
  approvalTtlMs?: number;
  verifyWithLlm?: boolean;
  /** Provides an AbortSignal for cancelling active graph, tool, and sandbox execution. */
  getTaskSignal?: (taskId: string) => AbortSignal | undefined;
}

function withUpdatedDuration(state: OrchestratorGraphState) {
  return {
    ...state.usage,
    durationMs: Math.max(0, Date.now() - state.startedAtMs),
  };
}

function hasApprovalForStep(
  decisions: ApprovalDecision[],
  stepIndex: number,
): ApprovalDecision | undefined {
  return [...decisions].reverse().find((d) => d.stepIndex === stepIndex);
}

function updateStepInPlan(
  plan: PlannedStep[],
  stepIndex: number,
  status: PlannedStep['status'],
): PlannedStep[] {
  return plan.map((step) =>
    step.stepIndex === stepIndex ? { ...step, status } : step,
  );
}

/**
 * Builds and compiles the AutoMate AI LangGraph.js orchestration graph:
 *
 *   START -> detect_intent -> create_plan -> select_next_step
 *     -> (done)      -> verify_outcome -> finalize -> END
 *     -> (approval)  -> request_approval -> approval_gate (interrupt)
 *                         -> (approved) -> execute_step
 *                         -> (rejected) -> fail_task -> END
 *     -> (run step)  -> execute_step -> observe_result
 *                         -> (ok)       -> select_next_step
 *                         -> (retry)    -> diagnose_and_retry -> select_next_step
 *                         -> (terminal) -> fail_task -> END
 *     -> (budget/err)-> fail_task -> END
 */
export function buildOrchestratorGraph(deps: OrchestratorGraphDeps) {
  const {
    llmProvider,
    agentRegistry,
    persistence,
    toolRegistry,
    toolExecutionEngine,
    eventSink,
    checkpointer = new MemorySaver(),
    approvalTtlMs = 30 * 60 * 1000,
    verifyWithLlm = true,
    getTaskSignal,
  } = deps;

  const isTaskAborted = (state: OrchestratorGraphState): boolean =>
    state.status === 'cancelled' ||
    Boolean(getTaskSignal?.(state.taskId)?.aborted);

  const cancelledUpdate = () => ({
    status: 'cancelled' as const,
    error: 'Cancelled by user.',
    pendingApproval: null,
    pendingApprovalRequest: null,
    nextRoute: 'fail_task',
  });

  const getStepExecutionId = (
    taskId: string,
    stepIndex: number,
    attempt: number,
  ) => `${taskId}-step-${stepIndex}-attempt-${attempt}`;

  const getStepIdempotencyKey = (
    taskId: string,
    stepIndex: number,
    attempt: number,
  ) => `${taskId}:step:${stepIndex}:attempt:${attempt}`;

  const resolveToolInput = (step: PlannedStep): unknown =>
    step.toolInput ?? { description: step.description, title: step.title };

  const checkIterationGuard = (state: OrchestratorGraphState): string | null => {
    if (state.iterationCount >= state.maxGraphIterations) {
      return `Graph loop guard triggered (${state.iterationCount} >= ${state.maxGraphIterations} iterations).`;
    }
    return null;
  };

  const graph = new StateGraph(OrchestratorStateAnnotation)
    .addNode('detect_intent', async (state) => {
      if (isTaskAborted(state)) return cancelledUpdate();
      const budgetCheck = checkBudget(state.budget, state.usage, state.startedAtMs);
      if (!budgetCheck.withinBudget) {
        return {
          status: 'failed' as const,
          error: budgetCheck.reason ?? 'Execution budget exceeded before intent detection.',
          iterationCount: state.iterationCount + 1,
          nextRoute: 'fail_task',
        };
      }

      await persistence.updateTaskState(state.taskId, state.userId, {
        status: 'planning',
      });

      try {
        const remainingMs = computeRemainingDurationMs(
          state.budget,
          state.startedAtMs,
        );
        const { result, usage } = await detectIntentAndRoute(
          {
            objective: state.objective,
            preferredAgent: state.preferredAgent,
            timeoutMs: Math.min(remainingMs, 30_000),
          },
          llmProvider,
        );

        const nextUsage = {
          ...recordLlmUsage(state.usage, usage),
          durationMs: Math.max(0, Date.now() - state.startedAtMs),
        };

        await persistence.updateTaskState(state.taskId, state.userId, {
          status: 'planning',
          intent: result.intent,
          selectedAgents: result.selectedAgents,
          usage: nextUsage,
        });

        return {
          status: 'planning' as const,
          intentResult: result,
          usage: nextUsage,
          iterationCount: state.iterationCount + 1,
          nextRoute: 'create_plan',
        };
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Intent detection failed.';
        return {
          status: 'failed' as const,
          error: message,
          usage: withUpdatedDuration(state),
          iterationCount: state.iterationCount + 1,
          nextRoute: 'fail_task',
        };
      }
    })

    .addNode('create_plan', async (state) => {
      if (isTaskAborted(state)) return cancelledUpdate();
      const loopErr = checkIterationGuard(state);
      if (loopErr) {
        return {
          status: 'failed' as const,
          error: loopErr,
          nextRoute: 'fail_task',
        };
      }

      const budgetCheck = checkBudget(state.budget, state.usage, state.startedAtMs);
      if (!budgetCheck.withinBudget) {
        return {
          status: 'failed' as const,
          error: budgetCheck.reason ?? 'Execution budget exceeded before planning.',
          iterationCount: state.iterationCount + 1,
          nextRoute: 'fail_task',
        };
      }

      if (!state.intentResult) {
        return {
          status: 'failed' as const,
          error: 'Missing intent detection result prior to planning.',
          iterationCount: state.iterationCount + 1,
          nextRoute: 'fail_task',
        };
      }

      try {
        const remainingMs = computeRemainingDurationMs(
          state.budget,
          state.startedAtMs,
        );
        const { plan, usage } = await createTaskPlan(
          {
            objective: state.objective,
            intentResult: state.intentResult,
            budget: state.budget,
            availableRegisteredAgents: agentRegistry.listRegisteredNames(),
            timeoutMs: Math.min(remainingMs, 30_000),
          },
          llmProvider,
        );

        const nextUsage = {
          ...recordLlmUsage(state.usage, usage),
          durationMs: Math.max(0, Date.now() - state.startedAtMs),
        };

        const selectedAgents = Array.from(
          new Set(plan.steps.map((s) => s.agent)),
        );

        await persistence.updateTaskState(state.taskId, state.userId, {
          status: 'running',
          selectedAgents,
          plan: plan.steps,
          usage: nextUsage,
        });

        for (const step of plan.steps) {
          await persistence.upsertExecutionStep(state.taskId, state.userId, {
            stepIndex: step.stepIndex,
            agent: step.agent,
            title: step.title,
            toolName: step.toolName,
            status: 'pending',
            input: {
              description: step.description,
              acceptanceCriteria: step.acceptanceCriteria,
              requiresApproval: step.requiresApproval,
            },
            attempts: 0,
          });
        }

        eventSink?.emitTaskPlan(state.userId, {
          taskId: state.taskId,
          intent: state.intentResult.intent,
          selectedAgents,
          plan: plan.steps.map((s) => ({
            stepIndex: s.stepIndex,
            title: s.title,
            agent: s.agent,
            toolName: s.toolName,
            requiresApproval: s.requiresApproval,
            status: s.status,
          })),
        });

        return {
          status: 'running' as const,
          planSummary: plan.summary,
          plan: plan.steps,
          usage: nextUsage,
          iterationCount: state.iterationCount + 1,
          nextRoute: 'select_next_step',
        };
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Task planning failed.';
        return {
          status: 'failed' as const,
          error: message,
          usage: withUpdatedDuration(state),
          iterationCount: state.iterationCount + 1,
          nextRoute: 'fail_task',
        };
      }
    })

    .addNode('select_next_step', async (state) => {
      if (isTaskAborted(state)) return cancelledUpdate();
      const loopErr = checkIterationGuard(state);
      if (loopErr) {
        return {
          status: 'failed' as const,
          error: loopErr,
          nextRoute: 'fail_task',
        };
      }

      const nextStep = state.plan.find((s) => s.status === 'pending');

      if (!nextStep) {
        return {
          currentStepIndex: null,
          status: 'verifying' as const,
          iterationCount: state.iterationCount + 1,
          nextRoute: 'verify_outcome',
        };
      }

      const budgetCheck = checkBudget(state.budget, state.usage, state.startedAtMs);
      if (!budgetCheck.withinBudget) {
        return {
          status: 'failed' as const,
          error: budgetCheck.reason ?? 'Execution budget exceeded.',
          currentStepIndex: nextStep.stepIndex,
          usage: withUpdatedDuration(state),
          iterationCount: state.iterationCount + 1,
          nextRoute: 'fail_task',
        };
      }

      const registeredTool = nextStep.toolName
        ? toolRegistry?.get(nextStep.toolName)
        : undefined;
      const approvalPolicy = {
        requireApprovalForMediumRisk: state.requireApprovalForMediumRisk,
      };
      const toolRequiresApproval = registeredTool
        ? doesToolRequireApproval(registeredTool, approvalPolicy)
        : false;
      const hasSpecialistAgent = agentRegistry.has(nextStep.agent);
      const agentWillResolveConcreteTool =
        Boolean(toolExecutionEngine) &&
        hasSpecialistAgent &&
        !nextStep.toolName;

      // Pause upfront when:
      //  - a registered tool requires approval, OR
      //  - the planner flagged requiresApproval and we are NOT delegating an unresolved
      //    tool step to a ToolExecutionEngine-backed specialist agent (which resolves the
      //    exact toolId + canonical inputHash inside execute_step and bounces to
      //    request_approval via allowApprovalPause before any execution occurs).
      if (toolRequiresApproval || (nextStep.requiresApproval && !agentWillResolveConcreteTool)) {
        const existingDecision = hasApprovalForStep(
          state.approvalDecisions,
          nextStep.stepIndex,
        );

        if (existingDecision?.decision === 'rejected') {
          return {
            status: 'failed' as const,
            error: `Step "${nextStep.title}" was rejected by the user.`,
            currentStepIndex: nextStep.stepIndex,
            iterationCount: state.iterationCount + 1,
            nextRoute: 'fail_task',
          };
        }

        if (!existingDecision) {
          return {
            currentStepIndex: nextStep.stepIndex,
            iterationCount: state.iterationCount + 1,
            nextRoute: 'request_approval',
          };
        }
      }

      return {
        currentStepIndex: nextStep.stepIndex,
        iterationCount: state.iterationCount + 1,
        nextRoute: 'execute_step',
      };
    })

    /**
     * Separate node before `interrupt()` so the MongoDB ApprovalRequest record
     * and Socket.IO `approval:requested` event are created exactly once (never
     * duplicated when LangGraph replays the interrupted node on resume).
     */
    .addNode('request_approval', async (state) => {
      if (isTaskAborted(state)) return cancelledUpdate();
      const step = state.plan.find((s) => s.stepIndex === state.currentStepIndex);
      if (!step) {
        return {
          status: 'failed' as const,
          error: 'Could not locate step requiring approval.',
          pendingApprovalRequest: null,
          nextRoute: 'fail_task',
        };
      }

      const agentReq = state.pendingApprovalRequest;
      const registeredTool = agentReq?.toolId
        ? toolRegistry?.get(agentReq.toolId)
        : step.toolName
          ? toolRegistry?.get(step.toolName)
          : undefined;
      const nextAttempt = (state.stepAttempts[String(step.stepIndex)] ?? 0) + 1;
      const boundExecutionId = agentReq?.executionId
        ? agentReq.executionId
        : registeredTool
          ? getStepExecutionId(state.taskId, step.stepIndex, nextAttempt)
          : null;

      let boundInputHash: string | null = agentReq?.inputHash ?? null;
      if (!boundInputHash && registeredTool) {
        const candidateInput = resolveToolInput(step);
        const parsed = registeredTool.inputSchema.safeParse(candidateInput);
        boundInputHash = computeInputHash(
          parsed.success ? parsed.data : candidateInput,
        );
      }

      const approvalPolicy = {
        requireApprovalForMediumRisk: state.requireApprovalForMediumRisk,
      };
      const approvalSummary =
        agentReq?.summary ??
        step.approvalReason ??
        (registeredTool && doesToolRequireApproval(registeredTool, approvalPolicy)
          ? getApprovalReason(registeredTool, approvalPolicy)
          : `Approve sensitive action for step "${step.title}" (${step.agent}).`);

      const resolvedToolId = agentReq?.toolId ?? registeredTool?.id ?? step.toolName ?? null;
      const resolvedRiskLevel =
        agentReq?.riskLevel ??
        (registeredTool?.riskLevel === 'high' ? 'high' : step.riskLevel);

      const expiresAt = new Date(Date.now() + approvalTtlMs);
      const pendingApproval = await persistence.createApprovalRequest(
        state.taskId,
        state.userId,
        {
          stepIndex: step.stepIndex,
          toolId: resolvedToolId,
          executionId: boundExecutionId,
          inputHash: boundInputHash,
          actionType: resolvedToolId ?? `${step.agent}:sensitive_action`,
          riskLevel: resolvedRiskLevel,
          summary: approvalSummary,
          payload: agentReq?.payload ?? {
            title: step.title,
            description: step.description,
            agent: step.agent,
            toolName: resolvedToolId,
            executionId: boundExecutionId,
            inputHash: boundInputHash,
          },
          expiresAt,
        },
      );

      const updatedPlan = updateStepInPlan(
        state.plan,
        step.stepIndex,
        'awaiting_approval',
      );

      await persistence.updateTaskState(state.taskId, state.userId, {
        status: 'awaiting_approval',
        plan: updatedPlan,
        usage: withUpdatedDuration(state),
      });

      await persistence.upsertExecutionStep(state.taskId, state.userId, {
        stepIndex: step.stepIndex,
        agent: step.agent,
        title: step.title,
        toolName: step.toolName,
        status: 'awaiting_approval',
        attempts: state.stepAttempts[String(step.stepIndex)] ?? 0,
      });

      eventSink?.emitApprovalRequested(state.userId, {
        taskId: state.taskId,
        approvalId: pendingApproval.approvalId,
        stepIndex: pendingApproval.stepIndex,
        actionType: pendingApproval.actionType,
        riskLevel: pendingApproval.riskLevel,
        summary: pendingApproval.summary,
        expiresAt: pendingApproval.expiresAt,
      });

      return {
        status: 'awaiting_approval' as const,
        plan: updatedPlan,
        pendingApproval,
        pendingApprovalRequest: null,
        iterationCount: state.iterationCount + 1,
        nextRoute: 'approval_gate',
      };
    })

    .addNode('approval_gate', async (state) => {
      const pending = state.pendingApproval;
      if (!pending) {
        return {
          status: 'failed' as const,
          error: 'Approval gate reached without a pending approval request.',
          nextRoute: 'fail_task',
        };
      }

      const rawDecision = interrupt(pending) as {
        approvalId?: string;
        stepIndex?: number;
        toolId?: string | null;
        executionId?: string | null;
        inputHash?: string | null;
        decision: 'approved' | 'rejected';
        note?: string | null;
        decidedAt?: string;
      };

      if (
        !rawDecision ||
        (rawDecision.decision !== 'approved' &&
          rawDecision.decision !== 'rejected')
      ) {
        return {
          status: 'failed' as const,
          error: 'Invalid approval decision received.',
          pendingApproval: null,
          nextRoute: 'fail_task',
        };
      }

      const decisionRecord: ApprovalDecision = {
        approvalId: rawDecision.approvalId ?? pending.approvalId,
        stepIndex: rawDecision.stepIndex ?? pending.stepIndex,
        toolId: rawDecision.toolId ?? pending.toolId ?? null,
        executionId: rawDecision.executionId ?? pending.executionId ?? null,
        inputHash: rawDecision.inputHash ?? pending.inputHash ?? null,
        decision: rawDecision.decision,
        note: rawDecision.note ?? null,
        decidedAt: rawDecision.decidedAt ?? new Date().toISOString(),
      };

      if (decisionRecord.decision === 'rejected') {
        const updatedPlan = updateStepInPlan(
          state.plan,
          pending.stepIndex,
          'failed',
        );

        await persistence.upsertExecutionStep(state.taskId, state.userId, {
          stepIndex: pending.stepIndex,
          agent:
            state.plan.find((s) => s.stepIndex === pending.stepIndex)?.agent ??
            'Auto',
          title:
            state.plan.find((s) => s.stepIndex === pending.stepIndex)?.title ??
            'Approval rejected step',
          status: 'failed',
          error: decisionRecord.note
            ? `Rejected by user: ${decisionRecord.note}`
            : 'Rejected by user.',
          attempts: state.stepAttempts[String(pending.stepIndex)] ?? 0,
        });

        return {
          status: 'failed' as const,
          plan: updatedPlan,
          pendingApproval: null,
          approvalDecisions: [...state.approvalDecisions, decisionRecord],
          error: decisionRecord.note
            ? `Task halted because approval was rejected: ${decisionRecord.note}`
            : 'Task halted because the required approval was rejected.',
          iterationCount: state.iterationCount + 1,
          nextRoute: 'fail_task',
        };
      }

      const updatedPlan = updateStepInPlan(
        state.plan,
        pending.stepIndex,
        'pending',
      );

      await persistence.updateTaskState(state.taskId, state.userId, {
        status: 'running',
        plan: updatedPlan,
      });

      return {
        status: 'running' as const,
        plan: updatedPlan,
        pendingApproval: null,
        approvalDecisions: [...state.approvalDecisions, decisionRecord],
        iterationCount: state.iterationCount + 1,
        nextRoute: 'execute_step',
      };
    })

    .addNode('execute_step', async (state) => {
      if (isTaskAborted(state)) return cancelledUpdate();
      const step = state.plan.find((s) => s.stepIndex === state.currentStepIndex);
      if (!step) {
        return {
          status: 'failed' as const,
          error: 'No active step selected for execution.',
          nextRoute: 'fail_task',
        };
      }

      const attemptKey = String(step.stepIndex);
      const attempt = (state.stepAttempts[attemptKey] ?? 0) + 1;
      const startedAt = new Date();
      const updatedPlan = updateStepInPlan(state.plan, step.stepIndex, 'running');

      await persistence.updateTaskState(state.taskId, state.userId, {
        status: 'running',
        plan: updatedPlan,
      });

      await persistence.upsertExecutionStep(state.taskId, state.userId, {
        stepIndex: step.stepIndex,
        agent: step.agent,
        title: step.title,
        toolName: step.toolName,
        status: 'running',
        attempts: attempt,
        startedAt,
      });

      eventSink?.emitStepStarted(state.userId, {
        taskId: state.taskId,
        stepIndex: step.stepIndex,
        agent: step.agent,
        title: step.title,
        toolName: step.toolName,
        attempt,
      });

      // Route directly through ToolExecutionEngine when the step targets a registered tool.
      if (step.toolName && toolRegistry && toolExecutionEngine) {
        const tool = toolRegistry.get(step.toolName);
        if (tool) {
          const executionId = getStepExecutionId(
            state.taskId,
            step.stepIndex,
            attempt,
          );
          const idempotencyKey = getStepIdempotencyKey(
            state.taskId,
            step.stepIndex,
            attempt,
          );
          const stepDecision = hasApprovalForStep(
            state.approvalDecisions,
            step.stepIndex,
          );
          const isSingleAttemptSensitive =
            tool.permissions.destructive ||
            tool.permissions.allowExternal ||
            tool.permissions.productionImpact;
          const allowRetryReuse =
            attempt > 1 &&
            !isSingleAttemptSensitive &&
            stepDecision?.decision === 'approved' &&
            stepDecision.toolId === tool.id;

          const approvalBinding: VerifiedApprovalBinding | null = stepDecision
            ? {
                approvalId: stepDecision.approvalId,
                userId: state.userId,
                taskId: state.taskId,
                stepIndex: stepDecision.stepIndex,
                toolId: stepDecision.toolId ?? tool.id,
                executionId: allowRetryReuse
                  ? null
                  : stepDecision.executionId ?? executionId,
                inputHash: stepDecision.inputHash ?? null,
                status: stepDecision.decision,
                decisionNote: stepDecision.note ?? null,
              }
            : null;

          const remainingDurationMs = computeRemainingDurationMs(
            state.budget,
            state.startedAtMs,
          );
          const stepController = new AbortController();
          const taskSignal = getTaskSignal?.(state.taskId);
          const onTaskAbort = () => stepController.abort(taskSignal?.reason);
          if (taskSignal?.aborted) {
            return cancelledUpdate();
          }
          taskSignal?.addEventListener('abort', onTaskAbort, { once: true });
          const stepTimer = setTimeout(() => {
            stepController.abort(
              new Error('Step exceeded remaining task duration budget'),
            );
          }, Math.max(100, remainingDurationMs));

          try {
            const execRecord = await toolExecutionEngine.execute({
              toolId: tool.id,
              input: resolveToolInput(step),
              userId: state.userId,
              userRole: state.userRole,
              userScopes: state.userScopes,
              taskId: state.taskId,
              stepIndex: step.stepIndex,
              executionId,
              idempotencyKey,
              timeoutMs: Math.min(remainingDurationMs, tool.timeoutMs),
              signal: stepController.signal,
              approval: approvalBinding,
              requireApprovalForMediumRisk: state.requireApprovalForMediumRisk,
              allowApprovalPause: true,
            });

            if (isTaskAborted(state) || execRecord.status === 'cancelled') {
              return cancelledUpdate();
            }

            if (execRecord.status === 'awaiting_approval') {
              return {
                iterationCount: state.iterationCount + 1,
                pendingApprovalRequest: {
                  toolId: execRecord.toolId,
                  executionId: execRecord.executionId,
                  inputHash: execRecord.inputHash,
                  riskLevel: execRecord.riskLevel,
                  summary:
                    execRecord.error ??
                    `Approval required for tool "${execRecord.toolId}".`,
                  payload: {
                    sanitizedInput: execRecord.sanitizedInput,
                    executionId: execRecord.executionId,
                    inputHash: execRecord.inputHash,
                  },
                },
                nextRoute: 'request_approval',
              };
            }

            const durationMs =
              execRecord.durationMs ?? Date.now() - startedAt.getTime();
            const succeeded = execRecord.status === 'completed';

            const obs: StepObservation = {
              stepIndex: step.stepIndex,
              agent: step.agent,
              title: step.title,
              toolName: tool.id,
              attempt,
              status: succeeded ? 'completed' : 'failed',
              outputSummary:
                execRecord.outputSummary ??
                execRecord.error ??
                `Tool "${tool.id}" finished with status ${execRecord.status}.`,
              output:
                execRecord.output && typeof execRecord.output === 'object'
                  ? (execRecord.output as Record<string, unknown>)
                  : undefined,
              error: succeeded ? null : execRecord.error ?? 'Tool execution failed.',
              errorCode: execRecord.errorCode ?? null,
              retryable: execRecord.retryable,
              executionId: execRecord.executionId,
              exitCode: execRecord.exitCode,
              durationMs,
              completedAt: execRecord.completedAt ?? new Date().toISOString(),
            };

            return {
              plan: updateStepInPlan(
                updatedPlan,
                step.stepIndex,
                succeeded ? 'completed' : 'failed',
              ),
              stepAttempts: { ...state.stepAttempts, [attemptKey]: attempt },
              observations: [...state.observations, obs],
              lastFailureDiagnosis: succeeded ? null : state.lastFailureDiagnosis,
              lastError: succeeded ? null : obs.error ?? null,
              lastErrorCode: succeeded ? null : obs.errorCode ?? null,
              lastErrorRetryable: succeeded ? false : Boolean(obs.retryable),
              usage: {
                ...state.usage,
                stepsExecuted: state.usage.stepsExecuted + 1,
                durationMs: Math.max(0, Date.now() - state.startedAtMs),
              },
              iterationCount: state.iterationCount + 1,
              nextRoute: 'observe_result',
            };
          } catch (err) {
            const durationMs = Date.now() - startedAt.getTime();
            const errText =
              err instanceof Error ? err.message : 'Tool execution error.';
            const errCode =
              typeof err === 'object' && err !== null && 'toolCode' in err
                ? String((err as { toolCode: unknown }).toolCode)
                : 'TOOL_EXECUTION_FAILED';
            const retryable =
              typeof err === 'object' && err !== null && 'retryable' in err
                ? Boolean((err as { retryable: unknown }).retryable)
                : false;

            const obs: StepObservation = {
              stepIndex: step.stepIndex,
              agent: step.agent,
              title: step.title,
              toolName: tool.id,
              attempt,
              status: 'failed',
              outputSummary: errText,
              error: errText,
              errorCode: errCode,
              retryable,
              executionId,
              durationMs,
              completedAt: new Date().toISOString(),
            };

            return {
              plan: updateStepInPlan(updatedPlan, step.stepIndex, 'failed'),
              stepAttempts: { ...state.stepAttempts, [attemptKey]: attempt },
              observations: [...state.observations, obs],
              lastError: errText,
              lastErrorCode: errCode,
              lastErrorRetryable: retryable,
              usage: {
                ...state.usage,
                stepsExecuted: state.usage.stepsExecuted + 1,
                durationMs: Math.max(0, Date.now() - state.startedAtMs),
              },
              iterationCount: state.iterationCount + 1,
              nextRoute: 'observe_result',
            };
          } finally {
            clearTimeout(stepTimer);
            taskSignal?.removeEventListener('abort', onTaskAbort);
          }
        }
      }

      const agent = agentRegistry.get(step.agent);
      if (!agent) {
        const durationMs = Date.now() - startedAt.getTime();
        const isUnknownTool = Boolean(step.toolName && toolRegistry);
        const errorCode = isUnknownTool
          ? 'TOOL_NOT_REGISTERED'
          : 'AGENT_NOT_REGISTERED';
        const errorMsg = isUnknownTool
          ? `Tool "${step.toolName}" is not registered and specialist agent "${step.agent}" is not registered yet.`
          : `Specialised agent "${step.agent}" is not registered yet (scheduled for Milestone 6).`;
        const obs: StepObservation = {
          stepIndex: step.stepIndex,
          agent: step.agent,
          title: step.title,
          toolName: step.toolName,
          attempt,
          status: 'failed',
          outputSummary: errorMsg,
          error: errorMsg,
          errorCode,
          retryable: false,
          durationMs,
          completedAt: new Date().toISOString(),
        };

        return {
          plan: updateStepInPlan(updatedPlan, step.stepIndex, 'failed'),
          stepAttempts: { ...state.stepAttempts, [attemptKey]: attempt },
          observations: [...state.observations, obs],
          lastError: errorMsg,
          lastErrorCode: errorCode,
          lastErrorRetryable: false,
          usage: {
            ...state.usage,
            stepsExecuted: state.usage.stepsExecuted + 1,
            durationMs: Math.max(0, Date.now() - state.startedAtMs),
          },
          iterationCount: state.iterationCount + 1,
          nextRoute: 'observe_result',
        };
      }

      const remainingDurationMs = computeRemainingDurationMs(
        state.budget,
        state.startedAtMs,
      );
      const stepController = new AbortController();
      const taskSignal = getTaskSignal?.(state.taskId);
      const onTaskAbort = () => stepController.abort(taskSignal?.reason);
      if (taskSignal?.aborted) {
        return cancelledUpdate();
      }
      taskSignal?.addEventListener('abort', onTaskAbort, { once: true });
      const stepTimer = setTimeout(() => {
        stepController.abort(new Error('Step exceeded remaining task duration budget'));
      }, Math.max(100, remainingDurationMs));

      try {
        const stepDecision = hasApprovalForStep(
          state.approvalDecisions,
          step.stepIndex,
        );
        const agentApproval = stepDecision
          ? {
              approvalId: stepDecision.approvalId,
              userId: state.userId,
              taskId: state.taskId,
              stepIndex: stepDecision.stepIndex,
              toolId: stepDecision.toolId ?? step.toolName ?? `${step.agent}:action`,
              executionId: stepDecision.executionId ?? null,
              inputHash: stepDecision.inputHash ?? null,
              status: stepDecision.decision,
              decisionNote: stepDecision.note ?? null,
            }
          : null;

        const result = await agent.executeStep({
          taskId: state.taskId,
          userId: state.userId,
          userRole: state.userRole,
          userScopes: state.userScopes,
          objective: state.objective,
          step,
          attempt,
          previousObservations: state.observations,
          llmProvider,
          signal: stepController.signal,
          remainingDurationMs,
          lastFailureDiagnosis: state.lastFailureDiagnosis,
          toolExecutor: toolExecutionEngine,
          approval: agentApproval,
          requireApprovalForMediumRisk: state.requireApprovalForMediumRisk,
          defaultCurrency: state.defaultCurrency,
          allowApprovalPause: true,
        });

        if (isTaskAborted(state) || result.errorCode === 'TOOL_CANCELLED') {
          return cancelledUpdate();
        }

        if (result.approvalRequest) {
          const nextUsage = result.usage
            ? {
                ...recordLlmUsage(state.usage, result.usage),
                durationMs: Math.max(0, Date.now() - state.startedAtMs),
              }
            : withUpdatedDuration(state);
          return {
            usage: nextUsage,
            pendingApprovalRequest: result.approvalRequest,
            iterationCount: state.iterationCount + 1,
            nextRoute: 'request_approval',
          };
        }

        const durationMs = Date.now() - startedAt.getTime();
        const nextUsage = result.usage
          ? {
              ...recordLlmUsage(state.usage, result.usage),
              stepsExecuted: state.usage.stepsExecuted + 1,
              durationMs: Math.max(0, Date.now() - state.startedAtMs),
            }
          : {
              ...state.usage,
              stepsExecuted: state.usage.stepsExecuted + 1,
              durationMs: Math.max(0, Date.now() - state.startedAtMs),
            };

        if (result.success) {
          const obs: StepObservation = {
            stepIndex: step.stepIndex,
            agent: step.agent,
            title: step.title,
            toolName: result.toolName ?? step.toolName,
            attempt,
            status: 'completed',
            outputSummary: result.outputSummary,
            output: result.output,
            durationMs,
            completedAt: new Date().toISOString(),
          };

          return {
            plan: updateStepInPlan(updatedPlan, step.stepIndex, 'completed'),
            stepAttempts: { ...state.stepAttempts, [attemptKey]: attempt },
            observations: [...state.observations, obs],
            lastFailureDiagnosis: null,
            lastError: null,
            lastErrorCode: null,
            lastErrorRetryable: false,
            usage: nextUsage,
            iterationCount: state.iterationCount + 1,
            nextRoute: 'observe_result',
          };
        }

        const errText = result.error ?? 'Agent step reported failure.';
        const obs: StepObservation = {
          stepIndex: step.stepIndex,
          agent: step.agent,
          title: step.title,
          toolName: result.toolName ?? step.toolName,
          attempt,
          status: 'failed',
          outputSummary: result.outputSummary || errText,
          output: result.output,
          error: errText,
          errorCode: result.errorCode ?? 'AGENT_STEP_FAILED',
          retryable: result.retryable ?? true,
          durationMs,
          completedAt: new Date().toISOString(),
        };

        return {
          plan: updateStepInPlan(updatedPlan, step.stepIndex, 'failed'),
          stepAttempts: { ...state.stepAttempts, [attemptKey]: attempt },
          observations: [...state.observations, obs],
          lastError: errText,
          lastErrorCode: result.errorCode ?? 'AGENT_STEP_FAILED',
          lastErrorRetryable: result.retryable ?? true,
          usage: nextUsage,
          iterationCount: state.iterationCount + 1,
          nextRoute: 'observe_result',
        };
      } catch (err) {
        const durationMs = Date.now() - startedAt.getTime();
        const errText =
          err instanceof Error ? err.message : 'Unexpected agent execution error.';
        const obs: StepObservation = {
          stepIndex: step.stepIndex,
          agent: step.agent,
          title: step.title,
          toolName: step.toolName,
          attempt,
          status: 'failed',
          outputSummary: errText,
          error: errText,
          errorCode: 'UNHANDLED_AGENT_ERROR',
          retryable: true,
          durationMs,
          completedAt: new Date().toISOString(),
        };

        return {
          plan: updateStepInPlan(updatedPlan, step.stepIndex, 'failed'),
          stepAttempts: { ...state.stepAttempts, [attemptKey]: attempt },
          observations: [...state.observations, obs],
          lastError: errText,
          lastErrorCode: 'UNHANDLED_AGENT_ERROR',
          lastErrorRetryable: true,
          usage: {
            ...state.usage,
            stepsExecuted: state.usage.stepsExecuted + 1,
            durationMs: Math.max(0, Date.now() - state.startedAtMs),
          },
          iterationCount: state.iterationCount + 1,
          nextRoute: 'observe_result',
        };
      } finally {
        clearTimeout(stepTimer);
        taskSignal?.removeEventListener('abort', onTaskAbort);
      }
    })

    .addNode('observe_result', async (state) => {
      if (isTaskAborted(state)) return cancelledUpdate();
      const latestObs = state.observations[state.observations.length - 1];
      if (!latestObs) {
        return {
          status: 'failed' as const,
          error: 'No observation produced after step execution.',
          nextRoute: 'fail_task',
        };
      }

      if (latestObs.status === 'completed') {
        await persistence.upsertExecutionStep(state.taskId, state.userId, {
          stepIndex: latestObs.stepIndex,
          agent: latestObs.agent,
          title: latestObs.title,
          toolName: latestObs.toolName,
          status: 'completed',
          output: {
            summary: latestObs.outputSummary,
            data: latestObs.output,
          },
          attempts: latestObs.attempt,
          completedAt: new Date(latestObs.completedAt),
          durationMs: latestObs.durationMs,
        });

        await persistence.updateTaskState(state.taskId, state.userId, {
          plan: state.plan,
          usage: withUpdatedDuration(state),
        });

        eventSink?.emitStepCompleted(state.userId, {
          taskId: state.taskId,
          stepIndex: latestObs.stepIndex,
          agent: latestObs.agent,
          title: latestObs.title,
          durationMs: latestObs.durationMs,
          outputSummary: latestObs.outputSummary,
        });

        return {
          iterationCount: state.iterationCount + 1,
          nextRoute: 'select_next_step',
        };
      }

      const retryAllowed = canRetryStep(
        latestObs.attempt,
        state.budget.maxRetriesPerStep,
        state.lastErrorRetryable,
      );
      const budgetCheck = checkBudget(state.budget, state.usage, state.startedAtMs);
      const willRetry = retryAllowed && budgetCheck.withinBudget;

      await persistence.upsertExecutionStep(state.taskId, state.userId, {
        stepIndex: latestObs.stepIndex,
        agent: latestObs.agent,
        title: latestObs.title,
        toolName: latestObs.toolName,
        status: willRetry ? 'pending' : 'failed',
        error: latestObs.error ?? 'Step failed',
        attempts: latestObs.attempt,
        completedAt: new Date(latestObs.completedAt),
        durationMs: latestObs.durationMs,
      });

      eventSink?.emitStepFailed(state.userId, {
        taskId: state.taskId,
        stepIndex: latestObs.stepIndex,
        agent: latestObs.agent,
        title: latestObs.title,
        error: latestObs.error ?? 'Step failed',
        attempt: latestObs.attempt,
        willRetry,
      });

      if (willRetry) {
        return {
          iterationCount: state.iterationCount + 1,
          nextRoute: 'diagnose_and_retry',
        };
      }

      const failureReason = !budgetCheck.withinBudget
        ? budgetCheck.reason ?? 'Budget exceeded while handling step failure.'
        : latestObs.error ?? 'Step failed and cannot be retried.';

      return {
        status: 'failed' as const,
        error: failureReason,
        usage: withUpdatedDuration(state),
        iterationCount: state.iterationCount + 1,
        nextRoute: 'fail_task',
      };
    })

    .addNode('diagnose_and_retry', async (state) => {
      if (isTaskAborted(state)) return cancelledUpdate();
      const step = state.plan.find((s) => s.stepIndex === state.currentStepIndex);
      if (!step) {
        return {
          status: 'failed' as const,
          error: 'Could not locate step to retry.',
          nextRoute: 'fail_task',
        };
      }

      let diagnosisText = `Retrying after error: ${state.lastError ?? 'unknown error'}`;
      let nextUsage = {
        ...state.usage,
        retriesUsed: state.usage.retriesUsed + 1,
        durationMs: Math.max(0, Date.now() - state.startedAtMs),
      };

      try {
        const remainingMs = computeRemainingDurationMs(
          state.budget,
          state.startedAtMs,
        );
        const diagnosisRes = await llmProvider.generateStructured({
          messages: [
            {
              role: 'system',
              content:
                'Diagnose why the agent step failed and decide whether retrying is sensible. Keep it brief.',
            },
            {
              role: 'user',
              content: JSON.stringify({
                objective: state.objective,
                stepTitle: step.title,
                agent: step.agent,
                error: state.lastError,
                attempt: state.stepAttempts[String(step.stepIndex)] ?? 1,
                maxRetries: state.budget.maxRetriesPerStep,
              }),
            },
          ],
          schema: diagnosisOutputSchema,
          schemaName: 'FailureDiagnosis',
          temperature: 0.1,
          timeoutMs: Math.min(remainingMs, 15_000),
        });

        nextUsage = {
          ...recordLlmUsage(nextUsage, diagnosisRes.usage),
          durationMs: Math.max(0, Date.now() - state.startedAtMs),
        };
        diagnosisText = diagnosisRes.data.adjustedApproach
          ? `${diagnosisRes.data.diagnosis} Adjustment: ${diagnosisRes.data.adjustedApproach}`
          : diagnosisRes.data.diagnosis;

        if (!diagnosisRes.data.shouldRetry) {
          return {
            status: 'failed' as const,
            error: `Stopped retrying "${step.title}": ${diagnosisText}`,
            lastFailureDiagnosis: diagnosisText,
            usage: nextUsage,
            iterationCount: state.iterationCount + 1,
            nextRoute: 'fail_task',
          };
        }
      } catch (err) {
        logger.debug(
          { err, taskId: state.taskId, stepIndex: step.stepIndex },
          'Diagnosis LLM call failed; falling back to bounded retry with error summary',
        );
      }

      const resetPlan = updateStepInPlan(state.plan, step.stepIndex, 'pending');
      await persistence.updateTaskState(state.taskId, state.userId, {
        status: 'running',
        plan: resetPlan,
        usage: nextUsage,
      });

      return {
        plan: resetPlan,
        lastFailureDiagnosis: diagnosisText,
        usage: nextUsage,
        iterationCount: state.iterationCount + 1,
        nextRoute: 'select_next_step',
      };
    })

    .addNode('verify_outcome', async (state) => {
      if (isTaskAborted(state)) return cancelledUpdate();
      await persistence.updateTaskState(state.taskId, state.userId, {
        status: 'verifying',
        usage: withUpdatedDuration(state),
      });

      try {
        const remainingMs = computeRemainingDurationMs(
          state.budget,
          state.startedAtMs,
        );
        const budgetAllowsLlm =
          verifyWithLlm &&
          checkBudget(state.budget, state.usage, state.startedAtMs).withinBudget;

        const outcome = await verifyTaskOutcome(
          {
            objective: state.objective,
            plan: state.plan,
            observations: state.observations,
            approvalDecisions: state.approvalDecisions,
            timeoutMs: Math.min(remainingMs, 30_000),
          },
          budgetAllowsLlm ? llmProvider : undefined,
        );

        const nextUsage =
          outcome.usage.availability !== 'unavailable' || budgetAllowsLlm
            ? {
                ...recordLlmUsage(state.usage, outcome.usage),
                durationMs: Math.max(0, Date.now() - state.startedAtMs),
              }
            : withUpdatedDuration(state);

        if (!outcome.result.passed) {
          return {
            status: 'failed' as const,
            verification: outcome.result,
            error: `Verification failed: ${outcome.result.summary}`,
            usage: nextUsage,
            iterationCount: state.iterationCount + 1,
            nextRoute: 'fail_task',
          };
        }

        return {
          verification: outcome.result,
          finalAnswer:
            outcome.finalAnswer ??
            'All planned steps completed and passed verification.',
          usage: nextUsage,
          iterationCount: state.iterationCount + 1,
          nextRoute: 'finalize',
        };
      } catch (err) {
        const message =
          err instanceof Error
            ? `Verification failed: ${err.message}`
            : 'Verification failed unexpectedly.';
        return {
          status: 'failed' as const,
          error: message,
          usage: withUpdatedDuration(state),
          iterationCount: state.iterationCount + 1,
          nextRoute: 'fail_task',
        };
      }
    })

    .addNode('finalize', async (state) => {
      const durationMs = Math.max(0, Date.now() - state.startedAtMs);
      const finalUsage = { ...state.usage, durationMs };
      const finalAnswer =
        state.finalAnswer ??
        'Task completed and verified.';

      await persistence.updateTaskState(state.taskId, state.userId, {
        status: 'completed',
        plan: state.plan,
        usage: finalUsage,
        verification: state.verification
          ? {
              passed: state.verification.passed,
              summary: state.verification.summary,
              checks: state.verification.checks.map(
                (c) => `${c.passed ? 'PASS' : 'FAIL'}: ${c.name} — ${c.detail}`,
              ),
            }
          : undefined,
        finalAnswer,
        error: null,
        completedAt: new Date(),
      });

      if (persistence.recordAssistantMessage) {
        await persistence.recordAssistantMessage(
          state.conversationId,
          state.userId,
          state.taskId,
          finalAnswer,
          state.intentResult?.primaryAgent ?? state.preferredAgent,
        );
      }

      eventSink?.emitTaskCompleted(state.userId, {
        taskId: state.taskId,
        status: 'completed',
        finalAnswer,
        verificationPassed: state.verification?.passed ?? null,
        verificationSummary: state.verification?.summary ?? null,
        durationMs,
      });

      return {
        status: 'completed' as const,
        usage: finalUsage,
        finalAnswer,
        nextRoute: 'end',
      };
    })

    .addNode('fail_task', async (state) => {
      const durationMs = Math.max(0, Date.now() - state.startedAtMs);
      const finalUsage = { ...state.usage, durationMs };
      const cancelled = isTaskAborted(state);

      if (cancelled) {
        if (state.status !== 'cancelled') {
          await persistence.updateTaskState(state.taskId, state.userId, {
            status: 'cancelled',
            plan: state.plan,
            usage: finalUsage,
            error: state.error ?? 'Cancelled by user.',
            completedAt: new Date(),
          });
          eventSink?.emitTaskFailed(state.userId, {
            taskId: state.taskId,
            status: 'cancelled',
            error: state.error ?? 'Cancelled by user.',
          });
        }
        return {
          status: 'cancelled' as const,
          usage: finalUsage,
          error: state.error ?? 'Cancelled by user.',
          nextRoute: 'end',
        };
      }

      const errorMessage = state.error ?? 'Task failed.';

      await persistence.updateTaskState(state.taskId, state.userId, {
        status: 'failed',
        plan: state.plan,
        usage: finalUsage,
        verification: state.verification
          ? {
              passed: state.verification.passed,
              summary: state.verification.summary,
              checks: state.verification.checks.map(
                (c) => `${c.passed ? 'PASS' : 'FAIL'}: ${c.name} — ${c.detail}`,
              ),
            }
          : undefined,
        finalAnswer: null,
        error: errorMessage,
        completedAt: new Date(),
      });

      if (persistence.recordAssistantMessage) {
        await persistence.recordAssistantMessage(
          state.conversationId,
          state.userId,
          state.taskId,
          `Task could not be completed: ${errorMessage}`,
          state.intentResult?.primaryAgent ?? state.preferredAgent,
        );
      }

      eventSink?.emitTaskFailed(state.userId, {
        taskId: state.taskId,
        status: 'failed',
        error: errorMessage,
      });

      return {
        status: 'failed' as const,
        usage: finalUsage,
        error: errorMessage,
        nextRoute: 'end',
      };
    })

    .addEdge(START, 'detect_intent')
    .addConditionalEdges('detect_intent', (s) => s.nextRoute, {
      create_plan: 'create_plan',
      fail_task: 'fail_task',
    })
    .addConditionalEdges('create_plan', (s) => s.nextRoute, {
      select_next_step: 'select_next_step',
      fail_task: 'fail_task',
    })
    .addConditionalEdges('select_next_step', (s) => s.nextRoute, {
      request_approval: 'request_approval',
      execute_step: 'execute_step',
      verify_outcome: 'verify_outcome',
      fail_task: 'fail_task',
    })
    .addConditionalEdges('request_approval', (s) => s.nextRoute, {
      approval_gate: 'approval_gate',
      fail_task: 'fail_task',
    })
    .addConditionalEdges('approval_gate', (s) => s.nextRoute, {
      execute_step: 'execute_step',
      fail_task: 'fail_task',
    })
    .addConditionalEdges('execute_step', (s) => s.nextRoute, {
      observe_result: 'observe_result',
      request_approval: 'request_approval',
      fail_task: 'fail_task',
    })
    .addConditionalEdges('observe_result', (s) => s.nextRoute, {
      select_next_step: 'select_next_step',
      diagnose_and_retry: 'diagnose_and_retry',
      fail_task: 'fail_task',
    })
    .addConditionalEdges('diagnose_and_retry', (s) => s.nextRoute, {
      select_next_step: 'select_next_step',
      fail_task: 'fail_task',
    })
    .addConditionalEdges('verify_outcome', (s) => s.nextRoute, {
      finalize: 'finalize',
      fail_task: 'fail_task',
    })
    .addEdge('finalize', END)
    .addEdge('fail_task', END);

  return graph.compile({ checkpointer });
}
