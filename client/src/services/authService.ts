import { apiFetch } from './api';

export interface UserPreferences {
  defaultAgent: string;
  requireApprovalForMediumRisk: boolean;
  defaultCurrency?: string;
}

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: 'user' | 'admin';
  scopes?: string[];
  preferences?: UserPreferences;
  createdAt?: string;
}

interface AuthResponse {
  success: boolean;
  user: AuthUser;
}

export async function registerUser(input: {
  name: string;
  email: string;
  password: string;
}): Promise<AuthUser> {
  const data = await apiFetch<AuthResponse>('/auth/register', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.user;
}

export async function loginUser(input: {
  email: string;
  password: string;
}): Promise<AuthUser> {
  const data = await apiFetch<AuthResponse>('/auth/login', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.user;
}

export async function logoutUser(): Promise<void> {
  await apiFetch<{ success: boolean }>('/auth/logout', {
    method: 'POST',
  });
}

export async function getCurrentUser(): Promise<AuthUser> {
  const data = await apiFetch<AuthResponse>('/auth/me');
  return data.user;
}

export async function updateUserPreferences(
  input: Partial<UserPreferences>,
): Promise<AuthUser> {
  const data = await apiFetch<AuthResponse>('/auth/preferences', {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return data.user;
}
