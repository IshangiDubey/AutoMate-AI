import { apiFetch } from './api';

export interface AgentCapabilityInfo {
  name: string;
  description?: string;
  tools?: string[];
  supportedScopes?: string[];
}

export interface AgentsResponse {
  success: boolean;
  agents: AgentCapabilityInfo[];
  integrations: {
    searchProvider: string;
    searchConfigured: boolean;
  };
}

export interface ArtifactItem {
  id: string;
  taskId: string;
  filename: string;
  language: string;
  sizeBytes: number;
  verified: boolean;
  content?: string;
  createdAt: string;
}

export interface DatasetItem {
  id: string;
  name: string;
  format: 'csv' | 'json' | 'txt';
  sizeBytes: number;
  rowCount: number;
  columns: string[];
  warnings?: string[];
  createdAt: string;
}

export interface ProductivityItem {
  id: string;
  type: 'task' | 'reminder';
  title: string;
  description: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  dueAt: string | null;
  timezone: string | null;
  notificationStatus: string;
  tags: string[];
  createdAt: string;
}

export interface FinanceTransaction {
  id: string;
  type: 'income' | 'expense';
  amountMinor: number;
  amountFormatted: string;
  currency: string;
  category: string;
  paymentMethod: string;
  description: string;
  occurredAt: string;
  timezone: string;
}

export interface FinanceSummary {
  currency: string;
  window: string;
  totalIncomeMinor: number;
  totalIncomeFormatted: string;
  totalExpenseMinor: number;
  totalExpenseFormatted: string;
  netBalanceMinor: number;
  netBalanceFormatted: string;
  transactionCount: number;
}

export async function getAgents(): Promise<AgentsResponse> {
  return apiFetch<AgentsResponse>('/agents');
}

export async function getArtifacts(taskId?: string): Promise<ArtifactItem[]> {
  const qs = taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
  const data = await apiFetch<{ success: boolean; artifacts: ArtifactItem[] }>(
    `/artifacts${qs}`,
  );
  return data.artifacts;
}

export async function deleteArtifact(id: string): Promise<void> {
  await apiFetch<{ success: boolean }>(`/artifacts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function getDatasets(): Promise<DatasetItem[]> {
  const data = await apiFetch<{ success: boolean; datasets: DatasetItem[] }>(
    '/datasets',
  );
  return data.datasets;
}

export async function uploadDataset(input: {
  name: string;
  format: 'csv' | 'json' | 'txt';
  content: string;
}): Promise<DatasetItem> {
  const data = await apiFetch<{ success: boolean; dataset: DatasetItem }>(
    '/datasets',
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return data.dataset;
}

export async function deleteDataset(id: string): Promise<void> {
  await apiFetch<{ success: boolean }>(`/datasets/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function getProductivityItems(): Promise<ProductivityItem[]> {
  const data = await apiFetch<{ success: boolean; items: ProductivityItem[] }>(
    '/productivity',
  );
  return data.items;
}

export async function createProductivityItem(input: {
  type: 'task' | 'reminder';
  title: string;
  description?: string;
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  dueAt?: string | null;
  timezone?: string | null;
}): Promise<{ item: ProductivityItem; limitationNotice?: string }> {
  const data = await apiFetch<{
    success: boolean;
    item: ProductivityItem;
    limitationNotice?: string;
  }>('/productivity', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return { item: data.item, limitationNotice: data.limitationNotice };
}

export async function updateProductivityItem(
  id: string,
  patch: Partial<Pick<ProductivityItem, 'title' | 'status' | 'priority' | 'dueAt'>>,
): Promise<ProductivityItem> {
  const data = await apiFetch<{ success: boolean; item: ProductivityItem }>(
    `/productivity/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  );
  return data.item;
}

export async function deleteProductivityItem(id: string): Promise<void> {
  await apiFetch<{ success: boolean }>(`/productivity/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function getTransactions(currency?: string): Promise<FinanceTransaction[]> {
  const qs = currency ? `?currency=${encodeURIComponent(currency)}` : '';
  const data = await apiFetch<{
    success: boolean;
    transactions: FinanceTransaction[];
  }>(`/finance/transactions${qs}`);
  return data.transactions;
}

export async function createTransaction(input: {
  type: 'income' | 'expense';
  amount: string;
  currency?: string;
  category: string;
  paymentMethod?: string;
  description?: string;
  occurredAt: string;
  timezone?: string;
}): Promise<FinanceTransaction> {
  const data = await apiFetch<{
    success: boolean;
    transaction: FinanceTransaction;
  }>('/finance/transactions', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.transaction;
}

export async function deleteTransaction(id: string): Promise<void> {
  await apiFetch<{ success: boolean }>(
    `/finance/transactions/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
}

export async function getFinanceSummary(
  window: 'daily' | 'weekly' | 'monthly' = 'monthly',
  currency?: string,
): Promise<FinanceSummary> {
  const params = new URLSearchParams({ window });
  if (currency) params.set('currency', currency);
  const data = await apiFetch<{ success: boolean; summary: FinanceSummary }>(
    `/finance/summary?${params.toString()}`,
  );
  return data.summary;
}
