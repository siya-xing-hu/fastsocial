import { AccountRequestLimitError } from '../../configuration/request-limits.ts';

export type XAccountFailure =
  | { kind: 'authentication' | 'identity'; writeResultUncertain: boolean }
  | { kind: 'rate_limit'; retryAt: number | null; writeResultUncertain: boolean };

export class XRequestError extends Error {
  readonly writeResultUncertain: boolean;
  constructor(message: string, options?: ErrorOptions & { writeResultUncertain?: boolean }) {
    super(message, options);
    this.writeResultUncertain = options?.writeResultUncertain === true;
  }
}

export class XAuthenticationError extends XRequestError {}
export class XAccountIdentityError extends XRequestError {}
export class XRateLimitError extends XRequestError {
  readonly status = 429;
  readonly retryAt: number | null;
  constructor(retryAt: number | null, message = 'X 请求已限流') { super(message); this.retryAt = validRetryAt(retryAt); }
}

/** Classify explicit account failures only; target refusals and ambiguous errors stay unclassified. */
export function getXAccountFailure(error: unknown): XAccountFailure | undefined {
  const visited = new Set<Error>();
  let current = error, writeResultUncertain = false;
  while (current instanceof Error && !visited.has(current)) {
    visited.add(current);
    if (current instanceof XRequestError) writeResultUncertain ||= current.writeResultUncertain;
    if (current instanceof XRateLimitError)
      return { kind: 'rate_limit', retryAt: current.retryAt, writeResultUncertain };
    if (current instanceof AccountRequestLimitError) {
      const retryAt = Date.parse(current.resetsAt);
      return { kind: 'rate_limit', retryAt: Number.isFinite(retryAt) ? retryAt : null, writeResultUncertain };
    }
    if (current instanceof XAuthenticationError) return { kind: 'authentication', writeResultUncertain };
    if (current instanceof XAccountIdentityError) return { kind: 'identity', writeResultUncertain };
    current = current.cause;
  }
  return undefined;
}

interface XResponseError {
  code?: number | string;
  message?: string;
  extensions?: { code?: number | string };
}
const AUTHENTICATION_CODES = new Set([32, 89, 99, 215, 353]);

export function xResponseErrors(payload: unknown): XResponseError[] {
  if (!payload || typeof payload !== 'object') return [];
  const errors = (payload as { errors?: unknown }).errors;
  return Array.isArray(errors) ? errors.filter(error => error && typeof error === 'object' && !Array.isArray(error)) : [];
}

export function xResponseErrorCodes(payload: unknown): number[] {
  return xResponseErrors(payload).map(error => Number(error.code ?? error.extensions?.code)).filter(Number.isFinite);
}

export function xAuthenticationErrorMessage(payload: unknown): string | undefined {
  const error = xResponseErrors(payload).find(error => AUTHENTICATION_CODES.has(Number(error.code ?? error.extensions?.code)));
  return error ? (typeof error.message === 'string' && error.message ? error.message : 'X Cookie 已失效') : undefined;
}

export function xRateLimitRetryAt(headers: Headers): number | null {
  const reset = headers.get('x-rate-limit-reset'), retry = headers.get('retry-after');
  const resetAt = reset && /^\d+$/.test(reset) ? Number(reset) * 1000 : 0;
  // Retry-After is integer seconds or an HTTP date; Date.parse also accepts invalid numeric strings such as "-1".
  const retryAt = retry ? /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : /^[A-Za-z]/.test(retry) ? Date.parse(retry) : 0 : 0;
  const candidates = [resetAt, retryAt].filter(value => validRetryAt(value) !== null);
  return candidates.length ? Math.max(...candidates) : null;
}

function validRetryAt(value: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 8_640_000_000_000_000 ? value : null;
}
