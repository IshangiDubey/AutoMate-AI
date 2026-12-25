import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ToolError } from '../../types.js';

export type DnsResolver = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

async function defaultDnsResolver(
  hostname: string,
): Promise<Array<{ address: string; family: number }>> {
  return lookup(hostname, { all: true, verbatim: true });
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }

  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 "this" network
  if (a === 10) return true; // RFC 1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // Loopback
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 192 && b === 0 && parts[2] === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isPrivateIpv6(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0];
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
  if (
    normalized.startsWith('fe8') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb')
  ) {
    return true; // Link-local fe80::/10
  }
  if (normalized.startsWith('ff')) return true; // Multicast

  // IPv4-mapped IPv6 address (::ffff:a.b.c.d)
  const mappedPrefix = '::ffff:';
  if (normalized.startsWith(mappedPrefix)) {
    const tail = normalized.slice(mappedPrefix.length);
    if (isIP(tail) === 4) {
      return isPrivateIpv4(tail);
    }
    return true;
  }

  return false;
}

export function isBlockedIpAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateIpv4(address);
  if (version === 6) return isPrivateIpv6(address);
  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);

/**
 * Validates that a URL is strictly public HTTP(S) and does not resolve to
 * loopback, private, link-local, metadata, or reserved IP addresses.
 */
export async function validateSafeExternalUrl(
  rawUrl: string,
  dnsResolver: DnsResolver = defaultDnsResolver,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ToolError(`Invalid URL: "${rawUrl}".`, {
      code: 'TOOL_INPUT_INVALID',
      statusCode: 400,
      retryable: false,
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ToolError(
      `Unsupported protocol "${parsed.protocol}". Only http: and https: are allowed.`,
      {
        code: 'SSRF_BLOCKED',
        statusCode: 403,
        retryable: false,
      },
    );
  }

  if (parsed.username || parsed.password) {
    throw new ToolError('Embedded URL credentials are not allowed.', {
      code: 'SSRF_BLOCKED',
      statusCode: 403,
      retryable: false,
    });
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !hostname ||
    BLOCKED_HOSTNAMES.has(hostname) ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new ToolError(`Access to internal hostname "${hostname}" is blocked.`, {
      code: 'SSRF_BLOCKED',
      statusCode: 403,
      retryable: false,
    });
  }

  if (isIP(hostname) !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new ToolError(`Access to private/reserved IP "${hostname}" is blocked.`, {
        code: 'SSRF_BLOCKED',
        statusCode: 403,
        retryable: false,
      });
    }
    return parsed;
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await dnsResolver(hostname);
  } catch (err) {
    throw new ToolError(
      `Unable to resolve hostname "${hostname}".`,
      {
        code: 'TOOL_EXECUTION_FAILED',
        statusCode: 502,
        retryable: true,
        cause: err,
      },
    );
  }

  if (resolved.length === 0) {
    throw new ToolError(`Hostname "${hostname}" resolved to no IP addresses.`, {
      code: 'TOOL_EXECUTION_FAILED',
      statusCode: 502,
      retryable: true,
    });
  }

  for (const record of resolved) {
    if (isBlockedIpAddress(record.address)) {
      throw new ToolError(
        `Hostname "${hostname}" resolved to a blocked private/reserved IP address.`,
        {
          code: 'SSRF_BLOCKED',
          statusCode: 403,
          retryable: false,
        },
      );
    }
  }

  return parsed;
}
