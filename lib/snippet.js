/**
 * Snippet extraction and Markdown cleaning for notification bodies.
 *
 * Real host API (0.4.0-rc.1, `dsh-session-query/src/index.ts`):
 *   - `ctx.sessionQuery.readTitle(sessionId, signal?): Promise<SessionTitleSnapshot | undefined>`
 *     where `SessionTitleSnapshot { title: string; messageSeqs: number[]; source: ...; eventSeq; updatedAt }`;
 *   - `ctx.sessionQuery.readSurface(sessionId): Promise<SessionSurfaceSnapshot>`
 *     where `SessionSurfaceSnapshot { session, inheritedEventCount, capturedThroughSeq, events: SurfaceEvent[] }`
 *     and `events` is in model-history order; the last `assistant/message` event carries
 *     `data.message = { role: 'assistant', content: [{ type: 'text', text }, ...] }`.
 *
 * The cleaning and truncation helpers are pure and unit-tested; the reader takes an
 * already-resolved `sessionQuery`-like object so it can be tested without a host.
 */
import { ENRICH_TIMEOUT_MS, MUTED_TITLE_CACHE_TTL_MS, MUTED_TITLE_CONCURRENCY, MUTED_TITLE_TIMEOUT_MS, SNIPPET_MAX_CHARS } from './shared/constants.js';
import { withTimeout } from './http.js';

/**
 * Clean one Markdown string for a one-line notification body.
 *
 * Strips ATX heading markers (`# `), bold/italic markers (`**`, `__`, `*`), inline
 * code backticks, fenced code fences, Markdown links/images (keeping the link text),
 * blockquote and list markers, then collapses all whitespace and truncates to `maxChars`.
 *
 * @param {unknown} input - raw Markdown text.
 * @param {number} [maxChars] - maximum output length, default 80.
 * @returns {string} cleaned, single-line plain text.
 */
export function cleanMarkdown(input, maxChars = SNIPPET_MAX_CHARS) {
  if (typeof input !== 'string' || input === '') return '';
  let text = input;
  // Fenced code blocks: keep the code text, drop the fences.
  text = text.replace(/```[^\n]*\n?/g, ' ').replace(/```/g, ' ');
  // Images `![alt](url)` → alt; links `[text](url)` → text.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Inline code backticks.
  text = text.replace(/`+/g, '');
  // Bold / italic markers.
  text = text.replace(/\*\*|__/g, '');
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1$2');
  // ATX headings at line starts.
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  // Blockquote markers and list bullets at line starts.
  text = text.replace(/^\s{0,3}>\s?/gm, '');
  text = text.replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, '');
  // Collapse whitespace (including newlines) to single spaces.
  text = text.replace(/\s+/g, ' ').trim();
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : SNIPPET_MAX_CHARS;
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

/**
 * Extract the last assistant text from a list of surface events.
 * Surface events: `user/message` has `data` = UserMessage; `assistant/message` has
 * `data = { turn, step, message: AssistantMessage { content: ContentBlock[] }, stream, usage? }`.
 * @param {unknown} events - surface events in model-history order.
 * @returns {string} the last non-empty assistant text, or ''.
 */
export function lastAssistantText(events) {
  if (!Array.isArray(events)) return '';
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (typeof event !== 'object' || event === null) continue;
    const record = /** @type {Record<string, unknown>} */ (event);
    if (record.type !== 'assistant/message') continue;
    const data = typeof record.data === 'object' && record.data !== null ? /** @type {Record<string, unknown>} */ (record.data) : null;
    const message = data !== null && typeof data.message === 'object' && data.message !== null ? /** @type {Record<string, unknown>} */ (data.message) : null;
    const content = message !== null && Array.isArray(message.content) ? message.content : [];
    const parts = [];
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue;
      const b = /** @type {Record<string, unknown>} */ (block);
      // Only visible `text` blocks count; `reasoning` blocks are intentionally skipped.
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '') parts.push(b.text);
    }
    if (parts.length > 0) return parts.join(' ');
  }
  return '';
}

/**
 * Read the display title for a session, defensively.
 * @param {unknown} sessionQuery - object exposing `readTitle`.
 * @param {string} sessionId - session id.
 * @returns {Promise<string>} the title, or '' when unavailable.
 */
export async function readSessionTitle(sessionQuery, sessionId) {
  if (typeof sessionQuery !== 'object' || sessionQuery === null) return '';
  const reader = /** @type {{readTitle?: (id: string) => Promise<unknown>}} */ (sessionQuery);
  if (typeof reader.readTitle !== 'function') return '';
  try {
    const snapshot = await reader.readTitle(sessionId);
    if (typeof snapshot !== 'object' || snapshot === null) return '';
    const title = /** @type {Record<string, unknown>} */ (snapshot).title;
    return typeof title === 'string' ? title : '';
  } catch {
    return '';
  }
}

/**
 * Shared session-title resolver: positive TTL cache + singleflight + independent budgets.
 *
 * `read` serves real-time notice enrichment with the short `enrichTimeoutMs` budget;
 * `resolveMany` serves `/health` with the longer per-id `MUTED_TITLE_TIMEOUT_MS` budget
 * and bounded concurrency. Empty / failed / timed-out results are never cached.
 *
 * @param {{getSessionQuery: () => unknown, ttlMs?: number, maxEntries?: number, defaultConcurrency?: number}} options - resolver options.
 * @returns {{read: (sessionId: string, opts?: {timeoutMs?: number}) => Promise<string>, resolveMany: (ids: readonly string[], opts?: {timeoutMs?: number, concurrency?: number}) => Promise<Record<string, string>>, clear: () => void}} resolver.
 */
export function createSessionTitleResolver(options) {
  const ttlMs = typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : MUTED_TITLE_CACHE_TTL_MS;
  const maxEntries = typeof options.maxEntries === 'number' && Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : 128;
  const defaultConcurrency = typeof options.defaultConcurrency === 'number' && Number.isInteger(options.defaultConcurrency) && options.defaultConcurrency > 0 ? options.defaultConcurrency : MUTED_TITLE_CONCURRENCY;
  /** @type {Map<string, {title: string, expiresAt: number}>} */
  const cache = new Map();
  /** @type {Map<string, Promise<string>>} */
  const inflight = new Map();

  /** @param {string} sessionId - session id; @returns {string} cached title or ''. */
  const cachedTitle = (sessionId) => {
    const hit = cache.get(sessionId);
    if (hit === undefined) return '';
    if (hit.expiresAt <= Date.now()) {
      cache.delete(sessionId);
      return '';
    }
    return hit.title;
  };
  /** @param {string} sessionId - session id; @param {string} title - cleaned non-empty title. */
  const store = (sessionId, title) => {
    if (title === '') return;
    if (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(sessionId, { title, expiresAt: Date.now() + ttlMs });
  };
  /**
   * Singleflight read with a per-caller budget: the first caller's budget starts the
   * shared promise, and subsequent callers reuse it (bounded by their own timeout).
   * @param {string} sessionId - session id.
   * @param {number} timeoutMs - budget for this read.
   * @returns {Promise<string>} cleaned title, or '' on miss/timeout/failure.
   */
  const readBounded = async (sessionId, timeoutMs) => {
    const hit = cachedTitle(sessionId);
    if (hit !== '') return hit;
    let promise = inflight.get(sessionId);
    if (promise === undefined) {
      promise = (async () => {
        try {
          const title = cleanMarkdown(await readSessionTitle(options.getSessionQuery(), sessionId), 120);
          store(sessionId, title);
          return title;
        } catch {
          return '';
        } finally {
          inflight.delete(sessionId);
        }
      })();
      inflight.set(sessionId, promise);
    }
    try {
      const outcome = await withTimeout(promise, timeoutMs);
      return outcome.timedOut ? '' : outcome.value;
    } catch {
      return '';
    }
  };

  return {
    read: (sessionId, opts = {}) => readBounded(sessionId, typeof opts.timeoutMs === 'number' ? opts.timeoutMs : ENRICH_TIMEOUT_MS),
    /**
     * Resolve multiple ids with bounded concurrency and a per-id budget.
     * @param {readonly string[]} ids - session ids.
     * @param {{timeoutMs?: number, concurrency?: number}} [opts] - per-id budget and concurrency.
     * @returns {Promise<Record<string, string>>} id -> cleaned title for positive results.
     */
    async resolveMany(ids, opts = {}) {
      const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : MUTED_TITLE_TIMEOUT_MS;
      const limit = typeof opts.concurrency === 'number' && Number.isInteger(opts.concurrency) && opts.concurrency > 0 ? opts.concurrency : defaultConcurrency;
      /** @type {Record<string, string>} */
      const out = {};
      let cursor = 0;
      /** @returns {Promise<void>} resolves after the worker drains the queue. */
      const worker = async () => {
        for (;;) {
          const at = cursor;
          cursor += 1;
          if (at >= ids.length) return;
          const id = ids[at];
          const title = await readBounded(id, timeoutMs);
          if (title !== '') out[id] = title;
        }
      };
      await Promise.all(Array.from({ length: Math.min(limit, ids.length) }, () => worker()));
      return out;
    },
    clear: () => { cache.clear(); },
  };
}

/**
 * Read a one-line snippet of the last assistant reply for a session.
 * @param {unknown} sessionQuery - object exposing `readSurface`.
 * @param {string} sessionId - session id.
 * @param {number} [maxChars] - maximum cleaned length.
 * @returns {Promise<string>} cleaned snippet, or '' when unavailable.
 */
export async function readReplySnippet(sessionQuery, sessionId, maxChars = SNIPPET_MAX_CHARS) {
  if (typeof sessionQuery !== 'object' || sessionQuery === null) return '';
  const reader = /** @type {{readSurface?: (id: string) => Promise<unknown>}} */ (sessionQuery);
  if (typeof reader.readSurface !== 'function') return '';
  try {
    const snapshot = await reader.readSurface(sessionId);
    if (typeof snapshot !== 'object' || snapshot === null) return '';
    const events = /** @type {Record<string, unknown>} */ (snapshot).events;
    return cleanMarkdown(lastAssistantText(events), maxChars);
  } catch {
    return '';
  }
}
