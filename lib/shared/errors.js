/**
 * Coded route errors and the failure envelope shared by every HTTP route.
 *
 * Success responses are plain JSON payloads (`health` carries `ok: true`);
 * failures always use `{ ok: false, error: { code, message } }`. `code` is an
 * `E_*` constant, `message` is an English developer note for logs and tests.
 */

/** HTTP status for every error code a route can answer with. */
export const ERROR_STATUS = Object.freeze({
  E_BAD_REQUEST: 400,
  E_BAD_QUERY: 400,
  E_FORBIDDEN: 403,
  E_NOT_FOUND: 404,
  E_METHOD_NOT_ALLOWED: 405,
  E_REQUEST_TIMEOUT: 408,
  E_PAYLOAD_TOO_LARGE: 413,
  E_INVALID_SETTINGS: 422,
  E_SETTINGS_IO: 500,
  E_INTERNAL: 500,
  E_NOT_IMPLEMENTED: 501,
});

/**
 * An error that already knows its route code and HTTP status.
 */
export class RouteError extends Error {
  /**
   * @param {string} code - one of the `E_*` codes.
   * @param {string} message - English developer note, never user-facing text.
   * @param {number} [status] - explicit HTTP status; defaults to the table entry.
   */
  constructor(code, message, status) {
    super(message);
    this.name = 'RouteError';
    this.code = code;
    this.status = typeof status === 'number' ? status : statusOf(code);
  }
}

/**
 * Look up the HTTP status for an error code.
 * @param {string} code - `E_*` constant.
 * @returns {number} the status, 500 for unknown codes.
 */
export function statusOf(code) {
  /** @type {Record<string, number>} */
  const table = ERROR_STATUS;
  return Object.hasOwn(table, code) && typeof table[code] === 'number' ? table[code] : 500;
}

/**
 * Build a coded route error.
 * @param {string} code - one of the `E_*` codes.
 * @param {string} message - English developer note.
 * @param {number} [status] - optional explicit status.
 * @returns {RouteError} the error.
 */
export function routeError(code, message, status) {
  return new RouteError(code, message, status);
}

/**
 * Failure envelope.
 * @param {string} code - `E_*` constant.
 * @param {string} message - English developer note.
 * @returns {{ok: false, error: {code: string, message: string}}} envelope.
 */
export function fail(code, message) {
  return { ok: false, error: { code, message } };
}

/**
 * Describe an arbitrary thrown value without leaking a stack.
 * @param {unknown} cause - whatever was thrown.
 * @returns {string} short description.
 */
export function describeError(cause) {
  if (cause instanceof Error) return cause.message;
  return String(cause);
}
