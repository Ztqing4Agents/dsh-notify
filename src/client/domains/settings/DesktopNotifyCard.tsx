/**
 * Desktop notification card: the popup master switch as the card head and, while popups
 * are on, the foreground idle threshold (four presets). With popups off the card collapses
 * to its switch alone, so there is no greyed-out row to read.
 */
import type { ReactElement } from 'react';
import { SegmentedControl, Switch } from '../../host-shell/primitives.ts';
import { idleOptions } from './pure.ts';
import { SettingsCardShell, SettingsRow } from './SettingsCard.tsx';
import type { SettingsCardProps } from './SettingsCard.tsx';

/** Props of the desktop-notification card. */
export interface DesktopNotifyCardProps extends SettingsCardProps {
  /** Whether the menu-bar card is shown on this platform (drives the subtitle copy). */
  menubarVisible?: boolean | undefined;
}

/**
 * Render the desktop-notification card.
 *
 * @param props - settings snapshot, patch sink, translator, id prefix and platform hint.
 * @returns the card element.
 */
export function DesktopNotifyCard(props: DesktopNotifyCardProps): ReactElement {
  const { settings, update, t, idPrefix } = props;
  const menubarVisible = props.menubarVisible !== false;
  const idle = idleOptions(settings.idleAwayMinutes);
  const labelId = `${idPrefix}-enabled`;
  return (
    <SettingsCardShell card="desktop" titleId={labelId}>
      <SettingsRow
        row="enabled"
        primary
        labelId={labelId}
        hintId={`${idPrefix}-enabled-hint`}
        label={t('settings.enabled.label')}
        hint={menubarVisible ? t('settings.enabled.hint') : t('settings.enabled.hintNoMenubar')}
      >
        <Switch
          label={t('settings.enabled.label')}
          checked={settings.enabled}
          onChange={(next) => update({ enabled: next })}
          describedBy={`${idPrefix}-enabled-hint`}
        />
      </SettingsRow>

      {settings.enabled ? (
        <SettingsRow
          row="idleAwayMinutes"
          labelId={`${idPrefix}-idle`}
          hintId={`${idPrefix}-idle-hint`}
          label={t('settings.idle.title')}
          hint={t('settings.idle.hint')}
        >
          <SegmentedControl<string>
            id={`${idPrefix}-idle`}
            label={t('settings.idle.title')}
            value={String(settings.idleAwayMinutes)}
            options={idle.map((option) => ({
              value: option.value,
              label: t(option.labelKey, { minutes: option.minutes }),
            }))}
            onChange={(next) => {
              const minutes = Number(next);
              if (Number.isInteger(minutes)) update({ idleAwayMinutes: minutes });
            }}
          />
        </SettingsRow>
      ) : null}
    </SettingsCardShell>
  );
}
