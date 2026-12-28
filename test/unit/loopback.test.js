/**
 * Loopback / Origin / proxy-header guard (pure functions).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  checkRequest,
  isAllowedWriteOrigin,
  isLoopbackAddress,
  isLoopbackHostname,
  isLoopbackRequest,
  isNotifyPath,
  isProxiedRequest,
} from '../../lib/loopback.js';

/**
 * Build a request-like object for the guard.
 * @param {{remoteAddress?: string, headers?: Record<string, string>}} [options] - socket and headers.
 * @returns {import('node:http').IncomingMessage} request double.
 */
function req(options = {}) {
  return /** @type {any} */ ({ socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' }, headers: options.headers ?? { host: '127.0.0.1:4000' } });
}

describe('isLoopbackAddress', () => {
  it('accepts 127/8, ::1 and IPv4-mapped loopback', () => {
    for (const address of ['127.0.0.1', '127.0.0.2', '127.255.255.254', '::1', '::ffff:127.0.0.1', '::FFFF:127.1.2.3']) {
      assert.equal(isLoopbackAddress(address), true, address);
    }
  });

  it('rejects non-loopback and malformed values', () => {
    for (const address of ['10.0.0.1', '192.168.1.5', '172.17.0.1', '0.0.0.0', '::', '::ffff:10.0.0.1', '127.0.0.256', '127.0.0', '127.0.0.1.1', 'localhost', '', undefined]) {
      assert.equal(isLoopbackAddress(/** @type {any} */ (address)), false, String(address));
    }
  });
});

describe('isLoopbackHostname', () => {
  it('accepts localhost, [::1] and 127/8', () => {
    for (const host of ['localhost', '[::1]', '127.0.0.1', '127.9.9.9']) assert.equal(isLoopbackHostname(host), true, host);
  });
  it('rejects other hosts', () => {
    for (const host of ['example.com', 'localhost.evil.com', '::1', '0.0.0.0', '10.0.0.1', '']) assert.equal(isLoopbackHostname(host), false, host);
  });
});

describe('isAllowedWriteOrigin', () => {
  it('accepts the exact dsh-app://app shell origin', () => {
    assert.equal(isAllowedWriteOrigin('dsh-app://app'), true);
  });

  it('accepts loopback http origins with or without a port, including IPv6', () => {
    for (const origin of ['http://127.0.0.1', 'http://127.0.0.1:5173', 'http://localhost', 'http://localhost:4000', 'http://[::1]', 'http://[::1]:1234', 'http://127.8.9.10:80']) {
      assert.equal(isAllowedWriteOrigin(origin), true, origin);
    }
  });

  it('rejects every other origin', () => {
    for (const origin of [
      'https://evil.example', 'http://evil.example', 'http://localhost.evil.example', 'http://127.0.0.1.evil.example',
      'null', '', undefined, null, 'file://', 'dsh-app://app/', 'dsh-app://other', 'DSH-APP://app',
      'https://127.0.0.1:4000', 'http://127.0.0.1:4000/path', 'http://127.0.0.1:4000?q=1', 'http://[::1]:x', 'not a url', 'http://0.0.0.0:4000',
    ]) {
      assert.equal(isAllowedWriteOrigin(origin), false, JSON.stringify(origin));
    }
  });
});

describe('isProxiedRequest', () => {
  it('flags X-Forwarded-For and CF-Connecting-IP', () => {
    assert.equal(isProxiedRequest(req({ headers: { host: '127.0.0.1:4000', 'x-forwarded-for': '127.0.0.1' } })), true);
    assert.equal(isProxiedRequest(req({ headers: { host: '127.0.0.1:4000', 'cf-connecting-ip': '127.0.0.1' } })), true);
    assert.equal(isProxiedRequest(req({ headers: { host: '127.0.0.1:4000' } })), false);
  });
});

describe('isLoopbackRequest', () => {
  it('admits a plain loopback request with a loopback Host', () => {
    assert.equal(isLoopbackRequest(req()), true);
    assert.equal(isLoopbackRequest(req({ headers: { host: 'localhost:4000' } })), true);
    assert.equal(isLoopbackRequest(req({ remoteAddress: '::1', headers: { host: '[::1]:4000' } })), true);
  });

  it('refuses non-loopback sockets', () => {
    assert.equal(isLoopbackRequest(req({ remoteAddress: '10.1.2.3' })), false);
  });

  it('refuses proxy headers even when the socket is loopback', () => {
    assert.equal(isLoopbackRequest(req({ headers: { host: '127.0.0.1:4000', 'x-forwarded-for': '127.0.0.1' } })), false);
    assert.equal(isLoopbackRequest(req({ headers: { host: '127.0.0.1:4000', 'cf-connecting-ip': '127.0.0.1' } })), false);
  });

  it('refuses a non-loopback Host header (DNS rebinding) and a cross-site fetch', () => {
    assert.equal(isLoopbackRequest(req({ headers: { host: 'evil.example' } })), false);
    assert.equal(isLoopbackRequest(req({ headers: { host: '127.0.0.1:4000', 'sec-fetch-site': 'cross-site' } })), false);
    assert.equal(isLoopbackRequest(req({ headers: { host: '127.0.0.1:4000', 'sec-fetch-site': 'same-origin' } })), true);
  });
});

describe('checkRequest', () => {
  it('admits clean reads and writes on loopback', () => {
    assert.deepEqual(checkRequest(req(), { mutating: false }), { ok: true });
    assert.deepEqual(checkRequest(req({ headers: { host: '127.0.0.1:4000', origin: 'http://127.0.0.1:4000' } }), { mutating: true }), { ok: true });
    assert.deepEqual(checkRequest(req({ headers: { host: '127.0.0.1:4000', origin: 'dsh-app://app' } }), { mutating: true }), { ok: true });
  });

  it('allows a write without Origin (Desktop forwarder strips it; non-browser local clients)', () => {
    assert.deepEqual(checkRequest(req({ headers: { host: '127.0.0.1:4000' } }), { mutating: true }), { ok: true });
  });

  it('refuses a write with a foreign Origin', () => {
    const decision = checkRequest(req({ headers: { host: '127.0.0.1:4000', origin: 'https://evil.example' } }), { mutating: true });
    assert.equal(decision.ok, false);
    if (!decision.ok) {
      assert.equal(decision.code, 'E_FORBIDDEN');
      assert.match(decision.message, /cross-site/);
    }
  });

  it('does not apply the Origin rule to reads', () => {
    assert.deepEqual(checkRequest(req({ headers: { host: '127.0.0.1:4000', origin: 'https://other.example' } }), { mutating: false }), { ok: true });
  });

  it('refuses proxy headers and non-loopback sockets on both reads and writes', () => {
    for (const mutating of [false, true]) {
      const proxied = checkRequest(req({ headers: { host: '127.0.0.1:4000', 'x-forwarded-for': '8.8.8.8' } }), { mutating });
      assert.equal(proxied.ok, false);
      if (!proxied.ok) assert.match(proxied.message, /proxied/);
      const cf = checkRequest(req({ headers: { host: '127.0.0.1:4000', 'cf-connecting-ip': '8.8.8.8' } }), { mutating });
      assert.equal(cf.ok, false);
      const remote = checkRequest(req({ remoteAddress: '192.168.0.5' }), { mutating });
      assert.equal(remote.ok, false);
      if (!remote.ok) assert.match(remote.message, /loopback/);
    }
  });
});

describe('isNotifyPath', () => {
  it('matches only the plugin prefix', () => {
    assert.equal(isNotifyPath('/api/dsh-notify'), true);
    assert.equal(isNotifyPath('/api/dsh-notify/health'), true);
    assert.equal(isNotifyPath('/api/dsh-notify/events'), true);
    assert.equal(isNotifyPath('/api/dsh-notify-other/health'), false);
    assert.equal(isNotifyPath('/api/skill-panel/health'), false);
    assert.equal(isNotifyPath('/'), false);
    assert.equal(isNotifyPath(undefined), false);
  });
});

describe('dsh-app origin facts (host 0.4.0-rc.1)', () => {
  it('the raw dsh-app origin is accepted by the plugin guard only because the Desktop forwarder strips Origin before the host sees it', () => {
    // Desktop main (lib/main.js forwardWebRequest): drops host/origin/cookie/sec-fetch-site, sets a private cookie.
    // So a forwarded request reaches the plugin handler with no Origin at all and a loopback socket.
    const forwarded = req({ headers: { host: '127.0.0.1:54765' } });
    assert.deepEqual(checkRequest(forwarded, { mutating: true }), { ok: true });
    // A direct non-forwarded request that still carries the shell origin passes the plugin guard;
    // the host's own webserver/authorize fence would answer 403 unless our prepended hook admitted it.
    const direct = req({ headers: { host: '127.0.0.1:54765', origin: 'dsh-app://app' } });
    assert.deepEqual(checkRequest(direct, { mutating: true }), { ok: true });
  });
});
