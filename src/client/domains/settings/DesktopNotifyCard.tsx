/**
 * Desktop notification card: the popup master switch and the foreground idle threshold
 * (four presets). The idle row is de-emphasised and disabled while desktop notifications
 * are off, because the threshold only governs popups.
 */
import type { ReactElement } from 'react';
import { SegmentedControl, Switch } from '../../host-shell/primitives.ts';
import { idleOptions } from './pure.ts';
import { SettingsCardShell, SettingsRow } from './SettingsCard.tsx';
import type { SettingsCardProps } from './SettingsCard.tsx';

/**
 * Render the desktop-notification card.
 *
 * @param props - settings snapshot, patch sink, translator, id prefix.
 * @returns the card element.
 */
export function DesktopNotifyCard(props: SettingsCardProps): ReactElement {
  const { settings, update, t, idPrefix } = props;
  const idle = idleOptions(settings.idleAwayMinutes);
  const idleDisabled = !settings.enabled;
  const labelId = `${idPrefix}-desktop`;
  return (
    <SettingsCardShell card="desktop" title={t('settings.card.desktop')} titleId={labelId}>
      <SettingsRow
        row="enabled"
        labelId={`${idPrefix}-enabled`}
        hintId={`${idPrefix}-enabled-hint`}
        label={t('settings.enabled.label')}
        hint={t('settings.enabled.hint')}
      >
        <Switch
          label={t('settings.enabled.label')}
          checked={settings.enabled}
          onChange={(next) => update({ enabled: next })}
          describedBy={`${idPrefix}-enabled-hint`}
        />
      </SettingsRow>

      <SettingsRow
        row="idleAwayMinutes"
        labelId={`${idPrefix}-idle`}
        hintId={`${idPrefix}-idle-hint`}
        label={t('settings.idle.title')}
        hint={t('settings.idle.hint')}
        disabled={idleDisabled}
      >
        <SegmentedControl<string>
          id={`${idPrefix}-idle`}
          label={t('settings.idle.title')}
          value={String(settings.idleAwayMinutes)}
          options={idle.map((option) => ({
            value: option.value,
            label: t(option.labelKey, { minutes: option.minutes }),
          }))}
          disabled={idleDisabled}
          onChange={(next) => {
            const minutes = Number(next);
            if (Number.isInteger(minutes)) update({ idleAwayMinutes: minutes });
          }}
        />
      </SettingsRow>
    </SettingsCardShell>
  );
}
