# dsh-notify

**English** | [简体中文](README.md) | [Changelog](CHANGELOG.md)

Native OS desktop notifications for DeepSeek Harness - preserves DSH's native app icon, single-leader multi-window dedupe, and plugin-page settings.

Notifications keep DeepSeek Harness's own app icon and system identity, share one reminder state across windows, and keep settings in the plugin detail page.

## Features

- **Five notice kinds**: approval requests, choice prompts, free-form input prompts, completed replies and failed tasks, covering tool approvals, questions, turn endings and blocked Goals.
- **Native notifications, app icon preserved**: the OS presents notifications as DeepSeek Harness without replacing the icon; a new notification for the same session replaces the old one.
- **One notifier per machine**: DSH windows share a single notifier, and the next window takes over when the leader closes.
- **Quiet by design**: one notification per session, a short burst summary for consecutive completions, per-kind switches, session mute, subagent mute and foreground idle detection.
- **Plugin detail settings**: open Plugins → `@ztqing4agents/dsh-notify` → Settings for five groups: Notification behavior, Event types, Do not disturb and mute, Quick tests, Diagnostics.
- **Session context-menu mute and self-healing diagnostics**: mute or unmute a session from its row menu; reconnect with backoff after disconnects, no history replay after a host restart, and graceful degradation when permission is denied.

## Compatibility

| Item | Value |
| --- | --- |
| Host range | `>=0.4.0-0 <0.5.0-0` |
| Verified host | DeepSeek Harness Desktop `0.4.0-rc.1` (macOS arm64) |
| Platforms | macOS Desktop verified on real hardware; Windows / Linux use renderer notifications, and Windows Desktop can raise the window on click |
| Runtime dependencies | None; no external helper binaries |

## Installation

### From npm (DSH Desktop)

1. Open DSH Desktop → **Plugins** → **Add plugin**, enter `@ztqing4agents/dsh-notify` and follow the prompt.
2. Fully quit and reopen DSH Desktop so the plugin loads with the profile.
3. Open **Plugins → `@ztqing4agents/dsh-notify` → Settings**, make sure the master switch is on, send a test notification from **Quick tests** and allow notifications for DeepSeek Harness when the OS asks.

The DSH Desktop profile is owned by the Electron client; do not operate it with command-line tools. Automated verification should always use an isolated temporary `DSH_HOME`.

### From a local directory or tarball

```bash
npm install
npm run build
npm pack
```

Pick this repository or the generated `.tgz` in DSH Desktop's "Add plugin" dialog and restart DSH afterwards. Re-run `npm run build` after editing `src/client/**`.

## Usage

### Notice kinds

| Kind | Trigger | Content |
| --- | --- | --- |
| Approval `approval` | A tool call awaits approval, or a question request not folded into a tool call | Tool name and reason (cleaned single-line text) |
| Choice `choice` | A question with options, or a request mentioning `plan-review` | Text of the first question |
| Input `input` | A question that needs free-form input | Text of the first question |
| Completed `completed` | A turn ends with completion, or a Goal becomes complete | Session title and a snippet of the last reply (when available within 80 ms) |
| Failed `failed` | A turn ends with an error, max tokens or blocked, or a Goal becomes blocked | Error message or blocking reason |

Burst folding: the first `completed` is shown immediately and opens a 2-second window; later completions inside the window are folded into one "N sessions completed" summary. With burst folding off every completion is shown individually. Approval, choice, input and failed notices are never delayed or folded.

### Plugins → `@ztqing4agents/dsh-notify` → Settings

The configuration view lives in the plugin detail page's Settings tab and has five groups:

- **Notification behavior**: master switch; sound mode (System, Off or Soft chime); foreground idle threshold 0–60 minutes (default 3; 0 disables the idle rule while blur still counts as away).
- **Event types**: approval, questions, completed, failed and burst folding; "questions" controls both choice and input notices.
- **Do not disturb and mute**: privacy mode (notification bodies become empty and only the kind and session title remain; the diagnostics card hides the session title); muted sessions (add manually, add the current session in one click, remove entries one by one; up to 200 entries).
- **Quick tests**: send synthetic approval / completed / failed notices; the status line shows the latest result.
- **Diagnostics**: notification permission, connection state, window role (Leader / Follower) and the latest delivery or suppression kind and reason; a compatibility hint appears when the host is newer than any verified version and events keep failing validation.

By default completed notices are shown only when the window is blurred or idle. A few advanced policies (completed-notification policy, auto-withdraw on return, app badge, subagent mute) live in settings and can be changed through `POST /api/dsh-notify/settings`.

### Session mute

Use "Mute this session" or "Unmute" in a sidebar session's context menu. The state is stored on the Host and shared across windows; muted sessions never produce notifications.

### Clicking a notification

A click focuses the window and opens the matching session. On Windows Desktop, if the main window is minimized or hidden, the plugin also asks the Host to raise it; on macOS and Linux the page focuses the window directly.

### When permission is denied

With notification permission denied the plugin neither throws nor retries: the diagnostics card shows "Not authorized", the latest delivery line shows the suppression reason, and everything else (settings, badge, connection) keeps working. Once notifications are allowed again in the OS, the next event is delivered normally.

## Privacy and permissions

- No telemetry and no external network access; the only network traffic is same-machine loopback calls to `/api/dsh-notify/*`.
- The only persisted data is `$DSH_HOME/dsh-notify/settings.json` (default `~/.dsh/dsh-notify/settings.json`).
- Notification bodies come from session titles and a plain-text snippet of the last assistant reply (Markdown stripped and truncated); privacy mode empties the body. The diagnostics card never shows notification bodies.
- Notifications are created by the Host without replacing the app icon; notification permission is managed by the OS.
- Every HTTP route accepts loopback connections only and rejects proxied requests, non-loopback `Host` headers, cross-site writes and foreign `Origin` headers.

## Known limits

- Windows portable builds are untested; no external helper binaries or WinRT fallback are introduced.
- Goal-phase backfill after a host restart covers only a finite window at the tail of the log when no live Session is available, so older state may be missed.
- Enrichment of a `completed` notice (title and snippet) has an 80 ms budget; after that the notice is still shown, possibly with an empty body.
- Only `0.4.0-rc.1` has been verified on real hardware; a newer host only produces a diagnostics hint after repeated malformed events.

## Local development

```bash
npm install
npm run build
npm test
```

See [AGENTS.md](AGENTS.md) for the full command list and gates; contract documents start at [architecture.md](docs/contracts/architecture.md), and host findings are in [phase0-decision.md](docs/reference/phase0-decision.md).

## License

Released under the [MIT](LICENSE) license.
