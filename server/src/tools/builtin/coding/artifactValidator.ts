import { createHash } from 'node:crypto';
import { ToolError } from '../../types.js';

const MAX_FILENAME_LENGTH = 120;
const MAX_DIRECTORY_DEPTH = 4;
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const RESERVED_WINDOWS_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

const SENSITIVE_FILENAME_PATTERNS = [
  /^\.env/i,
  /\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /^docker-compose(\..+)?\.ya?ml$/i,
  /^dockerfile$/i,
  /^\.git/i,
];

function rejectFilename(reason: string): never {
  throw new ToolError(`Unsafe artifact filename: ${reason}`, {
    code: 'TOOL_INPUT_INVALID',
    statusCode: 400,
    retryable: false,
  });
}

/**
 * Validates and normalizes a relative artifact filename.
 * Prevents path traversal, absolute paths, drive letters, backslashes,
 * null bytes, hidden dotfiles, reserved device names, and sensitive files.
 */
export function validateSafeFilename(raw: string): string {
  if (typeof raw !== 'string') {
    rejectFilename('filename must be a string.');
  }

  if (raw.includes('\0') || /[\x00-\x1f\x7f]/.test(raw)) {
    rejectFilename('control characters and null bytes are not allowed.');
  }

  if (raw !== raw.trim()) {
    rejectFilename('leading or trailing whitespace is not allowed.');
  }

  if (raw.length === 0 || raw.length > MAX_FILENAME_LENGTH) {
    rejectFilename(`length must be between 1 and ${MAX_FILENAME_LENGTH} characters.`);
  }

  if (raw.includes('\\')) {
    rejectFilename('backslashes are not allowed; use forward slashes.');
  }

  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    rejectFilename('absolute paths and drive letters are not allowed.');
  }

  if (raw.includes('//')) {
    rejectFilename('empty path segments are not allowed.');
  }

  const segments = raw.split('/');
  if (segments.length > MAX_DIRECTORY_DEPTH) {
    rejectFilename(`directory depth cannot exceed ${MAX_DIRECTORY_DEPTH} segments.`);
  }

  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      rejectFilename('path traversal segments are not allowed.');
    }

    if (segment.startsWith('.')) {
      rejectFilename('hidden files or directories are not allowed.');
    }

    if (!SAFE_SEGMENT_PATTERN.test(segment)) {
      rejectFilename(`invalid path segment "${segment}".`);
    }

    const baseWithoutExt = segment.split('.')[0].toLowerCase();
    if (RESERVED_WINDOWS_NAMES.has(baseWithoutExt)) {
      rejectFilename(`reserved system filename "${segment}" is not allowed.`);
    }

    for (const pattern of SENSITIVE_FILENAME_PATTERNS) {
      if (pattern.test(segment)) {
        rejectFilename(`sensitive filename "${segment}" is not allowed.`);
      }
    }
  }

  return segments.join('/');
}

export function validateArtifactSize(content: string, maxBytes: number): number {
  const sizeBytes = Buffer.byteLength(content, 'utf8');
  if (sizeBytes === 0) {
    throw new ToolError('Artifact content must not be empty.', {
      code: 'TOOL_INPUT_INVALID',
      statusCode: 400,
      retryable: false,
    });
  }
  if (sizeBytes > maxBytes) {
    throw new ToolError(
      `Artifact size (${sizeBytes} bytes) exceeds maximum allowed (${maxBytes} bytes).`,
      {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
      },
    );
  }
  return sizeBytes;
}

export function computeArtifactHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
