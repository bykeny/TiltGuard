/**
 * Uniform error envelope (§3) decoded into a typed client error.
 */

/**
 * Error `code` registry from §3, plus transport-level codes the server never
 * sends.
 */
export type ApiErrorCode =
  | 'VALIDATION_FAILED'
  | 'INVALID_CREDENTIALS'
  | 'TOKEN_EXPIRED'
  | 'REFRESH_REUSE_DETECTED'
  | 'PREMIUM_REQUIRED'
  | 'NOT_FOUND'
  | 'SESSION_ALREADY_ACTIVE'
  | 'EMAIL_TAKEN'
  | 'COOLDOWN_LOCK_ACTIVE'
  | 'RATE_LIMITED'
  | 'NETWORK_UNAVAILABLE'
  | 'UNKNOWN';

const KNOWN_CODES = new Set<string>([
  'VALIDATION_FAILED',
  'INVALID_CREDENTIALS',
  'TOKEN_EXPIRED',
  'REFRESH_REUSE_DETECTED',
  'PREMIUM_REQUIRED',
  'NOT_FOUND',
  'SESSION_ALREADY_ACTIVE',
  'EMAIL_TAKEN',
  'COOLDOWN_LOCK_ACTIVE',
  'RATE_LIMITED',
]);

/**
 * `details` is not one shape: validation errors send
 * `Record<string, string[]>`, while `SESSION_ALREADY_ACTIVE` and the 423 send
 * a flat object. It stays `unknown` and is read through the helpers below.
 */
type ErrorEnvelope = {
  error?: {
    code?: string;
    message?: string;
    traceId?: string;
    details?: unknown;
  };
};

const FALLBACK_MESSAGES: Partial<Record<ApiErrorCode, string>> = {
  INVALID_CREDENTIALS: 'Incorrect email or password.',
  VALIDATION_FAILED: 'Please check the details you entered.',
  EMAIL_TAKEN: 'That email is already registered.',
  RATE_LIMITED: 'Too many attempts. Wait a moment and try again.',
  NETWORK_UNAVAILABLE: 'Cannot reach the TiltGuard server. Check your connection.',
  UNKNOWN: 'Something went wrong. Please try again.',
};

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly traceId?: string;
  readonly details?: unknown;
  /** From `Retry-After`, when the server sent one (429, 503). */
  readonly retryAfterMs?: number;

  constructor(
    code: ApiErrorCode,
    message: string,
    status: number,
    traceId?: string,
    details?: unknown,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.traceId = traceId;
    this.details = details;
    this.retryAfterMs = retryAfterMs;
  }

  get isCooldownLock(): boolean {
    return this.status === 423 || this.code === 'COOLDOWN_LOCK_ACTIVE';
  }

  /**
   * True when the same request may succeed later: it never arrived, its answer
   * was lost, or the server was busy. Nothing has been decided about it.
   */
  get isTransient(): boolean {
    return (
      this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(details: unknown, key: string): string | null {
  if (!isRecord(details)) {
    return null;
  }
  const value = details[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** The 423 body identifies the lock and its deadlines, but not its strategy or start. */
export function readCooldownLock(error: ApiError): {
  cooldownId: string;
  unlockAtUtc: string;
  lockExpiresAtUtc: string;
  autoReleaseAtUtc: string;
} | null {
  const cooldownId = readString(error.details, 'cooldownId');
  const unlockAtUtc = readString(error.details, 'unlockAtUtc');
  const lockExpiresAtUtc = readString(error.details, 'lockExpiresAtUtc');
  const autoReleaseAtUtc = readString(error.details, 'autoReleaseAtUtc');

  return cooldownId && unlockAtUtc && lockExpiresAtUtc && autoReleaseAtUtc
    ? { cooldownId, unlockAtUtc, lockExpiresAtUtc, autoReleaseAtUtc }
    : null;
}

/** Flattens `VALIDATION_FAILED` details into one line of user-facing copy. */
export function readValidationMessage(error: ApiError): string | null {
  if (!isRecord(error.details)) {
    return null;
  }

  const messages: string[] = [];
  for (const value of Object.values(error.details)) {
    if (Array.isArray(value)) {
      messages.push(...value.filter((entry): entry is string => typeof entry === 'string'));
    } else if (typeof value === 'string') {
      messages.push(value);
    }
  }

  return messages.length > 0 ? messages.join(' ') : null;
}

/** Builds an `ApiError` from a non-2xx status and its (possibly absent) body. */
export function toApiError(status: number, body: unknown, retryAfterMs?: number): ApiError {
  const envelope = (body ?? {}) as ErrorEnvelope;
  const rawCode = envelope.error?.code ?? '';
  const code: ApiErrorCode = KNOWN_CODES.has(rawCode)
    ? (rawCode as ApiErrorCode)
    : 'UNKNOWN';
  const message =
    envelope.error?.message ?? FALLBACK_MESSAGES[code] ?? FALLBACK_MESSAGES.UNKNOWN!;

  return new ApiError(
    code,
    message,
    status,
    envelope.error?.traceId,
    envelope.error?.details,
    retryAfterMs
  );
}

/** The error shown when `fetch` itself never reached the server. */
export function networkError(): ApiError {
  return new ApiError(
    'NETWORK_UNAVAILABLE',
    FALLBACK_MESSAGES.NETWORK_UNAVAILABLE!,
    0
  );
}

/** Narrows any thrown value to user-facing copy. */
export function toErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'VALIDATION_FAILED') {
      return readValidationMessage(error) ?? error.message;
    }
    return error.message;
  }
  return FALLBACK_MESSAGES.UNKNOWN!;
}
