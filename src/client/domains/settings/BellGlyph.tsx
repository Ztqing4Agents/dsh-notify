/**
 * Shared linear bell glyph for the session mute controls: a struck bell marks a muted
 * session, a plain bell marks the unmute action. Decorative (`aria-hidden`); the colour
 * comes from the surrounding `ntf_*` class through `currentColor`.
 */
import type { ReactElement } from 'react';

/** Props of the shared bell glyph. */
export interface BellGlyphProps {
  /** Rendered width and height in pixels. */
  size: number;
  /** Whether the bell carries the strike-through line (muted state). */
  struck: boolean;
  /** `ntf_*` class carrying the glyph colour. */
  className: string;
}

/**
 * Render the shared linear bell glyph.
 *
 * @param props - size, struck state and class name.
 * @returns the decorative inline SVG.
 */
export function BellGlyph(props: BellGlyphProps): ReactElement {
  return (
    <svg
      width={props.size}
      height={props.size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={props.className}
    >
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
      {props.struck ? <path d="M2 2l20 20" /> : null}
    </svg>
  );
}
