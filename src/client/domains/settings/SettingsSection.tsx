/**
 * Notifications configuration view for the plugin detail's Settings tab
 * (`plugins.bundle.config`, key `@ztqing4agents/dsh-notify`).
 *
 * `view === 'page'` renders one screen with the three setting cards (desktop notifications,
 * macOS menu bar, alert rules), a developer card that expands its diagnostics in place and
 * a right-aligned footer (restore defaults); `view === 'summary'` renders one compact status
 * line. Every control is a host primitive from `host-shell/primitives.ts` (Switch,
 * SegmentedControl, Button) or a
 * plain semantic element styled only with host `--dsw-*` tokens via `ntf_*` classes.
 * The component holds no business state of its own: it reads the runtime snapshot and
 * writes through `runtime.updateSettings` / `runtime.triggerTest`.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Button, Switch } from '../../host-shell/primitives.ts';
import { DesktopNotifyCard } from './DesktopNotifyCard.tsx';
import { DeveloperPanel } from './DeveloperPanel.tsx';
import { MenubarCard } from './MenubarCard.tsx';
import { RulesCard } from './RulesCard.tsx';
import { SettingsRow } from './SettingsCard.tsx';
import {
  defaultsPatch,
  describeBanners,
  looksLikeMacPlatform,
  sameSettingsPatch,
  showMenubarCard,
  summaryParts,
} from './pure.ts';
import type { SettingsRuntimeView } from './runtime-view.ts';
import type { DocumentLike, WindowLike } from '../../shared/types.ts';
import { useRuntimeState, useSettingsRuntime, useTranslate } from './useSettingsRuntime.ts';

/** How long the inline "restore defaults?" confirmation stays armed, in milliseconds. */
export const RESET_CONFIRM_MS = 3000;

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
  /** Host leave action: dismisses the detail view before jumping to a muted session. */
  close?: (() => void) | undefined;
}

/**
 * Render the compact list summary of the notifications configuration.
 *
 * @param props - optional runtime from the host or a test harness.
 * @returns one restrained status line, never the full form or diagnostics panel.
 */
export function SettingsSummaryView(props: SettingsSectionProps = {}): ReactElement {
  const runtime = useSettingsRuntime(props.runtime);
  const state = useRuntimeState(runtime);
  const t = useTranslate(runtime, state);
  const parts = summaryParts(state.settings, state.menubar, t, looksLikeMacPlatform());
  return (
    <span className="ntf_summary" data-dsh-notify-summary="">
      {parts.join(t('settings.summary.join'))}
    </span>
  );
}

/**
 * Render the full notifications configuration view.
 *
 * @param props - optional view / runtime from the host or a test harness.
 * @returns the three-card settings element.
 */
export function SettingsSection(props: SettingsSectionProps = {}): ReactElement {
  if (props.view === 'summary') return <SettingsSummaryView runtime={props.runtime} />;
  return <SettingsPageView runtime={props.runtime} close={props.close} />;
}

/**
 * Alias matching the `plugins.bundle.config` seat contract.
 *
 * @param props - host `PluginConfigViewProps` plus the optional test runtime.
 * @returns either the compact summary or the complete inline settings view.
 */
export const SettingsConfigView = SettingsSection;

/**
 * Render the full inline notifications configuration view: anomaly banners, three cards
 * and the bottom toolbar.
 *
 * @param props - optional runtime / close from the host or a test harness.
 * @returns the settings element.
 */
function SettingsPageView(props: SettingsSectionProps = {}): ReactElement {
  const runtime = useSettingsRuntime(props.runtime);
  const state = useRuntimeState(runtime);
  const t = useTranslate(runtime, state);
  const settings = state.settings;
  const baseId = useId();
  // Pure UI expansion state of the developer panel (not a settings value).
  const [developerOpen, setDeveloperOpen] = useState(false);
  // Inline two-step confirmation of "restore defaults".
  const [resetArmed, setResetArmed] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (resetTimer.current !== null) clearTimeout(resetTimer.current);
  }, []);

  // Refresh /health once when the page mounts: a session muted from the sidebar right
  // click menu must resolve its title here instead of showing a bare truncated id.
  useEffect(() => {
    if (runtime !== null) void runtime.refreshHealth?.();
  }, [runtime]);

  // While the developer panel is open, re-read /health whenever the page regains focus or
  // becomes visible again: diagnostics and the unread count stay live without a reload.
  useEffect(() => {
    if (!developerOpen || runtime === null) return undefined;
    const scope = globalThis as unknown as { window?: WindowLike; document?: DocumentLike };
    const win = scope.window;
    const doc = scope.document;
    const refresh = (): void => {
      void runtime.refreshHealth?.();
    };
    const onVisibility = (): void => {
      let state: string | undefined;
      try {
        state = doc?.visibilityState;
      } catch {
        state = undefined;
      }
      if (state === 'visible') refresh();
    };
    try {
      win?.addEventListener('focus', refresh);
      doc?.addEventListener('visibilitychange', onVisibility);
    } catch {
      // A window/document that refuses listeners must not break the settings page.
    }
    return (): void => {
      try {
        win?.removeEventListener('focus', refresh);
        doc?.removeEventListener('visibilitychange', onVisibility);
      } catch {
        // listener already gone
      }
    };
  }, [developerOpen, runtime]);

  const banners = describeBanners(state, t);
  // While /health has not answered yet, guess the platform from the navigator so a
  // non-macOS page never flashes the menu-bar card for one frame.
  const menubarVisible = showMenubarCard(state.menubar, looksLikeMacPlatform());
  const resetPatch = defaultsPatch(settings);

  // A settings change landing from anywhere (another window, a reset) disarms a stale
  // confirmation so the armed state never outlives the settings it was computed for.
  const resetSignature = resetPatch === null ? '' : JSON.stringify(resetPatch);
  useEffect(() => {
    if (resetTimer.current !== null) {
      clearTimeout(resetTimer.current);
      resetTimer.current = null;
    }
    setResetArmed(false);
  }, [resetSignature]);

  const update = (patch: Parameters<SettingsRuntimeView['updateSettings']>[0]): void => {
    if (runtime === null || sameSettingsPatch(settings, patch)) return;
    void runtime.updateSettings(patch);
  };

  // Clicking a muted-session title closes the plugin detail view and jumps to that session;
  // a runtime without `openSession` (static previews) leaves the titles non-interactive.
  const onOpenSession = runtime?.openSession === undefined ? undefined : (sessionId: string): void => {
    try {
      props.close?.();
    } catch {
      // A throwing host close action must not block the navigation.
    }
    runtime?.openSession?.(sessionId);
  };

  const onDeveloperChange = (next: boolean): void => {
    setDeveloperOpen(next);
    // Opening the diagnostics panel re-reads the live menu-bar state and unread count.
    if (next && runtime !== null) void runtime.refreshHealth?.();
  };

  const disarmReset = (): void => {
    if (resetTimer.current !== null) clearTimeout(resetTimer.current);
    resetTimer.current = null;
    setResetArmed(false);
  };

  const onResetClick = (): void => {
    if (resetPatch === null) return;
    if (!resetArmed) {
      setResetArmed(true);
      if (resetTimer.current !== null) clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => {
        resetTimer.current = null;
        setResetArmed(false);
      }, RESET_CONFIRM_MS);
      return;
    }
    disarmReset();
    update(resetPatch);
  };

  return (
    <div className="ntf_active" data-dsh-notify-settings="" aria-label={t('settings.page.aria')}>
      {banners.length === 0 ? null : (
        <div className="ntf_banners" data-dsh-notify-banners="">
          {banners.map((banner) => (
            <p
              key={banner.id}
              className={banner.tone === 'error' ? 'ntf_banner ntf_bannerError' : 'ntf_banner'}
              data-dsh-notify-banner={banner.id}
              role={banner.tone === 'error' ? 'alert' : 'status'}
            >
              {banner.text}
            </p>
          ))}
        </div>
      )}

      <DesktopNotifyCard settings={settings} update={update} t={t} idPrefix={baseId} menubarVisible={menubarVisible} />
      {menubarVisible ? <MenubarCard settings={settings} update={update} t={t} idPrefix={baseId} /> : null}
      <RulesCard
        settings={settings}
        menubar={state.menubar}
        menubarVisible={menubarVisible}
        mutedSessionTitles={state.mutedSessionTitles}
        mutedSessionWorkspaces={state.mutedSessionWorkspaces ?? {}}
        onOpenSession={onOpenSession}
        update={update}
        t={t}
        idPrefix={baseId}
      />

      <section
        className="ntf_card"
        data-dsh-notify-card="developer"
        data-dsh-notify-toolbar=""
        aria-labelledby={`${baseId}-developer`}
      >
        <div className="ntf_cardBody">
          <SettingsRow
            row="developer"
            primary
            labelId={`${baseId}-developer`}
            hintId={`${baseId}-developer-hint`}
            label={t('settings.toolbar.developer')}
            hint={t('settings.toolbar.developer.hint')}
          >
            <Switch
              label={t('settings.toolbar.developer')}
              checked={developerOpen}
              onChange={onDeveloperChange}
              describedBy={`${baseId}-developer-hint`}
            />
          </SettingsRow>
          {developerOpen ? (
            <DeveloperPanel
              diagnostics={{
                permission: state.permission,
                pollPhase: state.pollPhase,
                role: state.role,
                settings,
                lastNotification: state.lastNotification,
                lastSuppressed: state.lastSuppressed,
                testOutcome: state.testOutcome,
                settingsError: state.settingsError,
                compatHint: state.compatHint,
                menubar: state.menubar,
              }}
              testOutcome={state.testOutcome}
              onTest={(kind) => {
                if (runtime !== null) void runtime.triggerTest(kind);
              }}
              t={t}
            />
          ) : null}
        </div>
      </section>

      <div className="ntf_footer">
        <Button
          variant="ghost"
          size="sm"
          data-dsh-notify-reset=""
          disabled={resetPatch === null}
          onClick={onResetClick}
        >
          {resetArmed ? t('settings.toolbar.reset.confirm') : t('settings.toolbar.reset')}
        </Button>
      </div>
    </div>
  );
}
