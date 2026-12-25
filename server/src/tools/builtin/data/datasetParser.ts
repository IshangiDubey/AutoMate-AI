import { createHash } from 'node:crypto';
import type { DatasetFormat } from '../../../models/index.js';
import { ToolError } from '../../types.js';

export type ColumnType =
  | 'number'
  | 'boolean'
  | 'date'
  | 'string'
  | 'mixed'
  | 'empty';

export interface ParsedDatasetResult {
  name: string;
  format: DatasetFormat;
  sizeBytes: number;
  contentHash: string;
  rowCount: number;
  columns: string[];
  columnTypes: Record<string, ColumnType>;
  rows: Array<Record<string, unknown>>;
  previewRows: Array<Record<string, unknown>>;
  lines: string[];
  warnings: string[];
}

const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,119}$/;

export function validateDatasetName(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ToolError('Dataset name must be a string.', {
      code: 'TOOL_INPUT_INVALID',
      statusCode: 400,
      retryable: false,
    });
  }

  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    /[\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.startsWith('.') ||
    !SAFE_NAME_PATTERN.test(trimmed)
  ) {
    throw new ToolError(
      `Invalid or unsafe dataset name "${raw}". Path separators, traversal, control characters, and leading dots are not allowed.`,
      {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
      },
    );
  }

  return trimmed;
}

export function validateDatasetSize(content: string, maxBytes: number): number {
  const sizeBytes = Buffer.byteLength(content, 'utf8');
  if (sizeBytes === 0 || !content.trim()) {
    throw new ToolError('Dataset content must not be empty.', {
      code: 'TOOL_INPUT_INVALID',
      statusCode: 400,
      retryable: false,
    });
  }

  if (sizeBytes > maxBytes) {
    throw new ToolError(
      `Dataset size (${sizeBytes} bytes) exceeds maximum allowed (${maxBytes} bytes).`,
      {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
      },
    );
  }

  return sizeBytes;
}

export function computeDatasetHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function parseCsvRecords(content: string): string[][] {
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  const text = content.replace(/^\uFEFF/, '');

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
      } else {
        field += ch;
      }
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      row.push(field);
      field = '';
      if (row.some((cell) => cell.length > 0)) {
        records.push(row);
      }
      row = [];
      if (text[i + 1] === '\n') {
        i += 1;
      }
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.some((cell) => cell.length > 0)) {
        records.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new ToolError('Malformed CSV: unterminated quoted field.', {
      code: 'TOOL_INPUT_INVALID',
      statusCode: 400,
      retryable: false,
    });
  }

  row.push(field);
  if (row.some((cell) => cell.length > 0)) {
    records.push(row);
  }

  return records;
}

function coerceScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (
    trimmed === '' ||
    trimmed.toLowerCase() === 'null' ||
    trimmed.toLowerCase() === 'na' ||
    trimmed.toLowerCase() === 'nan'
  ) {
    return null;
  }

  if (trimmed.toLowerCase() === 'true') return true;
  if (trimmed.toLowerCase() === 'false') return false;

  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return num;
    }
  }

  return trimmed;
}

function isFormulaRiskValue(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return /^[=+\-@\t\r]/.test(value) && Number.isNaN(Number(value));
}

function detectValueType(value: unknown): Exclude<ColumnType, 'mixed' | 'empty'> | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(trimmed)) {
      if (!Number.isNaN(Date.parse(trimmed))) return 'date';
    }
    return 'string';
  }
  return 'string';
}

export function inferColumnTypes(
  columns: string[],
  rows: Array<Record<string, unknown>>,
): Record<string, ColumnType> {
  const result: Record<string, ColumnType> = {};

  for (const col of columns) {
    const seen = new Set<Exclude<ColumnType, 'mixed' | 'empty'>>();
    for (const row of rows) {
      const t = detectValueType(row[col]);
      if (t) seen.add(t);
    }
    if (seen.size === 0) {
      result[col] = 'empty';
    } else if (seen.size === 1) {
      result[col] = Array.from(seen)[0];
    } else {
      result[col] = 'mixed';
    }
  }

  return result;
}

export function parseAndValidateDataset(input: {
  name: string;
  format: DatasetFormat;
  content: string;
  maxBytes: number;
  maxRows: number;
  previewLimit?: number;
}): ParsedDatasetResult {
  const name = validateDatasetName(input.name);
  const sizeBytes = validateDatasetSize(input.content, input.maxBytes);
  const contentHash = computeDatasetHash(input.content);
  const previewLimit = Math.min(20, Math.max(1, input.previewLimit ?? 5));
  const warnings: string[] = [];

  if (input.format === 'csv') {
    const records = parseCsvRecords(input.content);
    if (records.length === 0) {
      throw new ToolError('CSV dataset contains no header or data rows.', {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
      });
    }

    const headers = records[0].map((h, i) => h.trim() || `column_${i + 1}`);
    const dataRecords = records.slice(1);

    if (dataRecords.length === 0) {
      throw new ToolError('CSV dataset contains only a header row and no data rows.', {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
      });
    }

    if (dataRecords.length > input.maxRows) {
      throw new ToolError(
        `CSV dataset row count (${dataRecords.length}) exceeds maximum allowed (${input.maxRows}).`,
        {
          code: 'TOOL_INPUT_INVALID',
          statusCode: 400,
          retryable: false,
        },
      );
    }

    let mismatchedWidths = 0;
    let formulaCells = 0;
    let missingCells = 0;

    const rows: Array<Record<string, unknown>> = dataRecords.map((rec) => {
      if (rec.length !== headers.length) {
        mismatchedWidths += 1;
      }
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < headers.length; i++) {
        const rawCell = rec[i] ?? '';
        const val = coerceScalar(rawCell);
        if (val === null) missingCells += 1;
        if (isFormulaRiskValue(val)) formulaCells += 1;
        obj[headers[i]] = val;
      }
      return obj;
    });

    if (mismatchedWidths > 0) {
      warnings.push(`${mismatchedWidths} row(s) had inconsistent column counts and were padded/truncated.`);
    }
    if (missingCells > 0) {
      warnings.push(`Detected ${missingCells} missing/null cell(s).`);
    }
    if (formulaCells > 0) {
      warnings.push(
        `Detected ${formulaCells} cell(s) starting with formula-like characters (=, +, -, @); treated strictly as plain text.`,
      );
    }

    return {
      name,
      format: 'csv',
      sizeBytes,
      contentHash,
      rowCount: rows.length,
      columns: headers,
      columnTypes: inferColumnTypes(headers, rows),
      rows,
      previewRows: rows.slice(0, previewLimit),
      lines: [],
      warnings,
    };
  }

  if (input.format === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.content);
    } catch (err) {
      throw new ToolError(
        `Malformed JSON dataset: ${err instanceof Error ? err.message : 'invalid JSON'}`,
        {
          code: 'TOOL_INPUT_INVALID',
          statusCode: 400,
          retryable: false,
        },
      );
    }

    let rows: Array<Record<string, unknown>>;
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        throw new ToolError('JSON dataset array is empty.', {
          code: 'TOOL_INPUT_INVALID',
          statusCode: 400,
          retryable: false,
        });
      }
      rows = parsed.map((item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : { value: item },
      );
    } else if (parsed && typeof parsed === 'object') {
      rows = [parsed as Record<string, unknown>];
      warnings.push('Single JSON object wrapped as a 1-row dataset.');
    } else {
      throw new ToolError('JSON dataset must be an array or object.', {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
      });
    }

    if (rows.length > input.maxRows) {
      throw new ToolError(
        `JSON dataset row count (${rows.length}) exceeds maximum allowed (${input.maxRows}).`,
        {
          code: 'TOOL_INPUT_INVALID',
          statusCode: 400,
          retryable: false,
        },
      );
    }

    const colSet = new Set<string>();
    for (const row of rows) {
      for (const k of Object.keys(row)) {
        colSet.add(k);
      }
    }
    const columns = Array.from(colSet);

    return {
      name,
      format: 'json',
      sizeBytes,
      contentHash,
      rowCount: rows.length,
      columns,
      columnTypes: inferColumnTypes(columns, rows),
      rows,
      previewRows: rows.slice(0, previewLimit),
      lines: [],
      warnings,
    };
  }

  // TXT format
  const lines = input.content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    throw new ToolError('TXT dataset contains no non-empty lines.', {
      code: 'TOOL_INPUT_INVALID',
      statusCode: 400,
      retryable: false,
    });
  }

  if (lines.length > input.maxRows) {
    throw new ToolError(
      `TXT dataset line count (${lines.length}) exceeds maximum allowed (${input.maxRows}).`,
      {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
      },
    );
  }

  const rows = lines.map((line, index) => ({ lineNumber: index + 1, text: line }));
  return {
    name,
    format: 'txt',
    sizeBytes,
    contentHash,
    rowCount: lines.length,
    columns: ['lineNumber', 'text'],
    columnTypes: { lineNumber: 'number', text: 'string' },
    rows,
    previewRows: rows.slice(0, previewLimit),
    lines,
    warnings,
  };
}
