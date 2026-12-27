/**
 * Transport primitive: one JSON request with a hard timeout, normalising every
 * failure mode into `ApiError`. No auth concerns live here — see `client.ts`.
 */
import { API_TIMEOUT_MS } from './config';
import { observeServerDate } from './clock';
import { networkError, toApiError } from './errors';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export type RequestOptions = {
  method?: HttpMethod;
  body?: unknown;
  /** Extra headers; `client.ts` uses this to inject the bearer token. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Overrides `API_TIMEOUT_MS`. */
  timeoutMs?: number;
};

export type HttpResult<T> = {
  status: number;
  data: T;
};

/** `Retry-After` is either a number of seconds or an HTTP date. */
function readRetryAfter(header: string | null): number | undefined {
  if (!header) {
    return undefined;
  }
  const seconds = Number(header);
  const delayMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delayMs) && delayMs > 0 ? delayMs : undefined;
}

/**
 * Issues the request and resolves with the parsed body on 2xx.
 *
 * Non-2xx throws `ApiError` so every caller can use one catch shape; the
 * status is preserved on the error for callers that branch on 409/423.
 */
export async function requestJson<T>(
  url: string,
  options: RequestOptions = {}
): Promise<HttpResult<T>> {
  const { method = 'GET', body, headers = {}, signal, timeoutMs = API_TIMEOUT_MS } = options;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  // An externally supplied signal (screen unmount) must also cancel the fetch.
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener('abort', onExternalAbort);

  const startedAt = Date.now();
  let response: Response;
  let raw: string;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    observeServerDate(response.headers.get('Date'), startedAt);
    // Read inside the timeout: a connection that dies mid-body would otherwise
    // hang the caller forever, or reject with something that is not an ApiError.
    raw = await response.text();
  } catch (error) {
    console.warn(`[api] ${method} ${url} failed:`, error);
    throw networkError();
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onExternalAbort);
  }

  // 204 and some error statuses carry no body, so parsing is best-effort.
  let parsed: unknown = null;
  if (raw.length > 0) {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      console.warn(`[api] malformed JSON from ${method} ${url}:`, error);
      // A 2xx that is not JSON did not come from the API: a captive portal or
      // proxy answered. Passing it on as an empty result would read as "no
      // active session", or as a refresh that returned no tokens.
      if (response.ok) {
        throw networkError();
      }
    }
  }

  if (!response.ok) {
    throw toApiError(response.status, parsed, readRetryAfter(response.headers.get('Retry-After')));
  }

  return { status: response.status, data: parsed as T };
}
