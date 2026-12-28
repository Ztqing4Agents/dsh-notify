/**
 * Ambient declarations for the host UI primitives this plugin imports from
 * `@deepseek-ai/dsh-client-ui-primitives/client`. The real package is a browser module
 * whose own imports do not resolve during type checking; these declarations transcribe
 * the props of the four primitives re-exported by `host-shell/primitives.ts` from the
 * host 0.4.0-rc.1 sources (Switch.tsx, SegmentedControl.tsx, Button.tsx, Input.tsx).
 *
 * This is an ambient script file: it has no top-level import or export.
 */

declare module '*.css' {
  const content: string;
  export default content;
}

declare module '@deepseek-ai/dsh-client-ui-primitives/client' {
  import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';

  /** Two-state toggle: `label` is the required accessible name. */
  export function Switch(props: {
    checked: boolean;
    onChange: (next: boolean) => void;
    label: string;
    disabled?: boolean;
    title?: string | undefined;
    className?: string | undefined;
    autoFocus?: boolean;
    describedBy?: string | undefined;
  }): ReactNode;

  /** One segment of a SegmentedControl. */
  export interface SegmentedControlOption<Value extends string> {
    value: Value;
    label: string;
    disabled?: boolean;
    title?: string;
  }

  /** A tablist of two or more equal-width segments; owner holds the selection. */
  export function SegmentedControl<Value extends string>(props: {
    id: string;
    value: Value;
    options: readonly SegmentedControlOption<Value>[];
    onChange: (next: Value) => void;
    label: string;
    disabled?: boolean;
    className?: string | undefined;
  }): ReactNode;

  /** Token-styled button atom; native button attributes pass through. */
  export function Button(props: {
    variant?: 'primary' | 'ghost' | 'outline' | 'toolbar';
    size?: 'md' | 'sm';
    className?: string | undefined;
    children?: ReactNode;
  } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'>): ReactNode;

  /** Single-line input atom: wrapper span with a native input inside. */
  export function Input(props: {
    className?: string;
  } & InputHTMLAttributes<HTMLInputElement>): ReactNode;
}
