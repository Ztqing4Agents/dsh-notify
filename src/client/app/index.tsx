/**
 * dsh-notify - Client half (browser module registered as `@ztqing4agents/dsh-notify`).
 *
 * One `apply(ctx)` per page:
 *   1. creates the delivery runtime (single-leader Long-Poll, attention gate, native
 *      Notification, badge, audio, settings sync) and exposes it on `window.__dshNotify`;
 *   2. installs this plugin's own stylesheet (`host-shell/styles.ts`, the single
 *      whitelisted DOM-creation module);
 *   3. mounts the native UI seats through the host's standard slots only:
 *        - `settings.section` (id `dsh-notify`): the notifications settings page;
 *        - `settings.section.icon` (id `dsh-notify`): its bell navigation glyph;
 *        - `sidebar.workspaces.session.menu.item`: the mute / unmute session row.
 *
 * No host DOM node is queried or modified; React, react/jsx-runtime and the host
 * primitives package are external to the bundle and resolved by the host module loader.
 */
import { createAppRuntime, runtimeHolder } from './runtime.ts';
import type { AppRuntime } from './runtime.ts';
import type { Disposer, HostCtxLike } from '../shared/types.ts';
import { injectStyles } from '../host-shell/styles.ts';
import { SettingsSection } from '../domains/settings/SettingsSection.tsx';
import { SectionIcon } from '../domains/settings/SectionIcon.tsx';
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

/** Settings section id shared by the section and its navigation icon. */
export const SETTINGS_SECTION_ID = 'dsh-notify';

/** Order of the section in the host settings navigation. */
export const SETTINGS_SECTION_ORDER = 100;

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
 * Register the three native UI seats through the host slot service. Each seat is
 * wrapped in `slots.inject(name, ...)` so a host that never declares that slot leaves
 * the seat absent instead of breaking the boot. A host without `slots` (unit tests,
 * headless shells) simply mounts no UI.
 *
 * @param ctx - host client plugin context.
 * @param t - live translator for the section title thunk.
 * @returns disposers releasing every registration.
 */
function registerSeats(ctx: HostCtxLike, t: (key: string) => string): Disposer[] {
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
    'settings.section',
    { name: 'settings.section', id: SETTINGS_SECTION_ID, order: SETTINGS_SECTION_ORDER, label: () => t('settings.title') },
    SettingsSection,
  );
  register(
    'settings.section.icon',
    { name: 'settings.section.icon', id: SETTINGS_SECTION_ID, order: SETTINGS_SECTION_ORDER },
    SectionIcon,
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
 * degrades quietly.
 *
 * @param ctx - host client plugin context.
 * @returns the runtime handle (also exposed as `window.__dshNotify`).
 */
export function apply(ctx: HostCtxLike): AppRuntime {
  const runtime = createAppRuntime({ ctx });
  activeRuntime = runtime;
  runtimeHolder.current = runtime;
  const removeStyles = injectStyles();
  let seatDisposers: Disposer[] = [];
  try {
    seatDisposers = registerSeats(ctx, runtime.translate);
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
  return runtime;
}
