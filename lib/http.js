/**
 * HTTP plumbing shared by every route: bounded JSON body reader, JSON writer
 * with the `no-store` cache headers, and the failure envelope.
 */
import { BODY_READ_TIMEOUT_MS, MAX_BODY_BYTES } from './shared/constants.js';
import { routeError } from './shared/errors.js';

export { MAX_BODY_BYTES };

/**
 * Read a request body with a hard byte cap and a read timeout, then parse it as JSON.
 *
 * An oversized body is refused as soon as the cap is crossed (413 `E_PAYLOAD_TOO_LARGE`);
 * a body that stalls longer than `timeoutMs` is refused with 408 `E_REQUEST_TIMEOUT`.
 * An empty body resolves to `null`.
 *
 * @param {import('node:http').IncomingMessage} request - node request.
 * @param {{maxBytes?: number, timeoutMs?: number}} [options] - caps.
 * @returns {Promise<unknown>} parsed JSON value, or null for an empty body.
 */
export function readJsonBody(request, options = {}) {
  const maxBytes = Number.isInteger(options.maxBytes) && Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_BODY_BYTES;
  const timeoutMs = Number.isInteger(options.timeoutMs) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : BODY_READ_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    let settled = false;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    /**
     * @param {Error|null} error - failure, if any.
     * @param {unknown} [value] - parsed value.
     * @returns {void}
     */
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onAborted);
      if (error !== null) reject(error);
      else resolve(value);
    };
    /** @param {Buffer} chunk - data chunk. */
    const onData = (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        finish(routeError('E_PAYLOAD_TOO_LARGE', `body exceeds ${String(maxBytes)} bytes`));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw === '') {
        finish(null, null);
        return;
      }
      try {
        finish(null, JSON.parse(raw));
      } catch {
        finish(routeError('E_BAD_REQUEST', 'body is not valid JSON'));
      }
    };
    /** @param {Error} cause - stream error. */
    const onError = (cause) => finish(routeError('E_BAD_REQUEST', `body read failed: ${cause.message}`));
    const onAborted = () => finish(routeError('E_BAD_REQUEST', 'request aborted while reading body'));
    timer = setTimeout(() => {
      finish(routeError('E_REQUEST_TIMEOUT', `body was not completed within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
    request.on('aborted', onAborted);
  });
}

/**
 * Write one JSON response with `no-store` caching.
 * @param {import('node:http').ServerResponse} response - node response.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON-serializable payload.
 * @returns {void}
 */
export function writeJson(response, status, body) {
  if (response.headersSent || response.writableEnded) return;
  const payload = JSON.stringify(body);
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('content-length', Buffer.byteLength(payload));
  response.end(payload);
}

/**
 * Whether a response can still be written.
 * @param {import('node:http').ServerResponse} response - node response.
 * @returns {boolean} true before headers were sent and before it ended/was destroyed.
 */
export function canRespond(response) {
  return !response.headersSent && !response.writableEnded && !response.destroyed;
}

/**
 * Await one promise with a bounded time budget.
 *
 * Resolves to `{ timedOut: false, value }` when `promise` fulfills within `ms`,
 * `{ timedOut: true, value: undefined }` when the budget elapses first, and rejects
 * with the promise's own rejection if it fails within the budget. A late fulfillment
 * after the timeout is ignored; a late rejection is swallowed so it cannot surface
 * as an unhandled rejection.
 *
 * @template T
 * @param {Promise<T>} promise - the work to bound.
 * @param {number} ms - budget in milliseconds (0 or negative means "already expired").
 * @returns {Promise<{timedOut: false, value: T} | {timedOut: true, value: undefined}>} bounded outcome.
 */
export function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    // One handler pair on the source promise: its rejection is always observed here,
    // so a late rejection after the timeout never becomes an unhandled rejection, and
    // a rejection within the budget rejects the caller's promise with the same error.
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve({ timedOut: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        reject(error);
      },
    );
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true, value: undefined });
    }, Math.max(0, ms));
    if (settled && timer !== undefined) clearTimeout(timer);
  });
}
