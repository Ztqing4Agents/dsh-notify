/**
 * macOS menu-bar card: the badge master switch as the card head and, while the badge is
 * on, the left-click behaviour and the count-visibility switch. With the badge off the card
 * collapses to its switch alone. The card renders only when /health reports the menu bar as
 * supported (an older Host without the block keeps the card).
 */
import type { ReactElement } from 'react';
import { SegmentedControl, Switch } from '../../host-shell/primitives.ts';
import type { MenubarLeftClick } from '../../shared/types.ts';
import { menubarLeftClickLabelKey } from './pure.ts';
import { SettingsCardShell, SettingsRow } from './SettingsCard.tsx';
import type { SettingsCardProps } from './SettingsCard.tsx';

/** The two left-click behaviours in display order. */
const LEFT_CLICK_OPTIONS: readonly MenubarLeftClick[] = ['open-app', 'open-menu'];

/**
 * Render the macOS menu-bar card.
 *
 * @param props - settings snapshot, patch sink, translator, id prefix.
 * @returns the card element.
 */
export function MenubarCard(props: SettingsCardProps): ReactElement {
  const { settings, update, t, idPrefix } = props;
  const labelId = `${idPrefix}-menubar`;
  return (
    <SettingsCardShell card="menubar" titleId={labelId}>
      <SettingsRow
        row="menubarEnabled"
        primary
        labelId={labelId}
        hintId={`${idPrefix}-menubar-hint`}
        label={t('settings.menubar.label')}
        hint={t('settings.menubar.hint')}
      >
        <Switch
          label={t('settings.menubar.label')}
          checked={settings.menubarEnabled}
          onChange={(next) => update({ menubarEnabled: next })}
          describedBy={`${idPrefix}-menubar-hint`}
        />
      </SettingsRow>

      {settings.menubarEnabled ? (
        <>
          <SettingsRow
            row="menubarLeftClick"
            labelId={`${idPrefix}-menubar-left`}
            hintId={`${idPrefix}-menubar-left-hint`}
            label={t('settings.menubar.leftClick')}
            hint={t('settings.menubar.leftClick.hint')}
          >
            <SegmentedControl<MenubarLeftClick>
              id={`${idPrefix}-menubar-left`}
              label={t('settings.menubar.leftClick')}
              value={settings.menubarLeftClick}
              options={LEFT_CLICK_OPTIONS.map((value) => ({ value, label: t(menubarLeftClickLabelKey(value)) }))}
              onChange={(next) => update({ menubarLeftClick: next })}
            />
          </SettingsRow>

          <SettingsRow
            row="menubarShowCount"
            labelId={`${idPrefix}-menubar-count`}
            hintId={`${idPrefix}-menubar-count-hint`}
            label={t('settings.menubar.showCount')}
            hint={t('settings.menubar.showCount.hint')}
          >
            <Switch
              label={t('settings.menubar.showCount')}
              checked={settings.menubarShowCount}
              onChange={(next) => update({ menubarShowCount: next })}
              describedBy={`${idPrefix}-menubar-count-hint`}
            />
          </SettingsRow>
        </>
      ) : null}
    </SettingsCardShell>
  );
}
