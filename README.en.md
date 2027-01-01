# dsh-notify

**English** | [简体中文](README.md) | [Changelog](CHANGELOG.md)

[![npm package](https://img.shields.io/npm/v/%40ztqing4agents%2Fdsh-notify?label=npm%20package)](https://www.npmjs.com/package/@ztqing4agents/dsh-notify) [![npm downloads](https://img.shields.io/npm/dt/%40ztqing4agents%2Fdsh-notify?label=npm%20downloads)](https://www.npmjs.com/package/@ztqing4agents/dsh-notify) [![DSH](https://img.shields.io/badge/DSH-0.4.x-4B6EF5)](#compatibility) ![Node](https://img.shields.io/badge/Node-%3E%3D20-339933) [![license](https://img.shields.io/github/license/Ztqing4Agents/dsh-notify)](LICENSE)

Native OS desktop notifications for DeepSeek Harness - preserves DSH's native app icon, single-leader multi-window dedupe, and plugin-page settings.

![macOS notification banner: an approval request notice with the native DSH app icon](https://raw.githubusercontent.com/Ztqing4Agents/dsh-notify/main/docs/assets/notification-banner.png)

## Features

- **Five notice kinds**: approval requests, choice prompts, free-form input prompts, completed replies and failed tasks, covering tool approvals, questions, turn endings and blocked Goals.
- **Native notifications, app icon preserved**: notifications are created inside DeepSeek Harness's renderer without replacing the app icon; a new notification for the same session replaces the old one.
- **One notifier per machine**: DSH windows share a single notifier, and the next window takes over when the leader closes.
- **Quiet by design**: one notification per session, a short burst summary for consecutive completions, per-kind switches, session mute, subagent mute and foreground idle detection.
- **macOS menu-bar unread badge**: a template whale icon (auto light/dark) and unread session count (deduplicated per session) sit in the menu bar; left click raises DeepSeek Harness by default (switchable to opening the menu), right click lists unread sessions and jumps to one or marks all read / pauses desktop popups.
- **Plugin detail settings**: open Plugins → `@ztqing4agents/dsh-notify` → Settings for one page with four cards - Desktop notifications, Menu bar (macOS only), Alert rules, Developer mode - plus a Restore defaults footer, all core settings visible on one screen.
- **Session context-menu mute and self-healing diagnostics**: mute or unmute a session from its row menu; reconnect with backoff after disconnects, no history replay after a host restart, and graceful degradation when permission is denied.

## Compatibility

| Item | Value |
| --- | --- |
| Supported host range | `>=0.4.0-0 <0.5.0-0` |
| Verified host | DeepSeek Harness Desktop `0.4.0-rc.1` and `0.4.1-alpha.2` (macOS arm64) |
| Platforms | macOS Desktop verified on real hardware; Windows / Linux use renderer notifications, and Windows Desktop can raise the window on click |
| Runtime dependencies | No third-party runtime dependencies |

## Installation

### From npm (DSH Desktop)

1. Open DSH Desktop → **Plugins** → **Add plugin**, enter `@ztqing4agents/dsh-notify` and follow the prompt.
2. Fully quit and reopen DSH Desktop so the plugin loads with the desktop configuration.
3. Open **Plugins → `@ztqing4agents/dsh-notify` → Settings**, make sure "Desktop notifications" is on, then expand **Developer mode** to send a test notification and allow notifications for DeepSeek Harness when the OS asks.

The DSH Desktop configuration is managed by the Electron client; do not operate it with command-line tools.

### From a local directory or tarball

Run `npm install`, `npm run build` and `npm pack` in the repository root, then pick this repository or the generated `.tgz` in DSH Desktop's "Add plugin" dialog and restart DSH afterwards. Re-run the build and restart after editing the source.

## Usage

### Notice kinds

| Kind | Trigger | Content |
| --- | --- | --- |
| Approval | A tool call awaits approval, or a question request not folded into a tool call | Tool name and reason (cleaned single-line text) |
| Choice | A question with options, or a request mentioning `plan-review` | Text of the first question |
| Input | A question that needs free-form input | Text of the first question |
| Completed | A turn ends with completion, or a Goal becomes complete | Session title and a snippet of the last reply (when available) |
| Failed | A turn ends with an error, max tokens or blocked, or a Goal becomes blocked | Error message or blocking reason |

Burst folding: the first completed reply is shown immediately and opens a 2-second window; later completions inside the window are folded into one "N sessions completed" summary. Approval, choice, input and failed notices are never delayed or folded.

### Plugins → `@ztqing4agents/dsh-notify` → Settings

The configuration view lives in the plugin detail page's Settings tab and consists of four cards - Desktop notifications, Menu bar (macOS only), Alert rules and Developer mode - plus a Restore defaults footer, all core settings visible on one screen:

![Plugin detail page Settings tab: Desktop notifications, Menu bar, Alert rules and Developer mode cards with a restore-defaults footer](https://raw.githubusercontent.com/Ztqing4Agents/dsh-notify/main/docs/assets/settings-page.png)

- **Desktop notifications** (a collapsible card that expands its sub-options while on): the master switch (off means no system popups; the menu bar is unaffected); while on it expands remind after foreground idle (Off / 1 / 3 / 5 minutes; a blurred window always counts as away).
- **Menu bar** (macOS only; a collapsible card that expands its sub-options while on): the master switch (an icon in the menu bar to view unread sessions and open the app); while on it expands left click (raise the app / open the menu; right click always opens the menu) and show unread count.
- **Alert rules**: the four trigger kinds - approval requests, reply or choice needed, reply ready, task interrupted ("reply or choice needed" controls both choice and input notices); privacy mode (notification bodies become empty and only the kind and session title remain; diagnostics hide the session title); ignore subagent alerts; the muted-session list (shows session titles, unmute one entry or all of them).
- **Developer mode** (a collapsible card that expands its sub-options while on): off by default; expanded it offers quick tests (synthetic approval / reply ready / task interrupted notices, also written to the menu-bar unread list when it is on, with the latest result on the status line) and diagnostics (notification permission, connection state, window role, the latest delivery or suppression kind and reason, menu bar status; refreshed on page open, settings save and test trigger, and on returning to the window while expanded; a compatibility hint appears when the host is newer than any verified version and events keep failing validation).
- **Restore defaults**: the footer button below the cards; it asks for an in-place second confirmation and keeps muted sessions.

By default completed notices are shown only when the window is blurred or idle. The completed-notification policy and auto-withdraw on return live in settings; the current settings page provides no controls for them.

### Other behavior

- **Session mute**: use "Mute this session" or "Unmute" in a sidebar session's context menu; the state is saved by the plugin and shared across windows, and muted sessions never produce notifications.
- **Clicking a notification**: focuses the window and opens the matching session; on Windows Desktop, a minimized or hidden main window is also raised to the front, while macOS and Linux focus the window directly.
- **Menu-bar badge (macOS)**: left click raises the main window by default (including one hidden via the red close button), and settings can switch it to opening the unread menu; right click opens the unread session list and jumps to one, or marks all read / pauses desktop popups; unread is deduplicated per session and capped at "99+", privacy mode hides session titles in the list, and turning off "show unread count" leaves only the icon.
- **Permission denied**: the plugin neither throws nor retries; the diagnostics card shows "Not authorized", the latest delivery line shows the suppression reason, and everything else keeps working; once notifications are allowed again, the next event is delivered normally.

## Privacy and permissions

- Settings are stored locally only; no telemetry and no external network access.
- Notification bodies come from session titles and a plain-text snippet of the last assistant reply (Markdown stripped and truncated); privacy mode empties the body. The diagnostics card never shows notification bodies.
- Notifications are created inside DeepSeek Harness's renderer without replacing the app icon; notification permission is managed by the OS.
- All network requests accept loopback connections only and reject cross-site or proxied requests.

## Local development

For local development run `npm install`, `npm run build` and `npm test`; see [AGENTS.md](AGENTS.md) for the full command list and gates, [architecture.md](docs/contracts/architecture.md) for the contracts, and [host-baseline-notes.md](docs/reference/host-baseline-notes.md) for host findings.

## Related projects

DeepSeek Harness plugins and engineering skills maintained by the same author:

- **[dsh-skill-panel](https://github.com/Ztqing4Agents/dsh-skill-panel)** (`@ztqing4agents/dsh-skill-panel`) — a DSH skill manager matching the native Plugins panel for built-in, local, and SkillHub skills.
- **[dev-docs-standards](https://skillhub.cn/skills/indiv-ztqing/dev-docs-standards)** ([GitHub source](https://github.com/Ztqing4Agents/Skills/tree/skill/dev-docs-standards)) — a standardized writing and gate guide for development docs, used to build and check this repository's documentation; searchable and installable from **Discover** in `dsh-skill-panel`.

## Acknowledgements

Thanks to [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness), [chromoany/dsh-notify-me](https://github.com/chromoany/dsh-notify-me), and [ROYLeXJ/dsh-notify-tray](https://github.com/ROYLeXJ/dsh-notify-tray) for the reference and inspiration across the host framework, plugin extension mechanisms, and desktop notification practices.

## License

Released under the [MIT](LICENSE) license.
