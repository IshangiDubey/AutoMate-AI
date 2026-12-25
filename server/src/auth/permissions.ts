export const DEFAULT_USER_SCOPES: Readonly<Record<'user' | 'admin', readonly string[]>> = Object.freeze({
  user: Object.freeze([
    'tools:read',
    'sandbox:execute',
    'artifacts:read',
    'artifacts:write',
    'research:read',
    'documents:read',
    'documents:write',
    'data:read',
    'data:write',
    'productivity:read',
    'productivity:write',
    'finance:read',
    'finance:write',
  ]),
  admin: Object.freeze([
    'tools:read',
    'sandbox:execute',
    'artifacts:read',
    'artifacts:write',
    'research:read',
    'documents:read',
    'documents:write',
    'data:read',
    'data:write',
    'productivity:read',
    'productivity:write',
    'finance:read',
    'finance:write',
    'security:read',
    'security:write',
    'admin:manage',
  ]),
});

export function normalizeScopes(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }

  return Array.from(
    new Set(
      raw
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && item.length <= 64),
    ),
  );
}

/**
 * Resolves effective scopes for a user:
 * - If an explicit scopes array is stored (including `[]` for a restricted account),
 *   return it verbatim (never auto-escalate).
 * - Only when `explicitScopes` is `undefined` (legacy user records/tokens issued
 *   before scope support), fall back to the role's baseline scopes.
 */
export function resolveEffectiveUserScopes(
  role: 'user' | 'admin',
  explicitScopes?: unknown,
): string[] {
  const normalized = normalizeScopes(explicitScopes);
  if (normalized !== undefined) {
    return normalized;
  }
  return [...DEFAULT_USER_SCOPES[role]];
}
