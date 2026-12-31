/**
 * Notifications configuration view for the plugin detail's Settings tab
 * (`plugins.bundle.config`, key `@ztqing4agents/dsh-notify`).
 *
 * `view === 'page'` renders the full inline grouped configuration; `view === 'summary'`
 * renders one compact status line for list summaries. Every control is a host primitive
 * from `host-shell/primitives.ts` (Switch, SegmentedControl, Input, Button) or a plain
 * semantic element styled only with host `--dsw-*` tokens via `ntf_*` classes. The
 * component holds no business state of its own: it reads the runtime snapshot and writes
 * through `runtime.updateSettings` / `runtime.triggerTest`.
 */
import { useId, useState } from 'react';
import type { ReactElement } from 'react';
import { Button, Input, SegmentedControl, Switch } from '../../host-shell/primitives.ts';
import type { SoundMode, TestKind } from '../../shared/types.ts';
import {
  EVENT_SWITCH_VIEWS,
  MAX_MUTED_SESSION_IDS,
  addMutedSession,
  describeDiagnostics,
  isEventSwitchOn,
  isSessionMuted,
  patchEventSwitch,
  patchIdleMinutes,
  removeMutedSession,
  sameSettingsPatch,
} from './pure.ts';
import type { EventSwitchView } from './pure.ts';
import type { SettingsRuntimeView, SettingsTranslate } from './runtime-view.ts';
import { useRuntimeState, useSettingsRuntime, useTranslate } from './useSettingsRuntime.ts';

/**
 * Owner props of `plugins.bundle.config` (`PluginConfigViewProps` in host 0.4.0-rc.1).
 * Host-owned `form` is deliberately ignored: settings live in
 * `$DSH_HOME/dsh-notify/settings.json` and are written through `/api/dsh-notify/settings`.
 */
export interface SettingsSectionProps {
  /** Which view the host asked for; defaults to `'page'`. */
  view?: 'summary' | 'page' | undefined;
  /** Host-owned form API; unused by this bundle. */
  form?: unknown;
  /** Runtime injected by tests / previews; defaults to the page runtime created by `apply`. */
  runtime?: SettingsRuntimeView | null | undefined;
  /** Host leave action (unused by this view: it never navigates away). */
  close?: (() => void) | undefined;
}

/** Locale key of each visible event switch. */
const EVENT_SWITCH_LABEL_KEYS: Record<EventSwitchView, string> = {
  approval: 'settings.events.approval',
  question: 'settings.events.question',
  completed: 'settings.events.completed',
  failed: 'settings.events.failed',
  burst: 'settings.events.burst',
};

/** The three synthetic test triggers. */
const TEST_TRIGGERS: readonly { kind: TestKind; labelKey: string }[] = [
  { kind: 'approval', labelKey: 'settings.test.approval' },
  { kind: 'completed', labelKey: 'settings.test.completed' },
  { kind: 'failed', labelKey: 'settings.test.failed' },
];

/** The three sound modes in display order. */
const SOUND_OPTIONS: readonly { value: SoundMode; labelKey: string }[] = [
  { value: 'system', labelKey: 'settings.sound.system' },
  { value: 'off', labelKey: 'settings.sound.off' },
  { value: 'custom', labelKey: 'settings.sound.custom' },
];

/**
 * One labelled setting row: visible label + optional hint on the left, control on the right.
 *
 * @param props - row key, label/hint text and the control.
 * @returns the row element.
 */
function Row(props: {
  row: string;
  labelId: string;
  hintId?: string | undefined;
  label: string;
  hint?: string | undefined;
  children: ReactElement;
}): ReactElement {
  return (
    <div className="ntf_row" data-dsh-notify-row={props.row}>
      <div className="ntf_rowText">
        <span className="ntf_label" id={props.labelId}>{props.label}</span>
        {props.hint === undefined ? null : <span className="ntf_hint" id={props.hintId}>{props.hint}</span>}
      </div>
      <div className="ntf_control">{props.children}</div>
    </div>
  );
}

/**
 * Render the compact list summary of the notifications configuration.
 *
 * @param props - optional runtime from the host or a test harness.
 * @returns one restrained status line, never the full form or diagnostics card.
 */
export function SettingsSummaryView(props: SettingsSectionProps = {}): ReactElement {
  const runtime = useSettingsRuntime(props.runtime);
  const state = useRuntimeState(runtime);
  const t = useTranslate(runtime, state);
  const settings = state.settings;
  return (
    <span className="ntf_summary" data-dsh-notify-summary="">
      {t('settings.summary.status', {
        enabled: t(settings.enabled ? 'settings.summary.on' : 'settings.summary.off'),
        sound: t(SOUND_OPTIONS.find((option) => option.value === settings.soundMode)?.labelKey ?? 'settings.sound.system'),
      })}
    </span>
  );
}

/**
 * Render the full notifications configuration view.
 *
 * @param props - optional view / runtime from the host or a test harness.
 * @returns the grouped settings element.
 */
export function SettingsSection(props: SettingsSectionProps = {}): ReactElement {
  if (props.view === 'summary') return <SettingsSummaryView runtime={props.runtime} />;
  return <SettingsPageView runtime={props.runtime} />;
}

/**
 * Alias matching the `plugins.bundle.config` seat contract.
 *
 * @param props - host `PluginConfigViewProps` plus the optional test runtime.
 * @returns either the compact summary or the complete inline settings view.
 */
export const SettingsConfigView = SettingsSection;

/**
 * Render the full inline notifications configuration view.
 *
 * @param props - optional runtime / close from the host or a test harness.
 * @returns the grouped settings element.
 */
function SettingsPageView(props: SettingsSectionProps = {}): ReactElement {
  const runtime = useSettingsRuntime(props.runtime);
  const state = useRuntimeState(runtime);
  const t = useTranslate(runtime, state);
  const settings = state.settings;
  const baseId = useId();
  const [idleDraft, setIdleDraft] = useState<string | null>(null);
  const [muteDraft, setMuteDraft] = useState('');

  const update = (patch: Parameters<SettingsRuntimeView['updateSettings']>[0]): void => {
    if (runtime === null || sameSettingsPatch(settings, patch)) return;
    void runtime.updateSettings(patch);
  };

  const idleValue = idleDraft ?? String(settings.idleAwayMinutes);
  const diag = describeDiagnostics(state, t);
  const statusClass = state.testOutcome === null
    ? 'ntf_status'
    : state.testOutcome.ok ? 'ntf_status ntf_statusOk' : 'ntf_status ntf_statusError';
  const currentSession = state.currentSessionKey;
  const muted = settings.mutedSessionIds;
  const mutedFull = muted.length >= MAX_MUTED_SESSION_IDS;

  const onIdleChange = (raw: string): void => {
    setIdleDraft(raw);
    const patch = patchIdleMinutes(raw);
    if (patch !== null) update(patch);
  };

  const onAddMute = (): void => {
    const next = addMutedSession(muted, muteDraft);
    if (next.length === muted.length) return;
    update({ mutedSessionIds: next });
    setMuteDraft('');
  };

  const onMuteCurrent = (): void => {
    if (currentSession === null) return;
    const next = addMutedSession(muted, currentSession);
    if (next.length === muted.length) return;
    update({ mutedSessionIds: next });
  };

  return (
    <div className="ntf_active" data-dsh-notify-settings="" aria-label={t('settings.page.aria')}>
      {diag.error === '' ? null : <p className="ntf_error" role="alert">{diag.error}</p>}

      <section className="ntf_group" aria-labelledby={`${baseId}-g-general`}>
        <h3 className="ntf_groupTitle" id={`${baseId}-g-general`}>{t('settings.group.behavior')}</h3>
        <div className="ntf_card">
          <Row
            row="enabled"
            labelId={`${baseId}-enabled`}
            hintId={`${baseId}-enabled-hint`}
            label={t('settings.enabled.label')}
            hint={t('settings.enabled.hint')}
          >
            <Switch
              label={t('settings.enabled.label')}
              checked={settings.enabled}
              onChange={(next) => update({ enabled: next })}
              describedBy={`${baseId}-enabled-hint`}
            />
          </Row>

          <Row
            row="menubarEnabled"
            labelId={`${baseId}-menubar`}
            hintId={`${baseId}-menubar-hint`}
            label={t('settings.menubar.label')}
            hint={t('settings.menubar.hint')}
          >
            <Switch
              label={t('settings.menubar.label')}
              checked={settings.menubarEnabled}
              onChange={(next) => update({ menubarEnabled: next })}
              describedBy={`${baseId}-menubar-hint`}
            />
          </Row>

          <div className="ntf_soundRow" data-dsh-notify-row="soundMode">
            <div className="ntf_rowText">
              <span className="ntf_label" id={`${baseId}-sound`}>{t('settings.sound.label')}</span>
              <span className="ntf_hint" id={`${baseId}-sound-hint`}>{t('settings.sound.hint')}</span>
            </div>
            <div className="ntf_control">
              <SegmentedControl<SoundMode>
                id={`${baseId}-sound`}
                label={t('settings.sound.label')}
                value={settings.soundMode}
                options={SOUND_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) }))}
                onChange={(next) => update({ soundMode: next })}
              />
            </div>
          </div>

          <div className="ntf_idleRow" data-dsh-notify-row="idleAwayMinutes">
            <div className="ntf_rowText">
              <span className="ntf_label" id={`${baseId}-idle`}>{t('settings.idle.title')}</span>
              <span className="ntf_hint" id={`${baseId}-idle-hint`}>{t('settings.idle.hint')}</span>
            </div>
            <div className="ntf_idleInput">
              <Input
                type="number"
                inputMode="numeric"
                min={0}
                max={60}
                step={1}
                value={idleValue}
                aria-label={t('settings.idle.label')}
                aria-describedby={`${baseId}-idle-hint`}
                onChange={(event) => onIdleChange(event.currentTarget.value)}
                onBlur={() => setIdleDraft(null)}
              />
            </div>
          </div>
        </div>
      </section>

      <section className="ntf_group" aria-labelledby={`${baseId}-g-events`}>
        <h3 className="ntf_groupTitle" id={`${baseId}-g-events`}>{t('settings.group.events')}</h3>
        <div className="ntf_card">
          {EVENT_SWITCH_VIEWS.map((view) => {
            const label = t(EVENT_SWITCH_LABEL_KEYS[view]);
            const hint = view === 'burst' ? t('settings.events.burstHint') : undefined;
            const hintId = `${baseId}-event-${view}-hint`;
            return (
              <Row
                key={view}
                row={`event-${view}`}
                labelId={`${baseId}-event-${view}`}
                hintId={hint === undefined ? undefined : hintId}
                label={label}
                hint={hint}
              >
                <Switch
                  label={label}
                  checked={isEventSwitchOn(settings.events, view)}
                  onChange={(next) => update(patchEventSwitch(view, next))}
                  describedBy={hint === undefined ? undefined : hintId}
                />
              </Row>
            );
          })}
        </div>
      </section>

      <section className="ntf_group" aria-labelledby={`${baseId}-g-privacy`}>
        <h3 className="ntf_groupTitle" id={`${baseId}-g-privacy`}>{t('settings.group.quiet')}</h3>
        <div className="ntf_card">
          <Row
            row="privacyMode"
            labelId={`${baseId}-privacy`}
            hintId={`${baseId}-privacy-hint`}
            label={t('settings.privacy.label')}
            hint={t('settings.privacy.hint')}
          >
            <Switch
              label={t('settings.privacy.label')}
              checked={settings.privacyMode}
              onChange={(next) => update({ privacyMode: next })}
              describedBy={`${baseId}-privacy-hint`}
            />
          </Row>

          <div className="ntf_row" data-dsh-notify-row="muted">
            <div className="ntf_rowText">
              <span className="ntf_label">{t('settings.muted.title')}</span>
              <span className="ntf_hint">{t('settings.muted.hint')}</span>
            </div>
          </div>

          <div className="ntf_mutedList" data-dsh-notify-muted-list="">
            {muted.length === 0 ? (
              <span className="ntf_mutedEmpty">{t('settings.muted.empty')}</span>
            ) : (
              muted.map((sessionId) => (
                <div className="ntf_mutedItem" key={sessionId} data-dsh-notify-muted-item={sessionId}>
                  <span className="ntf_mutedId">{sessionId}</span>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t('settings.muted.removeAria', { session: sessionId })}
                    onClick={() => update({ mutedSessionIds: removeMutedSession(muted, sessionId) })}
                  >
                    {t('settings.muted.remove')}
                  </Button>
                </div>
              ))
            )}
          </div>

          <div className="ntf_addRow">
            <div className="ntf_addInput">
              <Input
                type="text"
                value={muteDraft}
                placeholder={t('settings.muted.placeholder')}
                aria-label={t('settings.muted.placeholder')}
                onChange={(event) => setMuteDraft(event.currentTarget.value)}
              />
            </div>
            <Button variant="outline" size="sm" disabled={mutedFull || muteDraft.trim() === ''} onClick={onAddMute}>
              {t('settings.muted.add')}
            </Button>
            <Button variant="outline" size="sm" disabled={mutedFull || currentSession === null || isSessionMuted(muted, currentSession)} onClick={onMuteCurrent}>
              {t('settings.muted.addCurrent')}
            </Button>
          </div>
          {muted.length > 0 ? (
            <span className="ntf_status">{t('settings.muted.limit')}</span>
          ) : null}
        </div>
      </section>

      <section className="ntf_group" aria-labelledby={`${baseId}-g-test`}>
        <h3 className="ntf_groupTitle" id={`${baseId}-g-test`}>{t('settings.group.test')}</h3>
        <div className="ntf_card">
          <div className="ntf_row">
            <div className="ntf_rowText">
              <span className="ntf_hint">{t('settings.test.hint')}</span>
            </div>
          </div>
          <div className="ntf_actions">
            {TEST_TRIGGERS.map((trigger) => (
              <Button
                key={trigger.kind}
                variant="outline"
                size="sm"
                data-dsh-notify-test={trigger.kind}
                onClick={() => {
                  if (runtime !== null) void runtime.triggerTest(trigger.kind);
                }}
              >
                {t(trigger.labelKey)}
              </Button>
            ))}
          </div>
          <span className={statusClass} data-dsh-notify-test-status="" aria-live="polite">{diag.test}</span>
        </div>
      </section>

      <section className="ntf_group" aria-labelledby={`${baseId}-g-diag`}>
        <h3 className="ntf_groupTitle" id={`${baseId}-g-diag`}>{t('settings.group.diag')}</h3>
        <div className="ntf_card" data-dsh-notify-diag="">
          <dl className="ntf_diag" aria-live="polite">
            <dt className="ntf_diagTerm">{t('settings.diag.permission')}</dt>
            <dd className="ntf_diagValue" data-dsh-notify-diag-field="permission">{diag.permission}</dd>
            <dt className="ntf_diagTerm">{t('settings.diag.connection')}</dt>
            <dd className="ntf_diagValue" data-dsh-notify-diag-field="connection">{diag.connection}</dd>
            <dt className="ntf_diagTerm">{t('settings.diag.role')}</dt>
            <dd className="ntf_diagValue" data-dsh-notify-diag-field="role">{diag.role}</dd>
            <dt className="ntf_diagTerm">{t('settings.diag.last')}</dt>
            <dd className="ntf_diagValue" data-dsh-notify-diag-field="last">{diag.last}</dd>
            <dt className="ntf_diagTerm">{t('settings.diag.menubar')}</dt>
            <dd className="ntf_diagValue" data-dsh-notify-diag-field="menubar">{diag.menubar}</dd>
          </dl>
          {diag.compat === '' ? null : (
            <p className="ntf_hint" data-dsh-notify-diag-compat="" role="status">{diag.compat}</p>
          )}
        </div>
      </section>
    </div>
  );
}
