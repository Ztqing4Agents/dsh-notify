/**
 * Alert-rules card: the 2x2 grid of triggering events, privacy mode, the subagent mute
 * switch and the muted-session list (titles from /health, no manual id entry).
 */
import type { ReactElement } from 'react';
import { useState } from 'react';
import { Button, Switch } from '../../host-shell/primitives.ts';
import type { MenubarStatus, Settings, SettingsPatch } from '../../shared/types.ts';
import {
  EVENT_SWITCH_VIEWS,
  allChannelsOff,
  isEventSwitchOn,
  mutedRows,
  patchEventSwitch,
} from './pure.ts';
import type { EventSwitchView } from './pure.ts';
import type { SettingsTranslate } from './runtime-view.ts';
import { SettingsCardShell, SettingsRow } from './SettingsCard.tsx';

/** Locale key of each visible event switch. */
const EVENT_SWITCH_LABEL_KEYS: Record<EventSwitchView, string> = {
  approval: 'settings.events.approval',
  question: 'settings.events.question',
  completed: 'settings.events.completed',
  failed: 'settings.events.failed',
};

/** Props of the alert-rules card. */
export interface RulesCardProps {
  /** Settings snapshot. */
  settings: Settings;
  /** Menu-bar status from /health (drives the all-channels-off note). */
  menubar?: MenubarStatus | null | undefined;
  /** Whether the menu-bar card is shown on this platform (drives the privacy subtitle copy). */
  menubarVisible?: boolean | undefined;
  /** Resolved muted-session titles from /health. */
  mutedSessionTitles: Record<string, string>;
  /** Submit one settings patch. */
  update: (patch: SettingsPatch) => void;
  /** Live translator. */
  t: SettingsTranslate;
  /** Id prefix for accessible names. */
  idPrefix: string;
}

/**
 * Render the alert-rules card.
 *
 * @param props - settings snapshot, titles, patch sink, translator, id prefix.
 * @returns the card element.
 */
export function RulesCard(props: RulesCardProps): ReactElement {
  const { settings, menubar, mutedSessionTitles, update, t, idPrefix } = props;
  const [mutedOpen, setMutedOpen] = useState(false);
  const menubarVisible = props.menubarVisible !== false;
  const muted = settings.mutedSessionIds;
  const rows = mutedRows(muted, mutedSessionTitles);
  const titleId = `${idPrefix}-rules-card`;
  const channelsOff = allChannelsOff(settings, menubar);
  return (
    <SettingsCardShell card="rules" title={t('settings.card.rules')} titleId={titleId}>
      {channelsOff ? (
        <p className="ntf_channelNote" data-dsh-notify-channels-off="">{t('settings.rules.allChannelsOff')}</p>
      ) : null}
      <div className="ntf_gridHead">
        <span className="ntf_label" id={`${idPrefix}-events`}>{t('settings.events.title')}</span>
        <span className="ntf_hint" id={`${idPrefix}-events-hint`}>{t('settings.events.hint')}</span>
      </div>
      <div className="ntf_eventGrid" role="group" aria-labelledby={`${idPrefix}-events`} aria-describedby={`${idPrefix}-events-hint`}>
        {EVENT_SWITCH_VIEWS.map((view) => {
          const label = t(EVENT_SWITCH_LABEL_KEYS[view]);
          const hintId = `${idPrefix}-events-hint`;
          return (
            <div className="ntf_eventCell" key={view} data-dsh-notify-row={`event-${view}`}>
              <button
                type="button"
                className="ntf_eventLabelButton"
                onClick={() => update(patchEventSwitch(view, !isEventSwitchOn(settings.events, view)))}
              >
                {label}
              </button>
              <Switch
                label={label}
                checked={isEventSwitchOn(settings.events, view)}
                onChange={(next) => update(patchEventSwitch(view, next))}
                describedBy={hintId}
              />
            </div>
          );
        })}
      </div>

      <SettingsRow
        row="privacyMode"
        labelId={`${idPrefix}-privacy`}
        hintId={`${idPrefix}-privacy-hint`}
        label={t('settings.rules.privacy.label')}
        hint={menubarVisible ? t('settings.rules.privacy.hint') : t('settings.rules.privacy.hintNoMenubar')}
      >
        <Switch
          label={t('settings.rules.privacy.label')}
          checked={settings.privacyMode}
          onChange={(next) => update({ privacyMode: next })}
          describedBy={`${idPrefix}-privacy-hint`}
        />
      </SettingsRow>

      <SettingsRow
        row="muteSubagents"
        labelId={`${idPrefix}-subagent`}
        hintId={`${idPrefix}-subagent-hint`}
        label={t('settings.rules.subagent.label')}
        hint={menubarVisible ? t('settings.rules.subagent.hint') : t('settings.rules.subagent.hintNoMenubar')}
      >
        <Switch
          label={t('settings.rules.subagent.label')}
          checked={settings.muteSubagents}
          onChange={(next) => update({ muteSubagents: next })}
          describedBy={`${idPrefix}-subagent-hint`}
        />
      </SettingsRow>

      <div className="ntf_row ntf_mutedHead" data-dsh-notify-row="muted">
        <div className="ntf_rowText">
          <span className="ntf_label">{t('settings.muted.title')}</span>
          <span className="ntf_hint">
            {muted.length === 0
              ? t('settings.muted.summaryNone')
              : t('settings.muted.summaryCount', { count: muted.length })}
          </span>
        </div>
        <div className="ntf_control">
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={mutedOpen}
            data-dsh-notify-muted-toggle=""
            onClick={() => setMutedOpen((v) => !v)}
          >
            {mutedOpen ? t('settings.muted.collapse') : t('settings.muted.manage')}
          </Button>
        </div>
      </div>

      {mutedOpen ? (
        <div className="ntf_mutedPanel">
          <div className="ntf_mutedList" data-dsh-notify-muted-list="">
            {rows.length === 0 ? (
              <span className="ntf_mutedEmpty">{t('settings.muted.empty')}</span>
            ) : (
              rows.map((row) => (
                <div className="ntf_mutedItem" key={row.sessionId} data-dsh-notify-muted-item={row.sessionId}>
                  <span className="ntf_mutedId" title={row.title === '' ? undefined : row.title}>{row.label}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t('settings.muted.removeAria', { session: row.resolved ? row.label : row.sessionId })}
                    onClick={() => update({ mutedSessionIds: muted.filter((id) => id !== row.sessionId) })}
                  >
                    {t('settings.muted.remove')}
                  </Button>
                </div>
              ))
            )}
          </div>
          {muted.length >= 2 ? (
            <div className="ntf_mutedFooter">
              <Button
                variant="ghost"
                size="sm"
                data-dsh-notify-muted-clear=""
                onClick={() => update({ mutedSessionIds: [] })}
              >
                {t('settings.muted.clearAll')}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </SettingsCardShell>
  );
}
