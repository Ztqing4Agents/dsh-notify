/**
 * dsh-notify - Client half (browser module registered as `@ztqing4agents/dsh-notify`).
 *
 * Headless delivery engine only: no slots, no React components, no visible UI in this
 * phase. The host client module loader calls `apply(ctx)` when the plugin's client
 * module is mounted (and only after the services declared in `inject` are live), and
 * calls the returned cleanup when the plugin unloads or the page tears down.
 */
import { createAppRuntime } from './runtime.ts';
import type { AppRuntime } from './runtime.ts';
import type { HostCtxLike } from '../shared/types.ts';

/**
 * Cordis client services this plugin reads off the client context.
 * Verified against the host 0.4.0-rc.1 client sources:
 *   - `uiSession` is provided by dsh-client-ui-session (`super(ctx, 'uiSession')`)
 *     and injected by host client plugins as `'uiSession'`;
 *   - `uiWorkspace` is provided by dsh-client-ui-workspace (`super(ctx, 'uiWorkspace')`)
 *     and injected by host client plugins as `'uiWorkspace'`;
 *   - `locale` is provided by dsh-client-locale and injected as `'locale'`.
 */
export const inject = ['uiSession', 'uiWorkspace', 'locale'];

/**
 * Mount the delivery runtime. Never throws: a failure to start one subsystem is
 * recorded in the runtime diagnostics and degrades quietly.
 *
 * @param ctx - host client plugin context.
 * @returns the runtime handle (also exposed as `window.__dshNotify`).
 */
export function apply(ctx: HostCtxLike): AppRuntime {
  const runtime = createAppRuntime({ ctx });
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        runtime.dispose();
      }, 'dsh-notify: runtime');
    }
  } catch {
    // A context without effect support still keeps the runtime alive for the page.
  }
  return runtime;
}
