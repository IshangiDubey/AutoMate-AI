import { z } from 'zod';
import { ToolError, type ToolDefinition } from '../../types.js';
import { validateSafeExternalUrl, type DnsResolver } from './ssrfGuard.js';

export const fetchUrlInputSchema = z.object({
  url: z
    .string()
    .trim()
    .url('Please provide a valid HTTP(S) URL')
    .max(2048),
  maxBytes: z.number().int().min(1024).max(5 * 1024 * 1024).optional(),
});

export type FetchUrlInput = z.output<typeof fetchUrlInputSchema>;

export interface FetchUrlToolOptions {
  defaultMaxBytes?: number;
  maxRedirects?: number;
  dnsResolver?: DnsResolver;
  fetchImpl?: typeof fetch;
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean; byteLength: number }> {
  if (!response.body) {
    const raw = await response.text();
    const buf = Buffer.from(raw, 'utf8');
    if (buf.length > maxBytes) {
      return {
        text: buf.subarray(0, maxBytes).toString('utf8'),
        truncated: true,
        byteLength: maxBytes,
      };
    }
    return { text: raw, truncated: false, byteLength: buf.length };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      if (totalBytes + value.byteLength > maxBytes) {
        const remaining = maxBytes - totalBytes;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  return {
    text: Buffer.concat(chunks).toString('utf8'),
    truncated,
    byteLength: totalBytes,
  };
}

export function createFetchUrlTool(
  options: FetchUrlToolOptions = {},
): ToolDefinition<typeof fetchUrlInputSchema> {
  const defaultMaxBytes = options.defaultMaxBytes ?? 512 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  const dnsResolver = options.dnsResolver;
  const fetchFn = options.fetchImpl ?? fetch;

  return {
    id: 'research.fetch_url',
    name: 'Fetch Public URL',
    description:
      'Safely fetches readable text from a public HTTP(S) URL with SSRF protection, redirect validation, timeout enforcement, and byte limits.',
    inputSchema: fetchUrlInputSchema,
    riskLevel: 'medium',
    permissions: {
      allowedRoles: ['user', 'admin'],
      scopes: ['research:read'],
      requiresApproval: true,
      requiresSandbox: false,
      allowExternal: true,
      destructive: false,
      productionImpact: false,
    },
    timeoutMs: 15_000,
    async execute(input, context) {
      const maxBytes = Math.min(defaultMaxBytes, input.maxBytes ?? defaultMaxBytes);
      let currentUrl = input.url;
      let response: Response | null = null;

      for (let hop = 0; hop <= maxRedirects; hop++) {
        const validated = await validateSafeExternalUrl(currentUrl, dnsResolver);
        response = await fetchFn(validated.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: context.signal,
          headers: {
            Accept: 'text/html, text/plain, application/json;q=0.9',
            'User-Agent': 'AutoMateAI-ResearchAgent/1.0',
          },
        });

        if (
          response.status >= 300 &&
          response.status < 400 &&
          response.headers.get('location')
        ) {
          if (hop === maxRedirects) {
            throw new ToolError(
              `Exceeded maximum redirect limit (${maxRedirects}).`,
              {
                code: 'TOOL_EXECUTION_FAILED',
                statusCode: 502,
                retryable: false,
              },
            );
          }
          const location = response.headers.get('location')!;
          currentUrl = new URL(location, validated).toString();
          continue;
        }

        break;
      }

      if (!response) {
        throw new ToolError('No response received from target URL.', {
          code: 'TOOL_EXECUTION_FAILED',
          statusCode: 502,
          retryable: true,
        });
      }

      if (!response.ok) {
        return {
          success: false,
          outputSummary: `URL returned HTTP ${response.status}.`,
          output: { url: currentUrl, status: response.status },
          exitCode: response.status,
          error: `HTTP ${response.status} fetching ${currentUrl}`,
          errorCode: 'TOOL_EXECUTION_FAILED',
          retryable: response.status >= 500 || response.status === 429,
        };
      }

      const contentType = response.headers.get('content-type') ?? '';
      const allowedType =
        !contentType ||
        contentType.includes('text/') ||
        contentType.includes('application/json') ||
        contentType.includes('application/xml');

      if (!allowedType) {
        return {
          success: false,
          outputSummary: `Unsupported content type: ${contentType}`,
          error: `Unsupported content type "${contentType}". Only text/HTML/JSON/XML are supported.`,
          errorCode: 'TOOL_EXECUTION_FAILED',
          retryable: false,
        };
      }

      const bounded = await readBoundedText(response, maxBytes);
      const text = contentType.includes('text/html')
        ? stripHtmlToText(bounded.text)
        : bounded.text.trim();

      return {
        success: true,
        outputSummary: `Fetched ${bounded.byteLength} byte(s) from ${currentUrl}${bounded.truncated ? ' (truncated)' : ''}.`,
        output: {
          url: currentUrl,
          contentType,
          byteLength: bounded.byteLength,
          truncated: bounded.truncated,
          text,
        },
        exitCode: 0,
      };
    },
  };
}
