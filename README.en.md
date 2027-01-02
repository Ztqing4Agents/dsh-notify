# dsh-notify

**English** | [简体中文](README.md) | [Changelog](CHANGELOG.md)

[![npm package](https://img.shields.io/npm/v/%40ztqing4agents%2Fdsh-notify?label=npm%20package)](https://www.npmjs.com/package/@ztqing4agents/dsh-notify) [![npm downloads](https://img.shields.io/npm/dt/%40ztqing4agents%2Fdsh-notify?label=npm%20downloads)](https://www.npmjs.com/package/@ztqing4agents/dsh-notify) [![DSH](https://img.shields.io/badge/DSH-0.4.x-4B6EF5)](#compatibility-and-privacy) ![Node](https://img.shields.io/badge/Node-%3E%3D20-339933) [![license](https://img.shields.io/github/license/Ztqing4Agents/dsh-notify)](LICENSE)

Native desktop notifications and macOS menu bar unread badge for DeepSeek Harness, click to jump to the session.

![macOS notification banner: an approval request notice with the native DSH app icon](https://raw.githubusercontent.com/Ztqing4Agents/dsh-notify/main/docs/assets/notification-banner.png)

## Features

- **Native experience, app icon preserved**: notifications arrive as system notifications; click one to jump straight back to the session and raise its window.
- **macOS menu bar unread badge**: a whale icon that adapts to light and dark appearance plus the unread session count, so you can check and jump to unread sessions at any time.
- **Multi-window dedupe and precise noise control**: several windows notify only once; per-kind switches, foreground idle detection, folding of consecutive completions, session mute and subagent mute.
- **Works out of the box, recovers on its own**: settings live on the plugin detail page with one-click tests and status diagnostics; reconnects automatically and never replays history after a restart.
- **Local by design, privacy in your hands**: no third-party runtime dependencies and no telemetry; privacy mode hides notification bodies and menu bar titles.

## Installation

1. Open DSH Desktop → **Plugins** → **Add plugin**, enter `@ztqing4agents/dsh-notify` and finish the installation.
2. Fully quit and reopen DSH Desktop so the plugin takes effect; the DSH Desktop configuration is managed by the desktop client, so do not change it with command-line tools.
3. Open **Plugins → Native Notifications → Settings** (the package name in the plugin list is `@ztqing4agents/dsh-notify`), make sure "Desktop notifications" is on, expand "Developer mode" to send a test notification, and allow notifications for DeepSeek Harness when the OS asks.

## Usage

### Notice kinds

| Kind | Trigger | Content |
| --- | --- | --- |
| Approval requested | A tool call awaits approval, or a question not folded into a tool call | Tool name and reason (single-line text) |
| Choice needed | A question with options, or a request for plan review | Text of the first question |
| Input needed | A question that needs free-form input | Text of the first question |
| Reply ready | A turn ends normally, or a long-running task completes | Session title and a snippet of the last reply (when available) |
| Task interrupted | A turn ends with an error, max tokens or blocked, or a long-running task is blocked | Error message or blocking reason |

Consecutive completions within a short window fold into one "N background tasks completed" summary; approval, choice, input and task interrupted notices are never delayed or folded.

### Settings and mute

Open **Plugins → Native Notifications → Settings**:

![Plugin detail page Settings tab](https://raw.githubusercontent.com/Ztqing4Agents/dsh-notify/main/docs/assets/settings-page.png)

- **Desktop notifications**: the master switch (off stops popups without affecting the menu bar) and foreground idle reminders (configurable idle threshold; a blurred window always counts as away).
- **Menu bar (macOS only)**: controls the menu bar icon switch, the left-click action and the unread count (see "macOS menu bar" below).
- **Alert rules**: the four trigger switches ("reply or choice needed" controls both choice and input), privacy mode, ignoring subagent alerts and the session mute master switch; the muted list shows each session's workspace and jumps straight to the session on click; reply ready notices by default appear only when the window is blurred or idle.
- **Developer mode and Restore defaults**: collapsed by default; expanded it offers one-click tests and runtime diagnostics; Restore defaults asks for a second confirmation and resets only preference switches, keeping muted sessions.
- **Session context-menu mute and badge**: mute or unmute directly from a sidebar session's context menu; muted sessions display a trailing mute icon in the sidebar, shared across windows.

### macOS menu bar

The status bar shows a whale icon that adapts to light and dark appearance and the unread session count, deduplicated per session and capped at `99+`; with "Show unread count" off only the icon remains.
Left click raises the main window by default (including one hidden by the red close button) and can be switched to opening the menu; right click always opens the unread list to jump to a session, mark all read or pause desktop popups; privacy mode hides session titles in the list.

## Compatibility and privacy

| Item | Value |
| --- | --- |
| Supported host range | DeepSeek Harness 0.4.x (`>=0.4.0-0 <0.5.0-0`) |
| Platforms | macOS Desktop verified on real hardware (including menu bar unread and click-to-raise); Windows / Linux support system notifications (Windows Desktop supports click-to-raise) |

- All settings and communication stay on this machine, with no external network access and no telemetry.
- Notification bodies come from session titles and a plain-text snippet of the last reply, and are empty in privacy mode; notification permission is managed by the operating system.

<details><summary>More behavior and boundaries</summary>

- **Clicking a notification**: focuses the window and opens the matching session; when the main window is minimized or hidden, macOS and Windows Desktop raise it again, while Linux focuses the window directly.
- **Permission not granted**: the plugin neither throws nor retries; diagnostics show "Not authorized" with the reason, everything else keeps working, and delivery resumes once notifications are allowed again.

</details>

## Local development

Run in the repository root:

```bash
npm install
npm run build
npm test
npm pack
```

Then pick this repository or the generated `.tgz` in DSH Desktop's "Add plugin" dialog and restart; rebuild and restart after editing the source. Full commands and gates: [AGENTS.md](AGENTS.md); contracts: [architecture.md](docs/contracts/architecture.md); host findings: [host-baseline-notes.md](docs/reference/host-baseline-notes.md).

## Related projects

- **[dsh-skill-panel](https://github.com/Ztqing4Agents/dsh-skill-panel)** (`@ztqing4agents/dsh-skill-panel`) — a DSH skill manager matching the native Plugins panel for built-in, local, and SkillHub skills.
- **[dev-docs-standards](https://skillhub.cn/skills/indiv-ztqing/dev-docs-standards)** ([GitHub source](https://github.com/Ztqing4Agents/Skills/tree/skill/dev-docs-standards)) — a standardized writing and gate guide for development docs, used to build and check this repository's documentation; searchable and installable from **Discover** in `dsh-skill-panel`.

## Acknowledgements

Thanks to [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness), [chromoany/dsh-notify-me](https://github.com/chromoany/dsh-notify-me), and [ROYLeXJ/dsh-notify-tray](https://github.com/ROYLeXJ/dsh-notify-tray) for the reference and inspiration across the host framework, plugin extension mechanisms, and desktop notification practices.

## License

Released under the [MIT](LICENSE) license.
