import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUp,
  Bot,
  Paperclip,
  Plus,
  Sparkles,
  Code2,
  BarChart3,
  Search,
  Wallet,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  MoreHorizontal,
  ChevronDown,
  Command,
  ShieldAlert,
  Square,
  CheckCircle2,
  AlertCircle,
  Loader2,
} from 'lucide-react';
import { useTaskStream } from '../hooks/useTaskStream';
import type { AuthUser } from '../services/authService';
import {
  cancelTask,
  getConversations,
  getTaskSnapshot,
  startTask,
  submitApprovalDecision,
  type ApprovalItem,
  type ConversationSummary,
  type TaskStepItem,
} from '../services/workspaceService';
import type {
  ApprovalRequestedEvent,
  ApprovalResolvedEvent,
  ServerToClientEvents,
  StepCompletedEvent,
  StepFailedEvent,
  StepStartedEvent,
  TaskCompletedEvent,
  TaskFailedEvent,
  TaskPlanEvent,
} from '../types/agent';

type Message = {
  id: string;
  role: 'user' | 'assistant' | 'error';
  content: string;
};

const AVAILABLE_AGENTS = [
  'Auto',
  'Research',
  'Development',
  'DataAnalysis',
  'Productivity',
  'Finance',
] as const;

const suggestions = [
  {
    icon: Code2,
    title: 'Build an application',
    description: 'Create and verify code in the isolated sandbox.',
    prompt: 'Write and test a Python script that generates a summary report.',
    agent: 'Development',
  },
  {
    icon: Search,
    title: 'Research something',
    description: 'Research a topic and prepare a report.',
    prompt: 'Research a technology and prepare a detailed report.',
    agent: 'Research',
  },
  {
    icon: BarChart3,
    title: 'Analyse datasets',
    description: 'Compute statistics, trends, and anomalies from CSV/JSON data.',
    prompt: 'Analyse my uploaded dataset and summarise key statistics and trends.',
    agent: 'DataAnalysis',
  },
  {
    icon: Wallet,
    title: 'Manage finances',
    description: 'Record and analyse personal expenses.',
    prompt: 'Show my monthly spending summary and category breakdown.',
    agent: 'Finance',
  },
];

const ACTIVE_TASK_STATUSES = new Set([
  'queued',
  'planning',
  'running',
  'verifying',
  'awaiting_approval',
]);

type AIAssistantProps = {
  initialPrompt?: string;
  initialAgent?: string;
  user?: AuthUser | null;
  onBack?: () => void;
};

function getInitials(name?: string) {
  if (!name) return 'ID';
  const parts = name.trim().split(/\s+/);
  return (
    parts
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() ?? '')
      .join('') || 'ID'
  );
}

function normalizeInitialAgent(agent?: string): string {
  if (!agent) return 'Auto';
  if (agent === 'Data Analysis') return 'DataAnalysis';
  return (AVAILABLE_AGENTS as readonly string[]).includes(agent) ? agent : 'Auto';
}

function AIAssistant({
  initialPrompt,
  initialAgent,
  user,
  onBack,
}: AIAssistantProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState(initialPrompt ?? '');
  const [selectedAgent, setSelectedAgent] = useState(
    normalizeInitialAgent(initialAgent),
  );
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [showAgents, setShowAgents] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<
    string | undefined
  >(undefined);

  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [taskStatus, setTaskStatus] = useState<string | null>(null);
  const [steps, setSteps] = useState<TaskStepItem[]>([]);
  const [pendingApproval, setPendingApproval] =
    useState<ApprovalRequestedEvent | null>(null);
  const [approvalNote, setApprovalNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const completedTaskIdsRef = useRef<Set<string>>(new Set());

  const refreshConversations = useCallback(() => {
    if (!user) return;
    getConversations()
      .then((list) => setConversations(list))
      .catch(() => {
        // Leave empty state gracefully if unreachable
      });
  }, [user]);

  useEffect(() => {
    if (!user) return;
    let active = true;
    getConversations()
      .then((list) => {
        if (active) setConversations(list);
      })
      .catch(() => {
        // Leave empty state gracefully if unreachable
      });
    return () => {
      active = false;
    };
  }, [user]);

  const applySnapshot = useCallback(
    (snapshot: {
      task: Record<string, unknown>;
      steps: Array<Record<string, unknown>>;
      approvals?: ApprovalItem[];
    }) => {
      const status = typeof snapshot.task.status === 'string' ? snapshot.task.status : null;
      const taskId = typeof snapshot.task.id === 'string' ? snapshot.task.id : null;
      setTaskStatus(status);
      setSteps(
        snapshot.steps.map((s) => ({
          stepIndex: Number(s.stepIndex ?? 0),
          title: String(s.title ?? 'Step'),
          agent: String(s.agent ?? 'Auto'),
          toolName: typeof s.toolName === 'string' ? s.toolName : null,
          status: String(s.status ?? 'pending'),
          outputSummary: typeof s.outputSummary === 'string' ? s.outputSummary : null,
          error: typeof s.error === 'string' ? s.error : null,
        })),
      );

      const pending = snapshot.approvals?.find((a) => a.status === 'pending');
      if (pending && taskId) {
        setPendingApproval({
          taskId,
          approvalId: pending.id,
          stepIndex: pending.stepIndex,
          actionType: pending.actionType,
          riskLevel: pending.riskLevel,
          summary: pending.summary,
          expiresAt: pending.expiresAt,
          emittedAt: pending.createdAt ?? new Date().toISOString(),
        });
      } else if (status !== 'awaiting_approval') {
        setPendingApproval(null);
      }

      if (
        taskId &&
        status === 'completed' &&
        typeof snapshot.task.finalAnswer === 'string' &&
        snapshot.task.finalAnswer.trim() &&
        !completedTaskIdsRef.current.has(taskId)
      ) {
        completedTaskIdsRef.current.add(taskId);
        setMessages((prev) => [
          ...prev,
          { id: `ans-${taskId}`, role: 'assistant', content: String(snapshot.task.finalAnswer) },
        ]);
      } else if (
        taskId &&
        (status === 'failed' || status === 'cancelled') &&
        !completedTaskIdsRef.current.has(taskId)
      ) {
        completedTaskIdsRef.current.add(taskId);
        const errMsg =
          typeof snapshot.task.error === 'string' && snapshot.task.error.trim()
            ? snapshot.task.error
            : status === 'cancelled'
              ? 'Task was cancelled.'
              : 'Task execution failed.';
        setMessages((prev) => [
          ...prev,
          { id: `err-${taskId}`, role: 'error', content: errMsg },
        ]);
      }
    },
    [],
  );

  const handleStreamEvent = useCallback(
    <K extends keyof ServerToClientEvents>(
      event: K,
      payload: Parameters<ServerToClientEvents[K]>[0],
    ) => {
      if (event === 'task:created') {
        setTaskStatus('queued');
      } else if (event === 'task:plan') {
        const planPayload = payload as TaskPlanEvent;
        setTaskStatus('running');
        setSteps(
          planPayload.plan.map((s) => ({
            stepIndex: s.stepIndex,
            title: s.title,
            agent: s.agent,
            toolName: s.toolName ?? null,
            requiresApproval: s.requiresApproval,
            status: s.status,
          })),
        );
      } else if (event === 'step:started') {
        const p = payload as StepStartedEvent;
        setTaskStatus('running');
        setSteps((prev) =>
          prev.map((s) =>
            s.stepIndex === p.stepIndex ? { ...s, status: 'running' } : s,
          ),
        );
      } else if (event === 'step:completed') {
        const p = payload as StepCompletedEvent;
        setSteps((prev) =>
          prev.map((s) =>
            s.stepIndex === p.stepIndex
              ? { ...s, status: 'completed', outputSummary: p.outputSummary ?? null }
              : s,
          ),
        );
      } else if (event === 'step:failed') {
        const p = payload as StepFailedEvent;
        setSteps((prev) =>
          prev.map((s) =>
            s.stepIndex === p.stepIndex
              ? {
                  ...s,
                  status: p.willRetry ? 'pending' : 'failed',
                  error: p.error,
                }
              : s,
          ),
        );
      } else if (event === 'approval:requested') {
        setTaskStatus('awaiting_approval');
        setPendingApproval(payload as ApprovalRequestedEvent);
      } else if (event === 'approval:resolved') {
        const p = payload as ApprovalResolvedEvent;
        setPendingApproval((prev) => (prev?.approvalId === p.approvalId ? null : prev));
        setApprovalNote('');
        if (p.status === 'approved') {
          setTaskStatus('running');
        }
      } else if (event === 'task:completed') {
        const p = payload as TaskCompletedEvent;
        setTaskStatus('completed');
        setPendingApproval(null);
        if (!completedTaskIdsRef.current.has(p.taskId)) {
          completedTaskIdsRef.current.add(p.taskId);
          setMessages((prev) => [
            ...prev,
            {
              id: `ans-${p.taskId}`,
              role: 'assistant',
              content: p.finalAnswer || 'Task completed.',
            },
          ]);
        }
        refreshConversations();
      } else if (event === 'task:failed') {
        const p = payload as TaskFailedEvent;
        setTaskStatus(p.status);
        setPendingApproval(null);
        if (!completedTaskIdsRef.current.has(p.taskId)) {
          completedTaskIdsRef.current.add(p.taskId);
          setMessages((prev) => [
            ...prev,
            {
              id: `err-${p.taskId}`,
              role: 'error',
              content:
                p.error ||
                (p.status === 'cancelled'
                  ? 'Task was cancelled.'
                  : 'Task failed.'),
            },
          ]);
        }
        refreshConversations();
      }
    },
    [refreshConversations],
  );

  const { status: socketStatus, lastError: socketError } = useTaskStream({
    enabled: Boolean(user && activeTaskId),
    taskId: activeTaskId,
    onEvent: handleStreamEvent,
    onReconnectSync: (snapshot) => {
      applySnapshot(snapshot);
    },
  });

  // Fetch initial snapshot right after starting a task to catch any fast state transitions
  useEffect(() => {
    if (!activeTaskId || !user) return;
    let active = true;
    getTaskSnapshot(activeTaskId)
      .then((snapshot) => {
        if (!active) return;
        applySnapshot({
          task: snapshot.task as unknown as Record<string, unknown>,
          steps: snapshot.steps as unknown as Array<Record<string, unknown>>,
          approvals: snapshot.approvals,
        });
      })
      .catch(() => {
        // Real-time stream remains active
      });
    return () => {
      active = false;
    };
  }, [activeTaskId, user, applySnapshot]);

  const userInitials = getInitials(user?.name);
  const displayName = user?.name || 'My Account';
  const isTaskActive = taskStatus !== null && ACTIVE_TASK_STATUSES.has(taskStatus);

  const sendMessage = async () => {
    const trimmed = input.trim();
    if (!trimmed || submitting) return;

    setActionError(null);
    setSubmitting(true);
    setPendingApproval(null);
    setSteps([]);
    setMessages((previous) => [
      ...previous,
      { id: `u-${Date.now()}`, role: 'user', content: trimmed },
    ]);
    setInput('');

    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }

    try {
      const response = await startTask({
        objective: trimmed,
        conversationId: activeConversationId,
        preferredAgent: selectedAgent,
      });
      setActiveConversationId(response.conversationId);
      setActiveTaskId(response.task.id);
      setTaskStatus(response.task.status || 'queued');
      refreshConversations();
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Failed to start task.';
      setActionError(message);
      setTaskStatus('failed');
      setMessages((prev) => [
        ...prev,
        { id: `err-${Date.now()}`, role: 'error', content: message },
      ]);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelTask = async () => {
    if (!activeTaskId) return;
    setActionError(null);
    try {
      await cancelTask(activeTaskId);
      setTaskStatus('cancelled');
      setPendingApproval(null);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Failed to cancel task.',
      );
    }
  };

  const handleApproval = async (decision: 'approved' | 'rejected') => {
    if (!pendingApproval || approvalBusy) return;
    setApprovalBusy(true);
    setActionError(null);
    try {
      await submitApprovalDecision(
        pendingApproval.approvalId,
        decision,
        approvalNote,
      );
      setPendingApproval(null);
      setApprovalNote('');
      setTaskStatus(decision === 'approved' ? 'running' : 'failed');
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Failed to submit approval decision.',
      );
    } finally {
      setApprovalBusy(false);
    }
  };

  const resetConversation = () => {
    setMessages([]);
    setActiveConversationId(undefined);
    setActiveTaskId(null);
    setTaskStatus(null);
    setSteps([]);
    setPendingApproval(null);
    setActionError(null);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  };

  const startSuggestion = (promptText: string, agentName?: string) => {
    setInput(promptText);
    if (agentName) setSelectedAgent(normalizeInitialAgent(agentName));
    textareaRef.current?.focus();
  };

  return (
    <div
      className="flex h-full min-h-0 w-full overflow-hidden"
      style={{
        background: '#F8F3F2',
        color: '#30252A',
        fontFamily: 'Inter, Arial, sans-serif',
      }}
    >
      {/* Conversation sidebar */}
      {sidebarOpen && (
        <aside
          className="flex w-[250px] shrink-0 flex-col border-r bg-white"
          style={{ borderColor: '#EEE3E5' }}
        >
          <div
            className="flex h-[68px] items-center justify-between border-b px-5"
            style={{ borderColor: '#EEE3E5' }}
          >
            <div className="flex items-center gap-2">
              <div
                className="flex h-9 w-9 items-center justify-center rounded-xl"
                style={{ background: '#642D40' }}
              >
                <Bot size={20} color="white" />
              </div>
              <span className="text-sm font-bold" style={{ color: '#642D40' }}>
                AI Assistant
              </span>
            </div>

            <button
              onClick={() => setSidebarOpen(false)}
              aria-label="Close conversation sidebar"
              className="rounded-lg p-2 hover:bg-[#F8F3F2]"
            >
              <PanelLeftClose size={17} color="#897B80" />
            </button>
          </div>

          <div className="p-4">
            <button
              onClick={resetConversation}
              className="flex w-full items-center justify-center gap-2 rounded-xl border py-3 text-xs font-semibold transition hover:bg-[#FCF3F5]"
              style={{ borderColor: '#EAD8DE', color: '#642D40' }}
            >
              <Plus size={16} />
              New conversation
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-3">
            <p
              className="text-[10px] font-semibold tracking-[1.5px]"
              style={{ color: '#A08F95' }}
            >
              RECENT CONVERSATIONS
            </p>

            {conversations.length === 0 ? (
              <div className="mt-4 flex flex-col items-center py-8 text-center">
                <MessageSquare size={22} color="#C8B7BD" />
                <p className="mt-3 text-xs font-medium" style={{ color: '#897B80' }}>
                  No conversations yet
                </p>
                <p className="mt-1 text-[10px]" style={{ color: '#B2A5A9' }}>
                  Your conversations will appear here.
                </p>
              </div>
            ) : (
              <div className="mt-3 space-y-1">
                {conversations.map((conv) => (
                  <button
                    key={conv.id}
                    onClick={() => {
                      setActiveConversationId(conv.id);
                      setSelectedAgent(normalizeInitialAgent(conv.defaultAgent));
                    }}
                    className="w-full truncate rounded-lg px-3 py-2 text-left text-xs transition hover:bg-[#FCF3F5]"
                    style={{
                      color: activeConversationId === conv.id ? '#642D40' : '#4E2031',
                      background:
                        activeConversationId === conv.id ? '#F7E8EC' : 'transparent',
                      fontWeight: activeConversationId === conv.id ? 600 : 400,
                    }}
                    title={conv.title}
                  >
                    {conv.title}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mt-auto border-t p-4" style={{ borderColor: '#EEE3E5' }}>
            <div className="flex items-center gap-3 rounded-xl p-2">
              <div
                className="flex h-9 w-9 items-center justify-center rounded-full text-xs font-bold"
                style={{ background: '#F7E8EC', color: '#642D40' }}
              >
                {userInitials}
              </div>
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold">{displayName}</p>
                <p className="text-[10px]" style={{ color: '#897B80' }}>
                  Personal workspace
                </p>
              </div>
            </div>
          </div>
        </aside>
      )}

      {/* Main chat area */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Header */}
        <header
          className="flex h-[68px] shrink-0 items-center justify-between border-b bg-white px-5 md:px-8"
          style={{ borderColor: '#EEE3E5' }}
        >
          <div className="flex items-center gap-3">
            {!sidebarOpen && (
              <button
                onClick={() => setSidebarOpen(true)}
                aria-label="Open conversation sidebar"
                className="rounded-lg p-2 hover:bg-[#F8F3F2]"
              >
                <PanelLeftOpen size={19} color="#897B80" />
              </button>
            )}

            {onBack && (
              <button
                onClick={onBack}
                aria-label="Back to Dashboard"
                title="Back to Dashboard"
                className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition hover:bg-[#FCF3F5]"
                style={{ borderColor: '#EEE3E5', color: '#642D40' }}
              >
                <ArrowLeft size={14} />
                <span className="hidden sm:inline">Dashboard</span>
              </button>
            )}

            <div>
              <h2 className="text-sm font-bold" style={{ color: '#642D40' }}>
                AutoMate Assistant
              </h2>
              <p className="mt-0.5 flex items-center gap-1.5 text-[10px]" style={{ color: '#897B80' }}>
                {activeTaskId ? (
                  <>
                    <span
                      className="inline-block h-1.5 w-1.5 rounded-full"
                      style={{
                        background:
                          socketStatus === 'connected'
                            ? '#43846A'
                            : socketStatus === 'error'
                              ? '#B94D65'
                              : '#C8A58C',
                      }}
                    />
                    Stream: {socketStatus}
                    {taskStatus ? ` · ${taskStatus.replace('_', ' ')}` : ''}
                  </>
                ) : (
                  'Your intelligent workspace'
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {isTaskActive && (
              <button
                onClick={() => void handleCancelTask()}
                className="flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition hover:bg-[#FCF3F5]"
                style={{ borderColor: '#EAD8DE', color: '#B94D65' }}
                title="Cancel running task"
              >
                <Square size={12} fill="currentColor" />
                Cancel
              </button>
            )}

            <div className="relative">
              <button
                onClick={() => setShowAgents(!showAgents)}
                className="flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium"
                style={{ borderColor: '#EEE3E5', color: '#642D40' }}
              >
                <Sparkles size={14} color="#B94D65" />
                {selectedAgent === 'DataAnalysis' ? 'Data Analysis' : selectedAgent}
                <ChevronDown size={14} />
              </button>

              {showAgents && (
                <div
                  className="absolute right-0 top-12 z-20 w-48 rounded-xl border bg-white p-2 shadow-lg"
                  style={{ borderColor: '#EEE3E5' }}
                >
                  {AVAILABLE_AGENTS.map((agent) => (
                    <button
                      key={agent}
                      onClick={() => {
                        setSelectedAgent(agent);
                        setShowAgents(false);
                      }}
                      className="w-full rounded-lg px-3 py-2 text-left text-xs hover:bg-[#FCF3F5]"
                      style={{
                        color: selectedAgent === agent ? '#642D40' : '#897B80',
                        fontWeight: selectedAgent === agent ? 600 : 400,
                      }}
                    >
                      {agent === 'DataAnalysis' ? 'Data Analysis' : agent}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              className="rounded-lg p-2 hover:bg-[#F8F3F2]"
              aria-label="More options"
            >
              <MoreHorizontal size={19} color="#897B80" />
            </button>
          </div>
        </header>

        {/* Messages */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {messages.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center px-5 py-10">
              <div
                className="mb-6 flex h-16 w-16 items-center justify-center rounded-2xl"
                style={{
                  background: '#F7E8EC',
                  color: '#642D40',
                }}
              >
                <Sparkles size={29} />
              </div>

              <p
                className="mb-2 text-xs font-semibold tracking-[2px]"
                style={{ color: '#B94D65' }}
              >
                YOUR AI WORKSPACE
              </p>

              <h1
                className="text-center text-2xl font-bold tracking-tight md:text-3xl"
                style={{ color: '#4E2031' }}
              >
                What can I help you with?
              </h1>

              <p
                className="mt-3 max-w-md text-center text-xs leading-6 md:text-sm"
                style={{ color: '#897B80' }}
              >
                Describe your idea, give an instruction or tell me
                what you want to accomplish. Let&apos;s get things done.
              </p>

              <div className="mt-9 grid w-full max-w-2xl grid-cols-1 gap-3 sm:grid-cols-2">
                {suggestions.map((item) => {
                  const Icon = item.icon;

                  return (
                    <button
                      key={item.title}
                      onClick={() => startSuggestion(item.prompt, item.agent)}
                      className="group rounded-2xl border bg-white p-4 text-left transition hover:-translate-y-0.5 hover:shadow-md"
                      style={{ borderColor: '#EEE3E5' }}
                    >
                      <div className="mb-3 flex items-center justify-between">
                        <div
                          className="flex h-9 w-9 items-center justify-center rounded-xl"
                          style={{ background: '#F7E8EC', color: '#642D40' }}
                        >
                          <Icon size={18} />
                        </div>
                        <ArrowUp
                          size={15}
                          color="#B9A8AE"
                          className="rotate-45 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                        />
                      </div>
                      <p className="text-xs font-semibold" style={{ color: '#4E2031' }}>
                        {item.title}
                      </p>
                      <p
                        className="mt-1 text-[10px] leading-5"
                        style={{ color: '#897B80' }}
                      >
                        {item.description}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="mx-auto w-full max-w-3xl flex-1 space-y-5 px-5 py-8 md:px-8">
              {messages.map((message) => (
                <div
                  key={message.id}
                  className={`flex gap-3 ${
                    message.role === 'user' ? 'justify-end' : 'justify-start'
                  }`}
                >
                  {message.role !== 'user' && (
                    <div
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
                      style={{
                        background: message.role === 'error' ? '#B94D65' : '#642D40',
                      }}
                    >
                      {message.role === 'error' ? (
                        <AlertCircle size={17} color="white" />
                      ) : (
                        <Bot size={17} color="white" />
                      )}
                    </div>
                  )}

                  <div
                    className="max-w-[85%] whitespace-pre-wrap rounded-2xl px-4 py-3 text-sm leading-6"
                    style={{
                      background:
                        message.role === 'user'
                          ? '#642D40'
                          : message.role === 'error'
                            ? '#FCF3F5'
                            : '#FFFFFF',
                      color:
                        message.role === 'user'
                          ? '#FFFFFF'
                          : message.role === 'error'
                            ? '#642D40'
                            : '#30252A',
                      border:
                        message.role === 'user'
                          ? 'none'
                          : message.role === 'error'
                            ? '1px solid #EAD8DE'
                            : '1px solid #EEE3E5',
                    }}
                  >
                    {message.content}
                  </div>

                  {message.role === 'user' && (
                    <div
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[10px] font-bold"
                      style={{ background: '#F7E8EC', color: '#642D40' }}
                    >
                      {userInitials}
                    </div>
                  )}
                </div>
              ))}

              {/* Execution plan & live step progress */}
              {(steps.length > 0 || isTaskActive) && (
                <div
                  className="rounded-2xl border bg-white p-4"
                  style={{ borderColor: '#EEE3E5' }}
                >
                  <div className="mb-3 flex items-center justify-between">
                    <p
                      className="text-xs font-semibold"
                      style={{ color: '#642D40' }}
                    >
                      Execution Progress
                    </p>
                    <span
                      className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-semibold capitalize"
                      style={{ background: '#F7E8EC', color: '#642D40' }}
                    >
                      {isTaskActive && (
                        <Loader2 size={10} className="animate-spin" />
                      )}
                      {taskStatus?.replace('_', ' ') || 'queued'}
                    </span>
                  </div>

                  {steps.length === 0 ? (
                    <p className="text-xs" style={{ color: '#897B80' }}>
                      Planning steps with the orchestrator...
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {steps.map((step) => (
                        <div
                          key={step.stepIndex}
                          className="flex items-start justify-between gap-3 rounded-xl border px-3 py-2 text-xs"
                          style={{
                            borderColor: '#EEE3E5',
                            background: '#FCFAFA',
                          }}
                        >
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold" style={{ color: '#4E2031' }}>
                              {step.stepIndex + 1}. {step.title}
                            </p>
                            <p className="mt-0.5 text-[10px]" style={{ color: '#897B80' }}>
                              Agent: {step.agent}
                              {step.toolName ? ` · Tool: ${step.toolName}` : ''}
                            </p>
                            {step.outputSummary && (
                              <p className="mt-1 text-[11px]" style={{ color: '#30252A' }}>
                                {step.outputSummary}
                              </p>
                            )}
                            {step.error && (
                              <p className="mt-1 text-[11px]" style={{ color: '#B94D65' }}>
                                {step.error}
                              </p>
                            )}
                          </div>
                          <span
                            className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium capitalize"
                            style={{
                              background:
                                step.status === 'completed'
                                  ? '#EAF3ED'
                                  : step.status === 'failed'
                                    ? '#FCF3F5'
                                    : '#F7E8EC',
                              color:
                                step.status === 'completed'
                                  ? '#43846A'
                                  : step.status === 'failed'
                                    ? '#B94D65'
                                    : '#642D40',
                            }}
                          >
                            {step.status === 'completed' && <CheckCircle2 size={10} />}
                            {step.status === 'running' && (
                              <Loader2 size={10} className="animate-spin" />
                            )}
                            {step.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Inline HITL Approval Card */}
              {pendingApproval && (
                <div
                  className="rounded-2xl border p-4 shadow-sm"
                  style={{ borderColor: '#B94D65', background: '#FCF3F5' }}
                >
                  <div className="flex items-start gap-3">
                    <div
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
                      style={{ background: '#F7E8EC', color: '#B94D65' }}
                    >
                      <ShieldAlert size={18} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-bold" style={{ color: '#4E2031' }}>
                        Approval Required ({pendingApproval.riskLevel.toUpperCase()} risk)
                      </p>
                      <p className="mt-1 text-xs leading-5" style={{ color: '#30252A' }}>
                        {pendingApproval.summary}
                      </p>
                      <p className="mt-1 text-[10px]" style={{ color: '#897B80' }}>
                        Action: {pendingApproval.actionType} · Expires{' '}
                        {new Date(pendingApproval.expiresAt).toLocaleTimeString()}
                      </p>

                      <input
                        type="text"
                        value={approvalNote}
                        onChange={(e) => setApprovalNote(e.target.value)}
                        placeholder="Optional decision note..."
                        className="mt-3 w-full rounded-lg border bg-white px-3 py-2 text-xs outline-none"
                        style={{ borderColor: '#EAD8DE' }}
                      />

                      <div className="mt-3 flex flex-wrap gap-2">
                        <button
                          disabled={approvalBusy}
                          onClick={() => void handleApproval('approved')}
                          className="rounded-lg px-4 py-2 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
                          style={{ background: '#642D40' }}
                        >
                          Approve
                        </button>
                        <button
                          disabled={approvalBusy}
                          onClick={() => void handleApproval('rejected')}
                          className="rounded-lg border bg-white px-4 py-2 text-xs font-semibold transition hover:bg-[#F7E8EC] disabled:opacity-50"
                          style={{ borderColor: '#EAD8DE', color: '#B94D65' }}
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {(actionError || socketError) && (
                <div
                  className="rounded-xl border px-4 py-3 text-xs"
                  style={{
                    borderColor: '#EAD8DE',
                    background: '#FCF3F5',
                    color: '#642D40',
                  }}
                >
                  {actionError || socketError}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Composer */}
        <div className="shrink-0 px-4 pb-5 pt-3 md:px-8 md:pb-7">
          <div className="mx-auto max-w-3xl">
            <div
              className="rounded-2xl border bg-white p-3 shadow-sm"
              style={{ borderColor: '#EAD8DE' }}
            >
              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  e.target.style.height = 'auto';
                  e.target.style.height = `${Math.min(e.target.scrollHeight, 130)}px`;
                }}
                onKeyDown={handleKeyDown}
                placeholder="Message AutoMate AI..."
                rows={2}
                className="max-h-[130px] min-h-[52px] w-full resize-none bg-transparent px-2 py-2 text-sm outline-none placeholder:text-[#B2A5A9]"
              />

              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <button
                    className="rounded-lg p-2 transition hover:bg-[#F8F3F2]"
                    aria-label="Attach dataset"
                    title="Upload datasets from the Data Analysis tab on the Dashboard"
                    onClick={onBack}
                  >
                    <Paperclip size={17} color="#897B80" />
                  </button>

                  <span
                    className="hidden items-center gap-1 text-[10px] sm:flex"
                    style={{ color: '#A08F95' }}
                  >
                    <Command size={11} /> Enter to send
                  </span>
                </div>

                <button
                  onClick={() => void sendMessage()}
                  disabled={!input.trim() || submitting}
                  className="flex h-9 w-9 items-center justify-center rounded-xl text-white transition disabled:cursor-not-allowed disabled:opacity-40"
                  style={{ background: '#642D40' }}
                  aria-label="Send message"
                >
                  {submitting ? (
                    <Loader2 size={17} className="animate-spin" />
                  ) : (
                    <ArrowUp size={19} />
                  )}
                </button>
              </div>
            </div>

            <p
              className="mt-3 text-center text-[10px]"
              style={{ color: '#A08F95' }}
            >
              AutoMate AI can make mistakes. Review important actions before approving.
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}

export default AIAssistant;
