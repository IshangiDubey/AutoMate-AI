import { ToolError } from '../../types.js';

const ISO_CURRENCY_PATTERN = /^[A-Z]{3}$/;

/** Known ISO 4217 minor-unit exponents that differ from 2. */
const CURRENCY_EXPONENTS: Readonly<Record<string, number>> = {
  JPY: 0,
  KRW: 0,
  VND: 0,
  CLP: 0,
  BHD: 3,
  KWD: 3,
  OMR: 3,
  JOD: 3,
  TND: 3,
};

/** Subset of common ISO 4217 currency codes accepted for strict validation. */
export const COMMON_ISO_CURRENCIES = new Set([
  'INR',
  'USD',
  'EUR',
  'GBP',
  'JPY',
  'AUD',
  'CAD',
  'CHF',
  'CNY',
  'HKD',
  'SGD',
  'NZD',
  'SEK',
  'NOK',
  'DKK',
  'AED',
  'SAR',
  'QAR',
  'BHD',
  'KWD',
  'OMR',
  'ZAR',
  'BRL',
  'MXN',
  'KRW',
  'MYR',
  'THB',
  'IDR',
  'PHP',
  'VND',
  'PKR',
  'BDT',
  'LKR',
  'NPR',
]);

export function assertValidCurrency(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (!ISO_CURRENCY_PATTERN.test(normalized) || !COMMON_ISO_CURRENCIES.has(normalized)) {
    throw new ToolError(
      `Invalid or unsupported ISO 4217 currency code "${code}".`,
      {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
      },
    );
  }
  return normalized;
}

export function getCurrencyExponent(currency: string): number {
  const code = currency.trim().toUpperCase();
  return CURRENCY_EXPONENTS[code] ?? 2;
}

/**
 * Converts a decimal currency amount (string or number) into exact integer
 * minor units (e.g., paise for INR, cents for USD) using string arithmetic to
 * avoid IEEE-754 floating-point errors (e.g. `19.99 * 100 === 1998.9999999999998`).
 */
export function parseAmountToMinorUnits(
  amount: string | number,
  currency: string,
): number {
  const validCurrency = assertValidCurrency(currency);
  const exponent = getCurrencyExponent(validCurrency);

  const raw = typeof amount === 'number' ? String(amount) : amount.trim();
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    throw new ToolError(
      `Invalid monetary amount "${String(amount)}". Expected a positive decimal number.`,
      {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
      },
    );
  }

  const [wholePart, fracPart = ''] = raw.split('.');
  if (fracPart.length > exponent) {
    throw new ToolError(
      `Amount "${raw}" exceeds ${exponent} decimal place(s) allowed for ${validCurrency}.`,
      {
        code: 'TOOL_INPUT_INVALID',
        statusCode: 400,
        retryable: false,
      },
    );
  }

  const paddedFrac = fracPart.padEnd(exponent, '0');
  const combined = `${wholePart}${paddedFrac}`.replace(/^0+/, '') || '0';
  const minor = BigInt(combined);

  if (minor <= 0n) {
    throw new ToolError('Monetary amount must be greater than zero.', {
      code: 'TOOL_INPUT_INVALID',
      statusCode: 400,
      retryable: false,
    });
  }

  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ToolError('Monetary amount exceeds safe integer range.', {
      code: 'TOOL_INPUT_INVALID',
      statusCode: 400,
      retryable: false,
    });
  }

  return Number(minor);
}

/**
 * Formats integer minor units into an exact decimal string (no float division drift).
 */
export function formatMinorUnits(amountMinor: number, currency: string): string {
  const exponent = getCurrencyExponent(currency);
  const negative = amountMinor < 0;
  const absStr = String(Math.abs(Math.trunc(amountMinor)));

  if (exponent === 0) {
    return `${negative ? '-' : ''}${absStr}`;
  }

  const padded = absStr.padStart(exponent + 1, '0');
  const whole = padded.slice(0, padded.length - exponent);
  const frac = padded.slice(padded.length - exponent);
  return `${negative ? '-' : ''}${whole}.${frac}`;
}
