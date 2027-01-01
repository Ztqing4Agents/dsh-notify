#!/usr/bin/env node
/**
 * Single source of truth: which DSH hosts this plugin supports.
 *
 * Everything declared elsewhere derives from here:
 *   1. `package.json` `engines.dsh` (and any `@deepseek-ai/dsh-*` peers) use the same range string;
 *   2. the compatibility assertions in `scripts/sync-hosts.mjs` (the `check:hosts` gate).
 *
 * The `-0` in the range is deliberate: semver only admits a prerelease of the target tuple when the
 * comparator carries a prerelease tag; `>=0.4.0` would exclude `0.4.0-rc.1`, `>=0.4.0-0` admits it.
 */

import { SUPPORTED_HOSTS } from '../lib/shared/constants.js';

/**
 * Host versions exercised on real hardware, ascending.
 * The list itself lives in `lib/shared/constants.js` so the Host `/health` route and
 * this gate can never drift apart; this re-export keeps the historical import path.
 */
export const supportedHosts = SUPPORTED_HOSTS;

/** The single range string shared by `engines.dsh` and every host peer. */
export const peerRange = '>=0.4.0-0 <0.5.0-0';

/** Development baseline: the host shipped in this machine's `app.asar`. */
export const developmentHost = '0.4.1-alpha.2';
