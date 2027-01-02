/**
 * The narrow runtime surface the settings components read. The real `AppRuntime`
 * satisfies it; tests pass a fake. Components never reach into the host context.
 */
import type { RuntimeState } from '../../app/runtime.ts';
import type { SettingsPatch, TestKind, TestResponse } from '../../shared/types.ts';
import type { TranslateParams, Translate } from '../../shared/i18n.ts';
import { runtimeHolder } from '../../app/runtime.ts';
import { defaultSettings } from '../../shared/validate.ts';

/** Translator shape used by the settings copy. */
export type SettingsTranslate = (key: string, params?: TranslateParams) => string;

/** What the settings components need from the runtime. */
export interface SettingsRuntimeView {
  subscribe(listener: () => void): () => void;
  getSnapshot(): RuntimeState;
  updateSettings(patch: SettingsPatch): Promise<boolean>;
  triggerTest(kind: TestKind): Promise<TestResponse | null>;
  /** Optional in previews/fakes: re-read GET /health (menubar status, muted titles). */
  refreshHealth?: (() => Promise<void>) | undefined;
  /** Optional in previews/fakes: remember a host title synchronously for immediate display. */
  rememberSessionTitle?: ((sessionId: string, title: string) => void) | undefined;
  /** Optional in previews/fakes: open a session through the host (muted-list title click). */
  openSession?: ((sessionId: string) => void) | undefined;
  readonly translate: Translate;
}

/**
 * Resolve the runtime: an explicit prop (tests / previews) wins, otherwise the
 * runtime created by `apply` on this page.
 */
export function resolveSettingsRuntime(explicit?: SettingsRuntimeView | null | undefined): SettingsRuntimeView | null {
  if (explicit !== undefined && explicit !== null) return explicit;
  return runtimeHolder.current;
}

/** A neutral snapshot used when a component renders without a runtime (SSR previews). */
export function fallbackState(): RuntimeState {
  return {
    ready: false,
    role: 'stopped',
    bootId: '',
    seq: 0,
    pendingCount: 0,
    badgeCount: 0,
    activeKeys: [],
    currentSessionKey: null,
    settings: defaultSettings(),
    lastNotification: null,
    lastSuppressed: null,
    showCount: 0,
    lastEventSeq: 0,
    pollPhase: 'idle',
    permission: 'default',
    testOutcome: null,
    settingsError: null,
    locale: 'zh',
    hostVersion: null,
    supportedHosts: [],
    compatHint: null,
    malformedEvents: 0,
    menubar: null,
    mutedSessionTitles: {},
    mutedSessionWorkspaces: {},
  };
}
