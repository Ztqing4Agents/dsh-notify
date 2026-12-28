# dsh-notify

Native desktop notifications for DeepSeek Harness (DSH): get an OS notification when a conversation needs a tool approval or an answer, or when a background turn finishes, and click it to return to the matching session.

[中文](README.md) · [Changelog](CHANGELOG.md)

## Features

- **Five notice kinds**: approval requests, choice prompts, free-form input prompts, completed replies and failed tasks — covering tool approvals, `ask_user_question`, turn endings and blocked Goals.
- **Native notifications, no icon override**: notifications are created by the host Electron renderer with exactly `{ body, tag, renotify: true, silent }` and never an `icon`; the app identity and icon come from DeepSeek Harness itself, and a new notification with the same `tag` replaces the old one.
- **One notifier per machine**: DSH windows elect a single Leader through Web Locks; only the Leader receives events and shows notifications, while other windows mirror the badge and settings. When the Leader closes, the next window takes over.
- **Quiet by design**: one notification per session, a 2-second burst window that folds consecutive completions into one summary, per-kind switches, per-session mute, subagent mute, foreground idle detection and a completed-notification policy.
- **Plugin detail settings page**: Plugins → `@ztqing4agents/dsh-notify` → Settings, with five inline groups (Notification behavior, Event types, Do not disturb and mute, Quick tests, Diagnostics).
- **Session context-menu mute**: mute or unmute a session directly from its row menu; the choice is persisted on the Host.
- **Self-healing and diagnostics**: exponential backoff with `online` / `focus` fast recovery, cursor reset on host restart (`bootId`) without replaying history, graceful degradation to "Not authorized" when notification permission is denied, and a gentle compatibility hint when the host is newer than any verified version and events stay malformed.
- **Cross-platform**: verified on macOS Desktop; Windows and Linux use the renderer notification path; on Windows Desktop a click also asks the Host to raise the window through Electron's single-instance lock.

## Compatibility

| Item | Value |
| --- | --- |
| Host range | `>=0.4.0-0 <0.5.0-0` (`engines.dsh`) |
| Verified host | DeepSeek Harness Desktop `0.4.0-rc.1` (macOS arm64) |
| Platforms | macOS Desktop verified on real hardware; Windows / Linux use the renderer `new Notification` path, with `/focus` raising the window through Electron's single-instance lock on Windows Desktop |
| Runtime dependencies | None; no external helper binaries and no WinRT fallback |

## Installation

### From npm (DSH Desktop)

1. Open DSH Desktop → **Plugins** → **Add plugin**, enter `@ztqing4agents/dsh-notify` and follow the prompt.
2. Fully quit and reopen DSH Desktop so the plugin loads with the profile.
3. Open **Plugins → `@ztqing4agents/dsh-notify` → Settings**, make sure the master switch is on, send a test notification from **Quick tests** and allow notifications for DeepSeek Harness when the OS asks.

The Desktop profile is owned by the Electron client; do not operate it with command-line tools such as `dsh web`. Automated verification should always use an isolated temporary `DSH_HOME`.

### From a local directory or tarball

```bash
npm install
npm run build
npm pack                      # produces ztqing4agents-dsh-notify-0.1.0.tgz
```

Pick this repository or the generated `.tgz` in DSH Desktop's "Add plugin" dialog and restart DSH afterwards. Re-run `npm run build` after editing `src/client/**`.

## Usage

### Notice kinds

| Kind | Trigger | Content |
| --- | --- | --- |
| Approval `approval` | A tool call awaits approval (`approval/asked`), or a question request that is not folded into a tool call | Tool name and reason (cleaned single-line text) |
| Choice `choice` | `ask_user_question` offers options, or the request mentions `plan-review` | Text of the first question |
| Input `input` | `ask_user_question` needs free-form input | Text of the first question |
| Completed `completed` | A turn ends with `completed`, or a Goal moves from `active` to `complete` | Session title and a snippet of the last reply (when available within 80 ms) |
| Failed `failed` | A turn ends with `error` / `max-tokens` / `blocked`, or a Goal becomes `blocked` | Error message or blocking reason |

Burst folding: the first `completed` is shown immediately and opens a 2-second window; later completions inside the window are folded into one "N sessions completed" summary. With `events.burst` turned off every completion is shown individually. Approval, choice, input and failed notices are never delayed or folded.

### Plugins → `@ztqing4agents/dsh-notify` → Settings

The configuration view mounts only the host's `plugins.bundle.config` slot (key `@ztqing4agents/dsh-notify`, `view: 'summary' | 'page'`); it no longer appears in the global Settings sidebar. The `settings.section` and `settings.section.icon` registrations were removed, and `$DSH_HOME/dsh-notify/settings.json` plus `/api/dsh-notify/settings` remain the single source of truth.

- **Notification behavior**: master switch (turning it off suppresses every notification; the test buttons still publish events, which are then suppressed as well); sound mode (System, Off or Soft chime); foreground idle threshold 0–60 minutes (default 3; 0 disables the idle rule while blur still counts as away).
- **Event types**: approval, questions, completed, failed, burst folding. The "questions" switch controls both choice and input notices.
- **Do not disturb and mute**: privacy mode (notification bodies become empty and only the kind and session title remain; the diagnostics card hides the session title as well); muted sessions (add a session id manually, add the current session in one click, remove entries one by one; up to 200 entries).
- **Quick tests**: send synthetic approval / completed / failed notices; the status line shows the latest result.
- **Diagnostics**: notification permission, long-poll connection state, window role (Leader / Follower) and the latest delivery or suppression reason; a compatibility hint appears when the host is newer than any verified version and events keep failing validation.

By default completed notices are shown only when the window is blurred or idle (`completedPolicy: background`). The `completedPolicy`, `keepOnReturn`, `badgeEnabled` and `muteSubagents` fields live in settings and currently have no control on the settings page; change them through `POST /api/dsh-notify/settings`.

### Session mute

Use "Mute this session" / "Unmute" in a sidebar session's context menu. The state is stored in the Host's `mutedSessionIds` and shared across windows; muted sessions never produce notifications.

### Clicking a notification

A click calls `window.focus()` and opens the matching session. On Windows Desktop `window.focus()` cannot restore a minimized or hidden Electron window, so the client also sends `POST /api/dsh-notify/focus`: the Host spawns its own executable detached, letting the running instance receive Electron's `second-instance` event and raise its window. On macOS and Linux the endpoint is a no-op handled by the renderer.

### When permission is denied

With `Notification.permission === 'denied'` the plugin neither throws nor retries: the diagnostics card shows "Not authorized" (Chinese UI: 「未授权」), the latest delivery line shows the suppression reason, and everything else (settings, badge, connection) keeps working. Once notifications are allowed again in the OS, the next event is delivered normally.

## Privacy and permissions

- No telemetry and no external network access; the only network traffic is same-machine loopback calls to `/api/dsh-notify/*`.
- The only persisted data is `$DSH_HOME/dsh-notify/settings.json` (default `~/.dsh/dsh-notify/settings.json`).
- Notification bodies come from session titles and a plain-text snippet of the last assistant reply (Markdown stripped, truncated to 80 characters); privacy mode empties the body. The diagnostics card never shows notification bodies.
- Notifications are created in the host renderer via `new Notification(title, { body, tag, renotify: true, silent })`, without an `icon`; notification permission is managed by the OS.
- Every HTTP route accepts loopback connections only and rejects proxied requests, non-loopback `Host` headers, cross-site writes and foreign `Origin` headers.

## Development and gates

```bash
npm install
npm run build                                  # esbuild bundle of client.js (deterministic double build)
npm run check                                  # syntax / hosts / arch / client / i18n / docs / tokens / types
npm test                                       # unit / routes / client SSR / contracts
npm run verify:phase1                          # isolated DSH_HOME + real host: routes, persistence, Long-Poll
npm run verify:phase2                          # isolated host + CDP: N1–N6 delivery contracts
npm run verify:phase4                          # isolated host + CDP: restart recovery, permission fallback, leader takeover, unknown host
node scripts/test-compat.mjs --host 0.4.0-rc.1 # H1–H12 + N1–N6 compatibility suite
npm run check:host-drift                       # diff the local app.asar against docs/reference/host-baseline.json
npm run prepublishOnly                         # build + check + test + check-version
```

`verify-phase*`, `test:compat` and `check:host-drift` require DSH Desktop and Chrome on the machine; `check:host-drift` prints SKIP and exits 3 when `app.asar` is absent (it is not part of `npm run check`). Contract documents live in [docs/contracts](docs/contracts/architecture.md); the host baseline and Phase 0 decisions are in [docs/reference](docs/reference/phase0-decision.md).

## Known limits

- Windows portable builds are untested; Phase 0 decided against a default-off WinRT fallback.
- Goal-phase backfill on restart prefers live `Session.readEvents` (up to 50,000 events); without a live Session it falls back to `sessionQuery.readEvent`, capped by the host's `readWindowMax = 50`, so only roughly the last 50 log events are covered and older `goal/change` events may be missed.
- Enrichment of a `completed` notice (title and snippet) has an 80 ms budget; after that the notice is still shown, possibly with an empty body and a placeholder session name in the title.
- `/focus` is an idempotent no-op on macOS and Linux (`raised: false, method: 'renderer', reason: 'renderer-only'`); the renderer's `window.focus()` handles window activation there.
- Only `0.4.0-rc.1` has been verified on real hardware; other `0.4.x` versions and `0.5.x` are outside the supported range, and a newer host only produces a diagnostics hint after repeated malformed events.

## License

MIT © Ztqing
