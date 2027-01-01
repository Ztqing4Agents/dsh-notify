/**
 * Pure notification formatter: turns a `show` stream event plus the current
 * settings into delivery-ready text. Every visible string comes from i18n
 * (`locale/{zh,en}.json`); the privacy mode empties the body while keeping the
 * kind + session title in the title.
 */
import type { FormattedNotice, Settings, ShowEvent } from '../../shared/types.ts';
import type { Translate } from '../../shared/i18n.ts';

/** Options of `formatNotice`. */
export interface FormatOptions {
  /** Maximum body length kept (defensive truncation of untrusted detail text). */
  maxBodyLength?: number | undefined;
}

/** Default body cap. */
export const MAX_BODY_LENGTH = 200;

/** Translation key per notice kind for the title. */
const TITLE_KEYS: Record<ShowEvent['notice'], string> = {
  approval: 'notice.approval.title',
  choice: 'notice.choice.title',
  input: 'notice.input.title',
  completed: 'notice.completed.title',
  failed: 'notice.failed.title',
};

/**
 * Whether a `show` event is the burst summary notice (folded completions).
 *
 * @param event - show event.
 * @returns true for the summary notice.
 */
export function isBurstSummary(event: ShowEvent): boolean {
  if (event.notice !== 'completed') return false;
  if (event.source === 'burst') return true;
  if (event.key === 'summary') return true;
  const count = Number(event.meta.summaryCount ?? 0);
  return Number.isFinite(count) && count > 0;
}

/**
 * Resolve the display name of the session shown in a title.
 *
 * @param event - show event.
 * @param t - translator (for the untitled fallback).
 * @returns the trimmed session title, or the localized fallback.
 */
export function sessionNameOf(event: ShowEvent, t: Translate): string {
  const title = event.sessionTitle.trim();
  if (title !== '') return title;
  return t('notice.unknownSession');
}

/**
 * Build the delivery-ready notice.
 *
 * - title: localized kind title with the session name; burst summary uses its own key;
 * - body: the pre-sanitized detail, unless `privacyMode` empties it;
 * - tag: the Host tag (`dsh-notify:<key>`); key and sessionId carried for bookkeeping;
 * - silent: always false — the OS notification settings own the sound, the plugin never
 *   asks for a silent banner.
 *
 * @param event - show event from the stream.
 * @param settings - current settings snapshot.
 * @param t - translator.
 * @param options - optional caps.
 * @returns formatted notice.
 */
export function formatNotice(event: ShowEvent, settings: Settings, t: Translate, options: FormatOptions = {}): FormattedNotice {
  const maxBody = options.maxBodyLength ?? MAX_BODY_LENGTH;
  const summaryCount = Number(event.meta.summaryCount ?? 0);
  let title: string;
  if (isBurstSummary(event)) {
    const count = Number.isFinite(summaryCount) && summaryCount > 0 ? summaryCount : 1;
    title = t('notice.burst.title', { count });
  } else {
    const key = TITLE_KEYS[event.notice];
    title = t(key, { session: sessionNameOf(event, t) });
  }
  let body = '';
  if (!settings.privacyMode) {
    const detail = event.detail.trim();
    body = detail.length > maxBody ? detail.slice(0, maxBody) : detail;
  }
  return {
    title,
    body,
    tag: event.tag,
    silent: false,
    sessionId: event.sessionId,
    key: event.key,
  };
}
