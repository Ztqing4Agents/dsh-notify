/**
 * The settings navigation glyph (`settings.section.icon`, id `dsh-notify`).
 *
 * A 16-unit bell outline drawn with `currentColor`, so the host's active/inactive
 * colouring of the navigation row flows straight through: no colour literal exists
 * here or in any stylesheet. The host passes `{ size, active }`; `active` only
 * selects a slightly heavier stroke, never a different colour.
 */
import type { ReactElement } from 'react';

/** Owner props of `settings.section.icon` (host 0.4.0-rc.1). */
export interface SectionIconProps {
  /** Requested square edge in pixels. */
  size?: number | undefined;
  /** Whether this section is the selected one. */
  active?: boolean | undefined;
}

/** The bell outline path, in a 16×16 viewBox. */
const BELL_PATH = 'M8 1.75a.9.9 0 0 0-.9.9v.62C4.93 3.72 3.75 5.43 3.75 7.5v2.2l-1.1 1.42a.6.6 0 0 0 .47.98h9.76a.6.6 0 0 0 .47-.98l-1.1-1.42V7.5c0-2.07-1.18-3.78-2.45-4.23v-.62a.9.9 0 0 0-.9-.9Z';
const CLAPPER_PATH = 'M6.4 13.1a1.65 1.65 0 0 0 3.2 0';

/**
 * Render the bell navigation icon.
 *
 * @param props - host icon owner props.
 * @returns the inline SVG element.
 */
export function SectionIcon({ size, active }: SectionIconProps): ReactElement {
  const edge = typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 16;
  return (
    <svg
      width={edge}
      height={edge}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={active === true ? 1.5 : 1.35}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-dsh-notify-icon="bell"
    >
      <path d={BELL_PATH} />
      <path d={CLAPPER_PATH} />
    </svg>
  );
}
