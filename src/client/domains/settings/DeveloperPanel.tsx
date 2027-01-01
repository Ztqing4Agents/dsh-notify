/**
 * Developer panel (expanded by the bottom-toolbar switch): the three synthetic test
 * triggers plus the read-only diagnostics rows with semantic status dots.
 */
import type { ReactElement } from 'react';
import { Button } from '../../host-shell/primitives.ts';
import type { TestKind } from '../../shared/types.ts';
import { describeDiagnostics, hasEnabledChannel } from './pure.ts';
import type { DiagnosticsInput } from './pure.ts';
import type { SettingsTranslate } from './runtime-view.ts';

/** The three synthetic test triggers. */
const TEST_TRIGGERS: readonly { kind: TestKind; labelKey: string }[] = [
  { kind: 'approval', labelKey: 'settings.test.approval' },
  { kind: 'completed', labelKey: 'settings.test.completed' },
  { kind: 'failed', labelKey: 'settings.test.failed' },
];

/** Props of the developer panel. */
export interface DeveloperPanelProps {
  /** Runtime facts the diagnostics rows read. */
  diagnostics: DiagnosticsInput;
  /** Current test outcome (drives the status line class). */
  testOutcome: DiagnosticsInput['testOutcome'];
  /** Fire one synthetic test notice; no-op when the runtime is absent. */
  onTest: (kind: TestKind) => void;
  /** Live translator. */
  t: SettingsTranslate;
}

/** CSS class of one status dot. */
function dotClass(tone: 'ok' | 'error' | 'neutral'): string {
  if (tone === 'ok') return 'ntf_dot ntf_dotOk';
  if (tone === 'error') return 'ntf_dot ntf_dotError';
  return 'ntf_dot';
}

/**
 * Render the developer panel: test triggers, test status line and diagnostics rows.
 *
 * @param props - diagnostics facts, test sink and translator.
 * @returns the panel element.
 */
export function DeveloperPanel(props: DeveloperPanelProps): ReactElement {
  const { diagnostics, testOutcome, onTest, t } = props;
  const diag = describeDiagnostics(diagnostics, t);
  const statusClass = testOutcome === null
    ? 'ntf_status'
    : testOutcome.ok ? 'ntf_status ntf_statusOk' : 'ntf_status ntf_statusError';
  const channelOn = hasEnabledChannel(diagnostics.settings, diagnostics.menubar);
  const menubarOnly = channelOn && diagnostics.settings.enabled === false;
  return (
    <div className="ntf_devPanel" data-dsh-notify-developer="">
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
            disabled={!channelOn}
            onClick={() => onTest(trigger.kind)}
          >
            {t(trigger.labelKey)}
          </Button>
        ))}
      </div>
      <span className={statusClass} data-dsh-notify-test-status="" aria-live="polite">{diag.test}</span>
      {menubarOnly ? (
        <span className="ntf_hint" data-dsh-notify-test-menubar-only="">{t('settings.test.menubarOnly')}</span>
      ) : null}
      {channelOn ? null : (
        <span className="ntf_hint" data-dsh-notify-test-channels-off="">{t('settings.test.channelsOff')}</span>
      )}

      <dl className="ntf_diag" data-dsh-notify-diag="" aria-live="polite">
        {diag.rows.map((row) => (
          <div className="ntf_diagRow" key={row.field}>
            <dt className="ntf_diagTerm">{t(row.labelKey)}</dt>
            <dd className="ntf_diagValue" data-dsh-notify-diag-field={row.field}>
              <span className={dotClass(row.tone)} data-dsh-notify-diag-tone={row.tone} aria-hidden="true" />
              <span className="ntf_diagText">{row.value}</span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
