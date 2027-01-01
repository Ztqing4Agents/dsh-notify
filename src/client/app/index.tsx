/**
 * dsh-notify - Client half (browser module registered as `@ztqing4agents/dsh-notify`).
 *
 * One `apply(ctx)` per page:
 *   1. creates the delivery runtime (single-leader Long-Poll, attention gate, native
 *      Notification, settings sync) and exposes it on `window.__dshNotify`;
 *   2. installs this plugin's own stylesheet (`host-shell/styles.ts`, the single
 *      whitelisted DOM-creation module);
 *   3. mounts the native UI seats through the host's standard slots only:
 *        - `plugins.bundle.config` (key `@ztqing4agents/dsh-notify`): the
 *          notifications settings page in the plugin detail's Settings tab;
 *        - `sidebar.workspaces.session.menu.item`: the mute / unmute session row.
 *
 * No host DOM node is queried or modified; React, react/jsx-runtime and the host
 * primitives package are external to the bundle and resolved by the host module loader.
 */
import { createAppRuntime, runtimeHolder } from './runtime.ts';
import type { AppRuntime } from './runtime.ts';
import type { Disposer, HostCtxLike } from '../shared/types.ts';
import { injectStyles } from '../host-shell/styles.ts';
import { SettingsConfigView } from '../domains/settings/SettingsSection.tsx';
import { SessionMenuMuteItem } from '../domains/settings/SessionMenuMuteItem.tsx';

/**
 * Cordis client services this plugin reads off the client context.
 * Verified against the host 0.4.0-rc.1 client sources:
 *   - `uiSession` is provided by dsh-client-ui-session (`super(ctx, 'uiSession')`);
 *   - `uiWorkspace` is provided by dsh-client-ui-workspace (`super(ctx, 'uiWorkspace')`);
 *   - `locale` is provided by dsh-client-locale;
 *   - `slots` is provided by dsh-client-ui-renderer (`super(ctx, 'slots')`), the seat
 *     registry every native UI mount goes through.
 */
export const inject = ['uiSession', 'uiWorkspace', 'locale', 'slots'];

/** Key of the bundle config cell: the package name the host dispatches on its detail page. */
export const BUNDLE_CONFIG_KEY = '@ztqing4agents/dsh-notify';

/** Locale namespace declared by the `plugins.bundle.config` registration. */
export const SETTINGS_LOCALE_NS = 'pluginManager';

/** Registration id of the session context-menu mute row. */
export const SESSION_MUTE_ITEM_ID = 'dsh-notify:session-mute';

/** Order of the mute row among the Legacy external session menu items. */
export const SESSION_MUTE_ITEM_ORDER = 500;

/** The runtime of the last successful `apply` (kept for effect cleanup). */
let activeRuntime: AppRuntime | null = null;

/**
 * Build a runtime without mounting any seat or style. Exported for the SSR tests
 * (components take it as the `runtime` prop) and for diagnostics; production always
 * goes through `apply`.
 *
 * @param ctx - host client plugin context (possibly an empty object).
 * @returns the runtime handle.
 */
export function createRuntime(ctx: HostCtxLike = {}): AppRuntime {
  return createAppRuntime({ ctx });
}

/**
 * Register the native UI seats through the host slot service. Each seat is
 * wrapped in `slots.inject(name, ...)` so a host that never declares that slot leaves
 * the seat absent instead of breaking the boot. A host without `slots` (unit tests,
 * headless shells) simply mounts no UI.
 *
 * @param ctx - host client plugin context.
 * @returns disposers releasing every registration.
 */
function registerSeats(ctx: HostCtxLike): Disposer[] {
  const slots = ctx.slots;
  if (slots === undefined || slots === null) return [];
  const disposers: Disposer[] = [];
  const register = (name: string, registration: Record<string, unknown>, component: unknown): void => {
    try {
      const dispose = slots.inject(name, () => slots.register(registration, component));
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch {
      // A missing or failing slot must never take delivery down with it.
    }
  };
  register(
    'plugins.bundle.config',
    { name: 'plugins.bundle.config', key: BUNDLE_CONFIG_KEY, locale: SETTINGS_LOCALE_NS },
    SettingsConfigView,
  );
  register(
    'sidebar.workspaces.session.menu.item',
    { name: 'sidebar.workspaces.session.menu.item', id: SESSION_MUTE_ITEM_ID, order: SESSION_MUTE_ITEM_ORDER },
    SessionMenuMuteItem,
  );
  return disposers;
}

/**
 * Mount the delivery runtime, the plugin stylesheet and the native UI seats. Never
 * throws: a failure to start one subsystem is recorded in the runtime diagnostics and
 * degrades quietly. Returns nothing: Cordis validates the value returned by `apply`, and a
 * plain object is rejected with `TypeError: Invalid effect`, which rolls back the whole
 * client scope (the settings seat included). The runtime stays reachable through
 * `runtimeHolder.current` and `window.__dshNotify`.
 *
 * @param ctx - host client plugin context.
 * @returns {void}
 */
export function apply(ctx: HostCtxLike): void {
  const runtime = createAppRuntime({ ctx });
  activeRuntime = runtime;
  runtimeHolder.current = runtime;
  const removeStyles = injectStyles();
  let seatDisposers: Disposer[] = [];
  try {
    seatDisposers = registerSeats(ctx);
  } catch {
    seatDisposers = [];
  }
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        for (const dispose of seatDisposers.splice(0)) {
          try {
            dispose();
          } catch {
            // already released by the host
          }
        }
        removeStyles();
        if (activeRuntime === runtime) activeRuntime = null;
        if (runtimeHolder.current === runtime) runtimeHolder.current = null;
        runtime.dispose();
      }, 'dsh-notify: runtime');
    }
  } catch {
    // A context without effect support still keeps the runtime alive for the page.
  }
}
