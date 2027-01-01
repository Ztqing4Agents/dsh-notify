/**
 * Shared building blocks of the settings cards: the labelled row, the card shell and the
 * prop shape every card takes. Cards are pure presentations: they read the runtime
 * snapshot handed down by `SettingsSection` and write through the `update` callback.
 */
import type { ReactElement, ReactNode } from 'react';
import type { Settings, SettingsPatch } from '../../shared/types.ts';
import type { SettingsTranslate } from './runtime-view.ts';

/** Props every settings card receives. */
export interface SettingsCardProps {
  /** Current settings snapshot. */
  settings: Settings;
  /** Submit one settings patch (no-op patches are filtered by the caller). */
  update: (patch: SettingsPatch) => void;
  /** Live translator. */
  t: SettingsTranslate;
  /** Id prefix for the card's accessible names. */
  idPrefix: string;
}

/** Props of the card shell: a bordered host-style card with a title. */
export interface SettingsCardShellProps {
  /** Stable card id, also `data-dsh-notify-card`. */
  card: 'desktop' | 'menubar' | 'rules';
  /** Localized card title; omitted when the first row labels the card instead. */
  title?: string | undefined;
  /** Heading element id (aria-labelledby of the card; the first row's label id when untitled). */
  titleId: string;
  /** Card body. */
  children: ReactNode;
}

/**
 * Render one bordered settings card (host "included components" style).
 *
 * @param props - card id, title and body.
 * @returns the card element.
 */
export function SettingsCardShell(props: SettingsCardShellProps): ReactElement {
  return (
    <section className="ntf_card" data-dsh-notify-card={props.card} aria-labelledby={props.titleId}>
      {props.title === undefined ? null : <h3 className="ntf_cardTitle" id={props.titleId}>{props.title}</h3>}
      <div className="ntf_cardBody">{props.children}</div>
    </section>
  );
}

/** Props of one labelled row. */
export interface SettingsRowProps {
  /** Stable row key, also `data-dsh-notify-row`. */
  row: string;
  /** Visible label id. */
  labelId: string;
  /** Optional hint id (referenced by the control's aria-describedby). */
  hintId?: string | undefined;
  /** Localized label. */
  label: string;
  /** Marks the row as its card's primary entry (14px / 600 label, roomier row padding). */
  primary?: boolean | undefined;
  /** Optional localized hint. */
  hint?: string | undefined;
  /** Control on the right. */
  children: ReactElement;
}

/**
 * One labelled setting row: label + optional hint on the left, control on the right.
 *
 * @param props - row key, copy and control.
 * @returns the row element.
 */
export function SettingsRow(props: SettingsRowProps): ReactElement {
  const primary = props.primary === true;
  return (
    <div className={primary ? 'ntf_row ntf_rowPrimary' : 'ntf_row'} data-dsh-notify-row={props.row}>
      <div className="ntf_rowText">
        <span className={primary ? 'ntf_label ntf_labelPrimary' : 'ntf_label'} id={props.labelId}>{props.label}</span>
        {props.hint === undefined ? null : <span className="ntf_hint" id={props.hintId}>{props.hint}</span>}
      </div>
      <div className="ntf_control">{props.children}</div>
    </div>
  );
}
