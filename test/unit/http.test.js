/**
 * lib/http.js (bounded body reader, JSON writer, withTimeout) and lib/shared/errors.js
 * (status table, RouteError, failure envelope).
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';

import { MAX_BODY_BYTES, canRespond, readJsonBody, withTimeout, writeJson } from '../../lib/http.js';
import { ERROR_STATUS, RouteError, describeError, fail, routeError, statusOf } from '../../lib/shared/errors.js';

/**
 * Build a fake IncomingMessage emitting the given chunks on demand.
 * @returns {EventEmitter & {push: (chunk: string) => void, finish: () => void}} request double.
 */
function requestDouble() {
  const req = new EventEmitter();
  req.push = (chunk) => req.emit('data', Buffer.from(chunk, 'utf8'));
  req.finish = () => req.emit('end');
  return req;
}

/**
 * Minimal ServerResponse double capturing what writeJson sets.
 * @returns {{response: object, captured: {status: number, headers: Record<string, string>, body: string, ended: boolean}}} response double.
 */
function responseDouble() {
  const captured = { status: 0, headers: /** @type {Record<string, string>} */ ({}), body: '', ended: false };
  const response = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name, value) { captured.headers[String(name).toLowerCase()] = String(value); },
    end(payload) {
      if (payload !== undefined) captured.body = String(payload);
      captured.ended = true;
      this.writableEnded = true;
    },
    set statusCode(value) { captured.status = value; },
    get statusCode() { return captured.status; },
  };
  return { response, captured };
}

describe('readJsonBody', () => {
  it('parses a JSON body and resolves null for an empty body', async () => {
    const req = requestDouble();
    const pending = readJsonBody(req);
    req.push('{"a":1}');
    req.finish();
    assert.deepEqual(await pending, { a: 1 });

    const empty = requestDouble();
    const pendingEmpty = readJsonBody(empty);
    empty.finish();
    assert.equal(await pendingEmpty, null);
  });

  it('rejects malformed JSON with 400 E_BAD_REQUEST', async () => {
    const req = requestDouble();
    const pending = readJsonBody(req);
    req.push('{oops');
    req.finish();
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'E_BAD_REQUEST');
      assert.equal(error.status, 400);
      return true;
    });
  });

  it('rejects a body over the byte cap with 413 E_PAYLOAD_TOO_LARGE', async () => {
    const req = requestDouble();
    const pending = readJsonBody(req, { maxBytes: 8 });
    req.push('12345678');
    req.push('9');
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'E_PAYLOAD_TOO_LARGE');
      assert.equal(error.status, 413);
      return true;
    });
    assert.equal(MAX_BODY_BYTES, 65536);
  });

  it('rejects with 408 E_REQUEST_TIMEOUT when the body stalls past the timeout', async () => {
    const req = requestDouble();
    const startedAt = Date.now();
    const pending = readJsonBody(req, { timeoutMs: 30 });
    // Never finish the body: only a partial chunk arrives.
    req.push('{"partial":');
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'E_REQUEST_TIMEOUT');
      assert.equal(error.status, 408);
      assert.equal(statusOf('E_REQUEST_TIMEOUT'), 408);
      return true;
    });
    assert.ok(Date.now() - startedAt >= 25, 'must wait for the timeout before rejecting');
    // A late end after the timeout is ignored (promise already settled).
    req.push('1}');
    req.finish();
  });

  it('rejects with 400 when the stream errors or aborts', async () => {
    const errored = requestDouble();
    const pendingError = readJsonBody(errored);
    errored.emit('error', new Error('socket reset'));
    await assert.rejects(pendingError, (error) => error.code === 'E_BAD_REQUEST' && /socket reset/.test(error.message));

    const aborted = requestDouble();
    const pendingAbort = readJsonBody(aborted);
    aborted.emit('aborted');
    await assert.rejects(pendingAbort, (error) => error.code === 'E_BAD_REQUEST');
  });
});

describe('writeJson and canRespond', () => {
  it('writes a JSON payload with no-store caching and content-length', () => {
    const { response, captured } = responseDouble();
    writeJson(response, 201, { ok: true });
    assert.equal(captured.status, 201);
    assert.equal(captured.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(captured.headers['cache-control'], 'no-store');
    assert.equal(captured.headers['x-content-type-options'], 'nosniff');
    assert.equal(captured.headers['content-length'], String(Buffer.byteLength('{"ok":true}')));
    assert.equal(captured.body, '{"ok":true}');
    assert.equal(captured.ended, true);
  });

  it('does not write twice and canRespond reports the state', () => {
    const { response, captured } = responseDouble();
    assert.equal(canRespond(response), true);
    writeJson(response, 200, { a: 1 });
    writeJson(response, 500, { a: 2 });
    assert.equal(captured.body, '{"a":1}');
    assert.equal(canRespond(response), false);
    assert.equal(canRespond({ headersSent: true, writableEnded: false, destroyed: false }), false);
    assert.equal(canRespond({ headersSent: false, writableEnded: false, destroyed: true }), false);
  });
});

describe('withTimeout', () => {
  it('returns the value when the promise fulfills in time', async () => {
    assert.deepEqual(await withTimeout(Promise.resolve('ok'), 50), { timedOut: false, value: 'ok' });
  });

  it('returns timedOut: true when the budget expires first and ignores a late value', async () => {
    const late = new Promise((resolve) => setTimeout(() => resolve('late'), 60));
    const outcome = await withTimeout(late, 15);
    assert.deepEqual(outcome, { timedOut: true, value: undefined });
    await new Promise((resolve) => setTimeout(resolve, 70));
  });

  it('rejects with the source error when it fails within the budget', async () => {
    await assert.rejects(withTimeout(Promise.reject(new Error('nope')), 50), /nope/);
    await assert.rejects(withTimeout(new Promise((_resolve, reject) => setTimeout(() => reject(new Error('slow fail')), 10)), 100), /slow fail/);
  });

  it('swallows a rejection that arrives after the timeout (no unhandled rejection)', async () => {
    const late = new Promise((_resolve, reject) => setTimeout(() => reject(new Error('late failure')), 30));
    assert.deepEqual(await withTimeout(late, 10), { timedOut: true, value: undefined });
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});

describe('errors', () => {
  it('maps every error code to its HTTP status, unknown codes to 500', () => {
    assert.equal(ERROR_STATUS.E_BAD_REQUEST, 400);
    assert.equal(ERROR_STATUS.E_BAD_QUERY, 400);
    assert.equal(ERROR_STATUS.E_FORBIDDEN, 403);
    assert.equal(ERROR_STATUS.E_METHOD_NOT_ALLOWED, 405);
    assert.equal(ERROR_STATUS.E_REQUEST_TIMEOUT, 408);
    assert.equal(ERROR_STATUS.E_PAYLOAD_TOO_LARGE, 413);
    assert.equal(ERROR_STATUS.E_INVALID_SETTINGS, 422);
    assert.equal(ERROR_STATUS.E_SETTINGS_IO, 500);
    assert.equal(ERROR_STATUS.E_INTERNAL, 500);
    assert.equal(ERROR_STATUS.E_NOT_IMPLEMENTED, 501);
    assert.equal(statusOf('E_FORBIDDEN'), 403);
    assert.equal(statusOf('E_UNKNOWN_THING'), 500);
    assert.equal(statusOf('toString'), 500);
  });

  it('RouteError and routeError carry code, status and message', () => {
    const error = routeError('E_INVALID_SETTINGS', 'events.failed: must be a boolean');
    assert.ok(error instanceof RouteError);
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'RouteError');
    assert.equal(error.code, 'E_INVALID_SETTINGS');
    assert.equal(error.status, 422);
    assert.equal(error.message, 'events.failed: must be a boolean');
    assert.equal(new RouteError('E_NOT_IMPLEMENTED', 'x').status, 501);
    assert.equal(new RouteError('E_CUSTOM', 'x').status, 500);
    assert.equal(new RouteError('E_CUSTOM', 'x', 418).status, 418);
  });

  it('fail builds the { ok: false, error: { code, message } } envelope', () => {
    assert.deepEqual(fail('E_FORBIDDEN', 'loopback access only'), { ok: false, error: { code: 'E_FORBIDDEN', message: 'loopback access only' } });
  });

  it('describeError returns the message for Errors and String() otherwise', () => {
    assert.equal(describeError(new Error('boom')), 'boom');
    assert.equal(describeError('plain'), 'plain');
    assert.equal(describeError(42), '42');
  });
});
