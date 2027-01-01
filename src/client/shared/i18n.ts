/**
 * Client i18n: every user-visible notification string lives in `locale/{zh,en}.json`
 * and is inlined at build time (static JSON imports, no runtime fetch). Source files
 * therefore contain zero CJK text, including comments.
 */
import type { Locale } from './types.ts';
import en from '../../../locale/en.json' with { type: 'json' };
import zh from '../../../locale/zh.json' with { type: 'json' };

/** Parameters interpolated into a translated template (`{name}` placeholders). */
export type TranslateParams = Record<string, string | number>;

/** Translator returned by `createI18n`. */
export type Translate = (key: string, params?: TranslateParams) => string;

/**
 * Flatten one locale dictionary into the dotted string map the translator reads.
 *
 * The locale files carry the standard plugin `meta` object (`title` / `description`)
 * next to the flat dotted keys, so nested objects are folded into dotted keys
 * (`meta.title`) and every non-string leaf is dropped.
 *
 * @param raw - parsed locale JSON object.
 * @param prefix - dotted key prefix of the current nesting level.
 * @returns flat `key -> copy` map.
 */
function flattenCatalogue(raw: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const full = prefix === '' ? key : `${prefix}.${key}`;
    if (typeof value === 'string') {
      out[full] = value;
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(out, flattenCatalogue(value as Record<string, unknown>, full));
    }
  }
  return out;
}

/** Supported locale catalogues. */
const CATALOGUES: Record<Locale, Record<string, string>> = {
  zh: flattenCatalogue(zh as unknown as Record<string, unknown>),
  en: flattenCatalogue(en as unknown as Record<string, unknown>),
};

/** Locale used when the environment does not state a supported one. */
export const DEFAULT_LOCALE: Locale = 'zh';

/**
 * Normalize a BCP-47 language tag to a supported locale.
 *
 * @param tag - e.g. `zh-CN`, `en-US`, undefined.
 * @returns `'zh'`, `'en'`, or null when the tag is absent/unsupported.
 */
export function normalizeLocale(tag: string | null | undefined): Locale | null {
  if (typeof tag !== 'string' || tag.trim() === '') return null;
  const lower = tag.trim().toLowerCase();
  if (lower === 'zh' || lower.startsWith('zh-') || lower.startsWith('zh_')) return 'zh';
  if (lower === 'en' || lower.startsWith('en-') || lower.startsWith('en_')) return 'en';
  return null;
}

/**
 * Detect the locale from explicit sources, falling back to the default.
 *
 * @param candidates - locale hints in priority order (host locale snapshot, navigator.language).
 * @returns the chosen supported locale.
 */
export function detectLocale(...candidates: Array<string | null | undefined>): Locale {
  for (const candidate of candidates) {
    const normalized = normalizeLocale(candidate);
    if (normalized !== null) return normalized;
  }
  return DEFAULT_LOCALE;
}

/**
 * Build a translator bound to one locale.
 *
 * @param locale - the supported locale.
 * @returns `t(key, params)`: missing keys fall back to English, then to the key itself,
 *   and `{name}` placeholders are replaced from `params`.
 */
export function createI18n(locale: Locale): Translate {
  const catalogue = CATALOGUES[locale] ?? CATALOGUES[DEFAULT_LOCALE];
  const fallback = CATALOGUES.en;
  return (key: string, params?: TranslateParams): string => {
    const template = catalogue[key] ?? fallback[key] ?? key;
    if (params === undefined) return template;
    return template.replace(/\{([A-Za-z0-9_]+)\}/g, (whole: string, name: string): string => {
      const value = params[name];
      return value === undefined ? whole : String(value);
    });
  };
}

/**
 * Read the language tag reported by `navigator.language`, tolerating missing objects.
 *
 * @param nav - navigator-like object.
 * @returns the language tag, or undefined.
 */
export function navigatorLanguage(nav: { readonly language?: string | undefined } | null | undefined): string | undefined {
  try {
    return typeof nav?.language === 'string' ? nav.language : undefined;
  } catch {
    return undefined;
  }
}
