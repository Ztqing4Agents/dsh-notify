/**
 * HTTP client for the Host routes under `/api/dsh-notify/*`.
 *
 * Runs in the renderer over same-origin `fetch` with `cache: 'no-store'`. Errors carry
 * the Host envelope `{ ok: false, error: { code, message } }` in a typed `ApiError`.
 * The `fetch` implementation and the timer API are injectable for unit tests.
 */
import { guardRequest, REAL_TIMERS } from './timeout.ts';
import type {
  FetchLike,
  HealthResponse,
  PresenceReport,
  PresenceResponse,
  Settings,
  SettingsPatch,
  StreamPayload,
  TestResponse,
  TestTrigger,
  TimerApi,
} from './types.ts';

/** Route prefix owned by the plugin. */
export const API_BASE = '/api/dsh-notify';

/** Long-Poll server wait, in seconds (Host clamps to 25). */
export const LONG_POLL_SECONDS = 25;

/** Client-side hard timeout for one Long-Poll request, in milliseconds. */
export const LONG_POLL_TIMEOUT_MS = 35_000;

/** Per-request timeout for ordinary JSON calls, in milliseconds. */
export const REQUEST_TIMEOUT_MS = 15_000;

/** Typed failure raised for any non-2xx response or malformed payload. */
export class ApiError extends Error {
  /** Machine-readable code (`E_NOT_IMPLEMENTED`, `HTTP_501`, ...). */
  readonly code: string;
  /** HTTP status, or 0 when the transport failed. */
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
  }
}

/** Dependencies of the API client. */
export interface ApiOptions {
  /** fetch implementation; defaults to the ambient global fetch on each call. */
  fetch?: FetchLike | undefined;
  /** Base URL prefix (same-origin by default). */
  base?: string | undefined;
  /** Timer API for request timeouts. */
  timers?: TimerApi | undefined;
  /** Timeout for non-Long-Poll calls. */
  requestTimeoutMs?: number | undefined;
  /** Timeout for Long-Poll calls. */
  longPollTimeoutMs?: number | undefined;
}

/** A JSON request helper bound to the configured options. */
function resolveFetch(options: ApiOptions): FetchLike {
  if (options.fetch !== undefined) return options.fetch;
  return (input: string, init?: RequestInit): Promise<Response> => globalThis.fetch(input, init);
}

/**
 * Parse a response body as JSON, returning null when it is not JSON.
 *
 * @param response - fetch response.
 * @returns parsed value, or null.
 */
async function readJson(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    if (text === '') return null;
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Extract the Host error envelope, or synthesize one from the status code.
 *
 * @param body - parsed body.
 * @param status - HTTP status.
 * @returns typed ApiError.
 */
export function toApiError(body: unknown, status: number): ApiError {
  if (typeof body === 'object' && body !== null) {
    const envelope = body as { error?: { code?: unknown; message?: unknown } };
    if (envelope.error !== undefined && typeof envelope.error === 'object' && envelope.error !== null) {
      const code = typeof envelope.error.code === 'string' ? envelope.error.code : `HTTP_${status}`;
      const message = typeof envelope.error.message === 'string' ? envelope.error.message : `HTTP ${status}`;
      return new ApiError(code, message, status);
    }
  }
  return new ApiError(`HTTP_${status}`, `HTTP ${status}`, status);
}

/**
 * Issue one JSON request with a bounded timeout, and throw ApiError on failure.
 *
 * @param options - client options.
 * @param method - HTTP method.
 * @param path - route suffix (e.g. `/health`).
 * @param body - optional JSON body.
 * @param timeoutMs - request timeout.
 * @param signal - optional external cancellation.
 * @returns parsed payload.
 */
async function requestJson(
  options: ApiOptions,
  method: 'GET' | 'POST',
  path: string,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const base = options.base ?? API_BASE;
  const timers = options.timers ?? REAL_TIMERS;
  const guard = guardRequest(timeoutMs, signal, timers);
  const init: RequestInit = {
    method,
    cache: 'no-store',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: guard.signal,
  };
  if (body === undefined) delete init.headers;
  try {
    const response = await resolveFetch(options)(`${base}${path}`, init);
    const payload = await readJson(response);
    if (!response.ok) throw toApiError(payload, response.status);
    if (payload === null || typeof payload !== 'object') {
      throw new ApiError('E_BAD_RESPONSE', `unexpected response from ${path}`, response.status);
    }
    return payload;
  } finally {
    guard.dispose();
  }
}

/** The API surface the runtime uses. */
export interface ApiClient {
  /** GET /health. */
  health(signal?: AbortSignal): Promise<HealthResponse>;
  /** GET /settings. */
  getSettings(signal?: AbortSignal): Promise<Settings>;
  /** POST /settings. */
  updateSettings(patch: SettingsPatch): Promise<Settings>;
  /**
   * GET /events: one Long-Poll request. `after` is the last seen seq; `boot` is the bootId
   * the cursor belongs to (empty on the very first request).
   */
  events(after: number, boot: string, signal?: AbortSignal): Promise<StreamPayload>;
  /** POST /presence. */
  reportPresence(report: PresenceReport, signal?: AbortSignal): Promise<PresenceResponse>;
  /** POST /focus; may reject with ApiError(501) which callers tolerate silently. */
  focus(): Promise<void>;
  /** POST /test. */
  triggerTest(trigger: TestTrigger): Promise<TestResponse>;
}

/**
 * Create the API client.
 *
 * @param options - injectable fetch / base / timers.
 * @returns the API client.
 */
export function createApi(options: ApiOptions = {}): ApiClient {
  return {
    async health(signal?: AbortSignal): Promise<HealthResponse> {
      return (await requestJson(options, 'GET', '/health', undefined, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, signal)) as HealthResponse;
    },
    async getSettings(signal?: AbortSignal): Promise<Settings> {
      return (await requestJson(options, 'GET', '/settings', undefined, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, signal)) as Settings;
    },
    async updateSettings(patch: SettingsPatch): Promise<Settings> {
      return (await requestJson(options, 'POST', '/settings', patch, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)) as Settings;
    },
    async events(after: number, boot: string, signal?: AbortSignal): Promise<StreamPayload> {
      const query = `after=${String(after)}&boot=${encodeURIComponent(boot)}&timeout=${String(LONG_POLL_SECONDS)}`;
      return (await requestJson(
        options,
        'GET',
        `/events?${query}`,
        undefined,
        options.longPollTimeoutMs ?? LONG_POLL_TIMEOUT_MS,
        signal,
      )) as StreamPayload;
    },
    async reportPresence(report: PresenceReport, signal?: AbortSignal): Promise<PresenceResponse> {
      return (await requestJson(options, 'POST', '/presence', report, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, signal)) as PresenceResponse;
    },
    async focus(): Promise<void> {
      await requestJson(options, 'POST', '/focus', {}, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    },
    async triggerTest(trigger: TestTrigger): Promise<TestResponse> {
      return (await requestJson(options, 'POST', '/test', trigger, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)) as TestResponse;
    },
  };
}
