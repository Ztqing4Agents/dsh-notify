/**
 * Client-side constants that mirror the Host half.
 *
 * The client bundle never imports `lib/**` (the Host half is Node-only), so the few values
 * both halves must agree on are duplicated here with a pointer to their Host source.
 */

/**
 * Fixed session key used by synthetic test notifications (`POST /api/dsh-notify/test`).
 * Mirrors `TEST_SESSION_ID` in `lib/shared/constants.js`.
 */
export const TEST_SESSION_ID = 'dsh-notify-test';
