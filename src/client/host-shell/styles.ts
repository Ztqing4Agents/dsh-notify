/**
 * The single stylesheet installer of the client half.
 *
 * The settings page style is inlined at build time (`loader: { '.css': 'text' }`) and
 * injected once as this plugin's own `<style data-plugin-css="dsh-notify/client.css">`
 * element. This file is the ONLY client module allowed to touch `document` creation
 * APIs (a whitelisted exception in scripts/check-client.mjs C8); it never queries or
 * mutates host nodes, never observes the DOM, and never uses innerHTML. Idempotence is
 * tracked by a module-level flag (no `querySelector` dedupe).
 */
import settingsCss from '../domains/settings/settings.css';

/** The style element identity this plugin owns. */
export const STYLE_ID = 'dsh-notify/client.css';

/** Attribute carrying the plugin style identity. */
export const STYLE_ATTRIBUTE = 'data-plugin-css';

/** Full stylesheet text: the settings page styles (the token sheet is static reference only). */
export const STYLESHEET: string = settingsCss;

/** Whether this page already holds the plugin style element. */
let installed: { remove(): void } | null = null;

/**
 * Install the plugin stylesheet once per document. A missing document (SSR / node) is
 * a silent no-op so components stay renderable outside the browser.
 *
 * @returns a disposer that removes the element (idempotent), or a no-op disposer.
 */
export function injectStyles(): () => void {
  if (installed !== null) return (): void => {};
  if (typeof document === 'undefined') return (): void => {};
  let tag: HTMLStyleElement | null = null;
  try {
    const head = document.head;
    if (head === null || head === undefined) return (): void => {};
    tag = document.createElement('style');
    tag.setAttribute(STYLE_ATTRIBUTE, STYLE_ID);
    tag.textContent = STYLESHEET;
    head.appendChild(tag);
  } catch {
    return (): void => {};
  }
  const element: HTMLStyleElement = tag;
  const handle = { remove(): void { try { element.remove(); } catch { /* already detached */ } } };
  installed = handle;
  return (): void => {
    handle.remove();
    if (installed === handle) installed = null;
  };
}
