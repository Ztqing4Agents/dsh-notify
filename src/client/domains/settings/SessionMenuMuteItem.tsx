/**
 * Session context-menu row (`sidebar.workspaces.session.menu.item`, Legacy external
 * row). The host renders it inside its own context menu for a real session row and
 * hands it `{ sessionId, displayTitle, useMenuOpenState }`:
 *   - `useMenuOpenState()` returns the row menu's `[open, setOpen]` pair; the row calls
 *     `setOpen(false)` to dismiss the menu it sits in;
 *   - the click toggles the session id in `settings.mutedSessionIds` through the
 *     runtime (`POST /settings`), so the choice persists on the Host;
 *   - the row subscribes to the runtime snapshot, so re-opening the menu (or another
 *     window saving settings) shows the current "mute" / "unmute" state.
 *
 * It renders a real `<button type="button" role="menuitem">` with a localized
 * accessible label, styled only with `ntf_*` classes and host `--dsw-*` tokens.
 */
import type { ReactElement } from 'react';
import { BellGlyph } from './BellGlyph.tsx';
import { toggleMutedSession, isSessionMuted } from './pure.ts';
import type { SettingsRuntimeView } from './runtime-view.ts';
import { useRuntimeState, useSettingsRuntime, useTranslate } from './useSettingsRuntime.ts';

/** The host's `useMenuOpenState` hook: returns the pair whose setter dismisses the menu. */
export type UseMenuOpenState = () => readonly [open: boolean, setOpen: (open: boolean) => void];

/** Props the host hands one `sidebar.workspaces.session.menu.item` occurrence. */
export interface SessionMenuMuteItemProps {
  /** Session id the menu belongs to. */
  sessionId: string;
  /** Row display title: persisted title, or empty when the session has none. */
  displayTitle?: string | undefined;
  /** Host-injected hook returning the menu's open-state pair. */
  useMenuOpenState?: UseMenuOpenState | undefined;
  /** Runtime injected by tests / previews; defaults to the page runtime created by `apply`. */
  runtime?: SettingsRuntimeView | null | undefined;
}

/**
 * Render the mute / unmute context-menu row for one session.
 *
 * @param props - host owner props + optional runtime.
 * @returns the menuitem button, or null when the mute master switch is off.
 */
export function SessionMenuMuteItem(props: SessionMenuMuteItemProps): ReactElement | null {
  const runtime = useSettingsRuntime(props.runtime);
  const state = useRuntimeState(runtime);
  const t = useTranslate(runtime, state);
  if (state.settings.muteEnabled === false) return null;
  const muted = isSessionMuted(state.settings.mutedSessionIds, props.sessionId);
  // Hooks must be called unconditionally; fall back to a local no-op pair when the host
  // hook is absent (SSR previews / direct renders).
  const openState = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : ([true, () => {}] as const);
  const setMenuOpen = openState[1];
  const rawDisplayTitle = (props.displayTitle ?? '').trim();
  const title = rawDisplayTitle === '' ? t('settings.menu.noTitle') : rawDisplayTitle;
  const label = muted ? t('settings.menu.unmute') : t('settings.menu.mute');
  const ariaLabel = muted
    ? t('settings.menu.unmuteAria', { title })
    : t('settings.menu.muteAria', { title });

  const onClick = (): void => {
    try {
      setMenuOpen(false);
    } catch {
      // a host menu that is already gone must not block saving the preference
    }
    if (runtime === null) return;
    const next = toggleMutedSession(state.settings.mutedSessionIds, props.sessionId);
    if (!muted && next.includes(props.sessionId) && rawDisplayTitle !== '') {
      runtime.rememberSessionTitle?.(props.sessionId, rawDisplayTitle);
    }
    void runtime.updateSettings({ mutedSessionIds: next });
  };

  return (
    <button
      type="button"
      role="menuitem"
      className="ntf_menuItem"
      data-dsh-notify-mute-item={props.sessionId}
      data-muted={muted ? 'true' : 'false'}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      <BellGlyph size={14} struck={!muted} className="ntf_menuItemGlyph" />
      <span className="ntf_menuItemLabel">{label}</span>
    </button>
  );
}
