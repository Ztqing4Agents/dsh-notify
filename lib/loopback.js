/**
 * Loopback + Origin guard shared by every `/api/dsh-notify/*` route.
 *
 * Host 0.4.0-rc.1 facts (read from `app.asar`, verified on an isolated `dsh web`):
 *   - `dsh-host-webserver` dispatches a matched route only after `webserver/authorize`.
 *   - `dsh-client-connection` listens on `webserver/authorize` with a bail hook that
 *     refuses any request whose `Host` is not loopback/trusted or whose `Origin` is
 *     not same-authority `http(s)` — so a direct `Origin: dsh-app://app` request to
 *     `dsh web` is answered 403 by the host before a plugin route runs.
 *   - Route `auth` defaults to `'required'`; without a live Peer (token cookie) the
 *     host answers 401/503. `auth: 'anonymous'` skips only the Peer check, the
 *     connection trust fence above still applies.
 *   - The DSH Desktop main process forwards `dsh-app://app` requests for us to the owned
 *     Host by `fetch()`, dropping `Host`, `Origin`, `Cookie`, `Sec-Fetch-Site` and
 *     setting the private desktop cookie. Those forwarded requests therefore reach a
 *     route with no `Origin` header and a loopback socket.
 *   - Official host routes are split: `/api` (`client-connection`) and owner-only routes
 *     (`host-open-in-app`, inspector) use `auth: 'required'`; bundle/static routes use
 *     `auth: 'anonymous'`. The Phase 0 probe used `auth: 'anonymous'`.
 *
 * This plugin mounts every route with `auth: 'anonymous'` and, in addition, registers a
 * prepended `webserver/authorize` listener that admits `Origin: dsh-app://app` and
 * loopback origins for its own `/api/dsh-notify/*` paths only (the host fence would
 * otherwise reject the custom-scheme Origin before our guard runs). Authorization is
 * then entirely the route guard below:
 *
 *   request fence:  loopback socket (127/8, ::1, ::ffff:127.x) AND no proxy header
 *                   (`X-Forwarded-For`, `CF-Connecting-IP`) AND a loopback/absent `Host`
 *                   AND `Sec-Fetch-Site` is not `cross-site`.
 *                   Rationale for proxy headers: a reverse proxy in front of the host
 *                   makes the socket address describe the proxy; such a request is
 *                   refused outright (403) instead of being trusted.
 *   write fence:    for mutating routes the `Origin` header, when present, must be a
 *                   loopback origin (`http://127.0.0.1[:port]`, `http://localhost[:port]`,
 *                   `http://[::1][:port]`) or exactly `dsh-app://app`; anything else → 403.
 *                   A missing `Origin` is allowed: the Desktop forwarder strips it, and
 *                   non-browser local clients do not send one; the loopback socket + Host
 *                   fence already bind the request to this machine.
 */

/**
 * Whether an IPv4 dotted quad names the 127/8 range.
 * @param {string} value - dotted quad.
 * @returns {boolean} true for 127.0.0.0/8.
 */
function isIPv4Loopback(value) {
  const parts = value.split('.');
  if (parts.length !== 4 || parts[0] !== '127') return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/**
 * Whether a socket remote address names the loopback range.
 * @param {string|undefined} address - `req.socket.remoteAddress`.
 * @returns {boolean} true for 127/8, `::1`, and IPv4-mapped loopback.
 */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address === '') return false;
  const normalized = address.toLowerCase();
  if (normalized === '::1') return true;
  if (normalized.startsWith('::ffff:')) return isIPv4Loopback(normalized.slice(7));
  return isIPv4Loopback(normalized);
}

/**
 * Whether a hostname names the loopback authority.
 * @param {string} hostname - WHATWG hostname (`[::1]` keeps brackets).
 * @returns {boolean} true for localhost, [::1] and 127/8.
 */
export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string') return false;
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  return isIPv4Loopback(hostname);
}

/**
 * Whether a write request carries a proxy forwarding header.
 * @param {import('node:http').IncomingMessage} request - node request.
 * @returns {boolean} true when `x-forwarded-for` or `cf-connecting-ip` is present.
 */
export function isProxiedRequest(request) {
  const headers = request?.headers ?? {};
  return headers['x-forwarded-for'] !== undefined || headers['cf-connecting-ip'] !== undefined;
}

/**
 * Whether an `Origin` value is an allowed origin for a write.
 *
 * Allowed: exactly `dsh-app://app`; or an `http:` URL whose hostname is loopback
 * (any port, including none). Everything else — `null`, `https://` loopback,
 * unparsable values, other hosts — is refused.
 *
 * @param {unknown} origin - raw `req.headers.origin`.
 * @returns {boolean} true when the origin is allowed.
 */
export function isAllowedWriteOrigin(origin) {
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return false;
  if (origin === 'dsh-app://app') return true;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  // A path, query or fragment is not an Origin: reject anything beyond the authority.
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return false;
  return isLoopbackHostname(url.hostname);
}

/**
 * Request-level fence: loopback socket, no proxy header, loopback (or absent) Host, not cross-site.
 * @param {import('node:http').IncomingMessage} request - node request.
 * @returns {boolean} true when the request may reach a dsh-notify route.
 */
export function isLoopbackRequest(request) {
  if (!isLoopbackAddress(request?.socket?.remoteAddress)) return false;
  if (isProxiedRequest(request)) return false;
  const headers = request?.headers ?? {};
  const host = headers.host;
  if (host !== undefined) {
    let hostUrl;
    try {
      hostUrl = new URL(`http://${host}`);
    } catch {
      return false;
    }
    if (!isLoopbackHostname(hostUrl.hostname)) return false;
  }
  if (headers['sec-fetch-site'] === 'cross-site') return false;
  return true;
}

/**
 * Full guard decision for one request.
 *
 * @param {import('node:http').IncomingMessage} request - node request.
 * @param {{mutating?: boolean}} [options] - whether the route mutates state.
 * @returns {{ok: true} | {ok: false, code: 'E_FORBIDDEN', message: string}} decision.
 */
export function checkRequest(request, options = {}) {
  if (!isLoopbackAddress(request?.socket?.remoteAddress)) {
    return { ok: false, code: 'E_FORBIDDEN', message: 'loopback access only' };
  }
  if (isProxiedRequest(request)) {
    return { ok: false, code: 'E_FORBIDDEN', message: 'proxied requests are refused' };
  }
  if (!isLoopbackRequest(request)) {
    return { ok: false, code: 'E_FORBIDDEN', message: 'loopback access only' };
  }
  if (options.mutating === true) {
    const headers = request.headers ?? {};
    if (headers.origin !== undefined && !isAllowedWriteOrigin(headers.origin)) {
      return { ok: false, code: 'E_FORBIDDEN', message: 'cross-site write refused' };
    }
  }
  return { ok: true };
}

/**
 * Whether a request targets this plugin's route prefix (used by the `webserver/authorize` hook).
 * @param {unknown} pathname - URL pathname.
 * @returns {boolean} true for `/api/dsh-notify` itself or any path under it.
 */
export function isNotifyPath(pathname) {
  return typeof pathname === 'string' && (pathname === '/api/dsh-notify' || pathname.startsWith('/api/dsh-notify/'));
}
