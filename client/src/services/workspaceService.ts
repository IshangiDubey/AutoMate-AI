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
  objective: string;
  status: string;
  selectedAgents: string[];
  createdAt: string;
  completedAt?: string | null;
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
