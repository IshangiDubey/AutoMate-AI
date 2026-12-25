import { apiFetch } from './api';

export interface ConversationSummary {
  id: string;
  title: string;
  defaultAgent: string;
  lastMessageAt: string;
  createdAt: string;
}

export interface TaskSummary {
  completed: number;
  inProgress: number;
  pending: number;
  failed: number;
  total: number;
}

export interface TaskItem {
  id: string;
  conversationId?: string;
  objective: string;
  status: string;
  selectedAgents: string[];
  finalAnswer?: string | null;
  error?: string | null;
  createdAt: string;
  completedAt?: string | null;
}

export interface TaskStepItem {
  id?: string;
  stepIndex: number;
  title: string;
  agent: string;
  toolName?: string | null;
  requiresApproval?: boolean;
  status: string;
  outputSummary?: string | null;
  error?: string | null;
}

export interface ApprovalItem {
  id: string;
  taskId: string;
  stepIndex: number;
  actionType: string;
  toolId?: string | null;
  riskLevel: 'low' | 'medium' | 'high';
  summary: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  expiresAt: string;
  decisionNote?: string | null;
  createdAt?: string;
}

export interface StartTaskResponse {
  success: boolean;
  task: TaskItem;
  conversationId: string;
}

export interface TaskSnapshot {
  success: boolean;
  task: TaskItem;
  steps: TaskStepItem[];
  approvals?: ApprovalItem[];
}

export async function getConversations(): Promise<ConversationSummary[]> {
  const data = await apiFetch<{ success: boolean; conversations: ConversationSummary[] }>(
    '/conversations',
  );
  return data.conversations;
}

export async function createConversation(input?: {
  title?: string;
  defaultAgent?: string;
}): Promise<ConversationSummary> {
  const data = await apiFetch<{ success: boolean; conversation: ConversationSummary }>(
    '/conversations',
    {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    },
  );
  return data.conversation;
}

export async function getTaskSummary(): Promise<TaskSummary> {
  const data = await apiFetch<{ success: boolean; summary: TaskSummary }>(
    '/tasks/summary',
  );
  return data.summary;
}

export async function getRecentTasks(): Promise<TaskItem[]> {
  const data = await apiFetch<{ success: boolean; tasks: TaskItem[] }>('/tasks');
  return data.tasks;
}

export async function startTask(input: {
  objective: string;
  conversationId?: string;
  preferredAgent?: string;
}): Promise<StartTaskResponse> {
  return apiFetch<StartTaskResponse>('/tasks', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function getTaskSnapshot(taskId: string): Promise<TaskSnapshot> {
  return apiFetch<TaskSnapshot>(`/tasks/${encodeURIComponent(taskId)}`);
}

export async function cancelTask(taskId: string): Promise<TaskItem> {
  const data = await apiFetch<{ success: boolean; task: TaskItem }>(
    `/tasks/${encodeURIComponent(taskId)}/cancel`,
    { method: 'POST' },
  );
  return data.task;
}

export async function listApprovals(
  status?: ApprovalItem['status'],
): Promise<ApprovalItem[]> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  const data = await apiFetch<{ success: boolean; approvals: ApprovalItem[] }>(
    `/approvals${qs}`,
  );
  return data.approvals;
}

export async function submitApprovalDecision(
  approvalId: string,
  decision: 'approved' | 'rejected',
  note?: string,
): Promise<ApprovalItem> {
  const data = await apiFetch<{ success: boolean; approval: ApprovalItem }>(
    `/approvals/${encodeURIComponent(approvalId)}/decision`,
    {
      method: 'POST',
      body: JSON.stringify({
        decision,
        ...(note?.trim() ? { note: note.trim() } : {}),
      }),
    },
  );
  return data.approval;
}
