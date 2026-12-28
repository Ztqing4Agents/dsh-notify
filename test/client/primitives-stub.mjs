/**
 * A stand-in for `@deepseek-ai/dsh-client-ui-primitives/client` inside node SSR tests.
 *
 * A transcription of the parts this plugin renders, read out of host 0.4.0-rc.1:
 *   Switch            button[role=switch][aria-checked][aria-label][title][disabled]
 *   SegmentedControl  div[role=tablist][aria-label] + button[role=tab][aria-selected]
 *                     with id `${id}-${value}` and aria-controls `${id}-${value}-panel`
 *   Button            button[type=button] with native attributes passed through
 *   Input             span wrapping a native input (attributes passed through)
 *   Tag               span[data-tone]
 * Structure-only: proves props/ARIA wiring, not pixels.
 */
import { jsx, jsxs } from 'react/jsx-runtime';

export function Button({ variant, size, className, children, ...rest }) {
  return jsxs('button', {
    type: 'button',
    className,
    'data-variant': variant ?? 'ghost',
    'data-size': size ?? 'md',
    ...rest,
    children: [children],
  });
}

export function Switch({ checked, onChange, label, disabled = false, title, className, autoFocus, describedBy }) {
  return jsx('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': checked,
    'aria-label': label,
    'aria-describedby': describedBy,
    title,
    disabled,
    autoFocus,
    className,
    onClick: () => onChange(!checked),
    children: jsx('span', { className: 'stub_thumb' }),
  });
}

export function SegmentedControl({ id, value, options, onChange, label, disabled = false, className }) {
  return jsxs('div', {
    role: 'tablist',
    'aria-label': label,
    className,
    children: options.map((option) => jsx('button', {
      type: 'button',
      role: 'tab',
      id: `${id}-${option.value}`,
      'aria-selected': option.value === value,
      'aria-controls': `${id}-${option.value}-panel`,
      disabled: disabled || option.disabled === true,
      onClick: () => { if (option.value !== value) onChange(option.value); },
      children: option.label,
    }, option.value)),
  });
}

export function Input({ className, ...rest }) {
  return jsx('span', { className, children: jsx('input', rest) });
}

export function Tag({ tone = 'outline', className, children }) {
  return jsx('span', { className, 'data-tone': tone, children });
}
