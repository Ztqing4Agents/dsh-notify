/**
 * Sidebar session-row mute badge (`sidebar.session.row.trailing`, list / root / inline).
 *
 * The host renders it inside its own session row and hands it `{ sessionId }`:
 *   - non-interactive: a decorative struck bell, never a button (the row owns clicks);
 *   - hidden when the mute master switch is off or the session is not muted;
 *   - reads the runtime snapshot so a mute toggle anywhere updates every row at once.
 *
 * Styled only with `ntf_*` classes and host `--dsw-*` tokens.
 */
import type { ReactElement } from 'react';
import { BellGlyph } from './BellGlyph.tsx';
import { isSessionMuted } from './pure.ts';
import type { SettingsRuntimeView } from './runtime-view.ts';
import { useRuntimeState, useSettingsRuntime, useTranslate } from './useSettingsRuntime.ts';

/** Props the host hands one `sidebar.session.row.trailing` occurrence. */
export interface SessionRowMuteBadgeProps {
  /** Session this row shows. */
  sessionId: string;
  /** Runtime injected by tests / previews; defaults to the page runtime created by `apply`. */
  runtime?: SettingsRuntimeView | null | undefined;
}

/**
 * Render the mute badge for one sidebar session row.
 *
 * @param props - host owner props + optional runtime.
 * @returns the badge span, or null when the row is not muted or muting is off.
 */
export function SessionRowMuteBadge(props: SessionRowMuteBadgeProps): ReactElement | null {
  const runtime = useSettingsRuntime(props.runtime);
  const state = useRuntimeState(runtime);
  const t = useTranslate(runtime, state);
  if (state.settings.muteEnabled === false) return null;
  const muted = isSessionMuted(state.settings.mutedSessionIds, props.sessionId);
  if (!muted) return null;
  const tooltip = t('settings.muted.rowBadgeTooltip');
  return (
    <span
      className="ntf_rowMuteBadge"
      data-dsh-notify-row-muted={props.sessionId}
      title={tooltip}
      aria-label={tooltip}
    >
      <BellGlyph size={12} struck className="ntf_rowMuteGlyph" />
    </span>
  );
}
