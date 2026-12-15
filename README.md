# DailyDev Tracker

Track daily tasks and project-wise working time directly from VS Code — start/pause/stop a timer, review a dashboard of today's (or any past day's) work, get a configurable end-of-day reminder, and copy or export a ready-to-send timesheet.

## Features

- **Start/Pause/Resume/Stop/Switch** a task against a project or "Client Support" (for debugging/troubleshooting work that isn't tied to a specific project).
- **Project management** — assign built-in or custom categories, add comma-separated tags and descriptions, link a local Git repository, open the linked folder, and archive/restore projects without deleting historical work logs.
- **Status bar timer** — click it for a quick Pause/Stop/Switch menu while a task is running.
- **Dashboard** (`DailyDev: Show Dashboard`) — the active task with a live timer, daily/weekly/monthly reporting periods, custom date-range reports, project-wise totals, project filtering, period comparisons, work-consistency metrics, rule-based smart productivity insights, inline editing, backdated/forgotten-entry entry, and calendar navigation.
- **Copy Summary / Export CSV / Export Excel** from the dashboard — a project-grouped, timesheet-ready summary, CSV, or Excel-compatible XML workbook for the selected daily, weekly, monthly, or custom-range report.
- **Focus Mode** — run a 25/50/90-minute or custom countdown, pause/resume it, and get a completion notification. The focus timer runs independently of task tracking and survives VS Code restarts.
- **Smart break reminders** — receive a gentle reminder after a configurable amount of active tracking time, snooze it, or pause the current task to take a break. Reminders wait while a task is paused or VS Code is unfocused.
- **Daily reminder** at a configurable time and set of working days, with catch-up if VS Code was closed when it was due.
- **Crash recovery** — an unfinished session survives a VS Code restart and is restored on next launch.
- Smart productivity insights use transparent rules over locally stored time-tracking data; they do not call an AI service or create a synthetic productivity score.
- All data is stored locally, encrypted at rest, under VS Code's per-extension storage; nothing is sent over the network. See [Privacy & Security](#privacy--security).

## Documentation

Detailed guides are available in the [`docs/`](docs/README.md) folder:

- [User Guide](docs/user-guide.md)
- [Architecture](docs/architecture.md)
- [Data & Security](docs/data-and-security.md)
- [Development & Testing](docs/development.md)

## Commands

| Command | Description |
|---|---|
| `DailyDev: Start Task` | Pick a project (or Client Support) and describe the task to begin tracking. |
| `DailyDev: Add Project` | Add a new project without starting a task. |
| `DailyDev: Manage Projects` | Add projects with categories and tags, edit metadata, or archive/restore projects. |
| `DailyDev: Switch Task` | Stop the current task and start a new one in one step. |
| `DailyDev: Pause Task` / `DailyDev: Resume Task` | Pause or resume the active task's timer. |
| `DailyDev: Stop Task` | Stop and record the active task. |
| `DailyDev: Task Menu` | Quick menu for the active task (Pause/Resume/Stop/Switch). |
| `DailyDev: Correct Entry Duration` | Fix the duration of a past entry. |
| `DailyDev: Show Dashboard` | Open the task dashboard. |
| `DailyDev: Start Focus Session` | Start a timed focus session. |
| `DailyDev: Pause Focus Session` / `DailyDev: Resume Focus Session` | Pause or resume the focus countdown. |
| `DailyDev: End Focus Session` | End the current focus session. |

## Extension Settings

This extension contributes the following settings (`Ctrl+,` → search "DailyDev"):

- `dailydevTracker.reminderEnabled` — show a daily reminder to review tracked tasks (default: `true`).
- `dailydevTracker.reminderTime` — 24-hour `HH:mm` time for the reminder (default: `18:00`).
- `dailydevTracker.workingDays` — which weekdays to show the reminder on (default: Mon–Fri).
- `dailydevTracker.focusDurationMinutes` — default Focus Mode duration in minutes (default: 25; allowed: 5–180).
- `dailydevTracker.breakReminderEnabled` — enable smart break reminders (default: `true`).
- `dailydevTracker.breakReminderIntervalMinutes` — active tracking minutes between reminders (default: 90; allowed: 15–240).
- `dailydevTracker.breakReminderSnoozeMinutes` — additional active tracking minutes before a snoozed reminder returns (default: 10; allowed: 5–60).

## Privacy & Security

This extension is built to hold real client/project names and task descriptions from your employer's work, so it's designed to keep that data local and protected:

- **Local Git repository links.** A project may be linked to a folder containing a local `.git` directory or file. The path is stored in the encrypted local database; no remote GitHub API or network connection is used.
- **No network calls, ever.** Nothing is sent anywhere — enforced by an ESLint rule that fails the build if `http`/`https`/`net`/`dgram`/`tls`/`fetch` is ever imported.
- **Encrypted at rest.** The SQLite data file is encrypted with AES-256-GCM. The key is generated once and stored in your OS's secure credential store (Windows Credential Manager, macOS Keychain, or Linux Secret Service) via VS Code's `SecretStorage` API — not in the file itself.
  - If no OS keychain is available (e.g. a Linux/WSL setup without a secret-service daemon), the key falls back to a local file restricted to your user account, so the extension still works without hanging on startup. Either way, the data file itself is always encrypted.
- **Restricted file permissions.** The data file (and the fallback key file, if used) is set to be readable only by your OS user account.
- **A corrupted or unreadable data file never bricks the extension** — it's quarantined (renamed, not deleted) and a fresh database is started.
- **CSV and Excel-compatible exports are unencrypted files by nature** — the dashboard warns you before exporting, since an exported file is no longer protected by the above.
- **Scope of protection:** this defends against someone copying the data file later (a backup, a stolen laptop, another user account on the same machine). It is not a defense against malware already running as your own user — no desktop app sandboxing can prevent that.

## Contributing

Changes go through a pull request, not a direct push to `master`: open a branch, push it, open a PR, and wait for the "Build & Test" CI check to pass before merging. This is enforced by branch protection on `master`.

## Known Issues

- The occasional test run can hit timing flakiness under heavy load in a resource-constrained dev container (e.g. WSL2); this reflects test-environment contention, not a product bug.

## Release Notes

### 0.2.0

Encryption at rest, OS-keychain-backed key storage (with a safe local-file fallback), restricted file permissions, a no-network-calls lint guard, and a warning before CSV export.

### 0.1.0

First feature-complete release: project/task management, automatic time tracking with pause/resume/switch and crash recovery, the task dashboard, scheduled reminders, and the daily timesheet summary (copy/export/past-day review).
