const API_URL =
  import.meta.env.VITE_API_URL?.replace(/\/+$/, '') ||
  'http://localhost:5000/api';

export interface HealthResponse {
  success: boolean;
  message: string;
  timestamp: string;
  uptimeSeconds?: number;
  requestId?: string;
  status?: {
    environment: string;
    llmProvider: string;
    llmProviderConfigured: boolean;
    databaseConfigured: boolean;
    databaseStatus?: 'connected' | 'connecting' | 'disconnected' | 'unconfigured';
    databaseConnected?: boolean;
    dockerSandboxEnabled: boolean;
  };
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(message: string, status: number, code = 'API_ERROR', details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(`${API_URL}${path}`, {
      ...options,
      credentials: 'include',
      headers,
    });
  } catch {
    throw new ApiError(
      'Unable to reach the AutoMate AI server. Make sure the backend is running.',
      0,
      'NETWORK_ERROR',
    );
  }

  const contentType = response.headers.get('content-type') ?? '';
  const data = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : null;

  if (!response.ok) {
    const errPayload = data?.error;
    throw new ApiError(
      errPayload?.message || `Request failed with status ${response.status}`,
      response.status,
      errPayload?.code || 'REQUEST_FAILED',
      errPayload?.details,
    );
  }

  return data as T;
}

export async function checkBackendHealth(): Promise<HealthResponse> {
  return apiFetch<HealthResponse>('/health');
}

export { API_URL };
