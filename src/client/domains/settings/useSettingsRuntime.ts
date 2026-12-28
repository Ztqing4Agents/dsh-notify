/**
 * React binding for the settings components: one snapshot of the runtime state per
 * render, re-rendered on every runtime change (settings save, settings broadcast,
 * poll phase, locale switch, test outcome).
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { createI18n } from '../../shared/i18n.ts';
import type { Locale } from '../../shared/types.ts';
import { fallbackState, resolveSettingsRuntime } from './runtime-view.ts';
import type { SettingsRuntimeView, SettingsTranslate } from './runtime-view.ts';

/** A stable no-op subscription. */
const noopSubscribe = (): (() => void) => (): void => {};

/** The stable fallback snapshot (same reference every call). */
const fallbackSnapshot = fallbackState();

/** Fallback translators per locale for SSR previews outside the plugin runtime. */
const fallbackTranslators: Record<Locale, SettingsTranslate> = {
  zh: createI18n('zh'),
  en: createI18n('en'),
};

/**
 * Resolve the live runtime (or null when rendered outside the plugin).
 *
 * @param explicit - runtime prop handed in by the host / test harness, if any.
 * @returns the runtime view or null.
 */
export function useSettingsRuntime(explicit?: SettingsRuntimeView | null | undefined): SettingsRuntimeView | null {
  return resolveSettingsRuntime(explicit);
}

/**
 * Subscribe one component to the runtime state.
 *
 * @param runtime - the runtime view, or null for the static fallback snapshot.
 * @returns the current state snapshot (referentially stable between changes).
 */
export function useRuntimeState(runtime: SettingsRuntimeView | null) {
  const subscribe = useCallback(
    (onChange: () => void): (() => void) => (runtime === null ? noopSubscribe() : runtime.subscribe(onChange)),
    [runtime],
  );
  const getSnapshot = useCallback(() => (runtime === null ? fallbackSnapshot : runtime.getSnapshot()), [runtime]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * The live translator bound to the active locale.
 *
 * @param runtime - the runtime view, or null.
 * @param state - the snapshot whose `locale` selects the catalogue.
 * @returns `t(key, params)`.
 */
export function useTranslate(runtime: SettingsRuntimeView | null, state: { locale: Locale }): SettingsTranslate {
  const fallbackLocale = state.locale ?? 'zh';
  return useMemo(() => (runtime !== null ? runtime.translate : (fallbackTranslators[fallbackLocale] ?? fallbackTranslators.zh)), [runtime, fallbackLocale]);
}
