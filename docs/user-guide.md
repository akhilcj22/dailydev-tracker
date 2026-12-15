# User Guide

DailyDev Tracker runs inside VS Code. It records the project (or Client Support work), task description, and elapsed working time. Data remains on the local machine.

## 1. Install the extension

The project currently distributes a VSIX package rather than relying on a Marketplace listing.

1. Obtain the `.vsix` release/build artifact.
2. Open VS Code and open the Extensions view (`Ctrl+Shift+X` on Windows/Linux or `Cmd+Shift+X` on macOS).
3. Open the Extensions view's **…** menu and choose **Install from VSIX…**.
4. Select the package and reload VS Code if prompted.

Alternatively, install from a terminal:

```sh
code --install-extension path/to/dailydev-tracker-0.3.0.vsix
```

The filename may differ if you are installing a development build. To confirm installation, open the Command Palette and search for `DailyDev`.

## 2. Start tracking work

1. Open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`).
2. Run **DailyDev: Start Task**.
3. Choose an existing project or **Client Support**.
4. Enter a short, useful task description and confirm the start flow.
5. The status bar displays the active task and elapsed time.

Use descriptions that will make sense in a timesheet later, for example: `Fix invoice tax calculation` or `Review API integration logs`.

### Timer controls

- **Pause Task**: pauses the current work interval. Paused time is excluded from the tracked duration.
- **Resume Task**: starts a new active interval for the same task.
- **Stop Task**: closes the active work entry and records its duration.
- **Switch Task**: finishes the current task and starts another one in a single workflow.
- **Task Menu**: opens the status-bar quick menu for pause, resume, stop, or switch.

The status bar can be clicked to open the active-task menu while a task is running or paused. When no task is active, it offers a way to start one.

### Recovering after a restart

An active session is persisted in the encrypted database. If VS Code closes unexpectedly, the extension checks the saved session and work-log interval journal at the next activation and attempts to restore the unfinished task. Review the restored task and stop it if the work had actually ended.

## 3. Manage projects

Run **DailyDev: Manage Projects**.

The management flow supports:

- Adding a project.
- Choosing a built-in category: Development, Bug Fixing, Client Support, Research, Learning, or Other.
- Entering a custom category.
- Adding comma-separated tags. Repeated tags are de-duplicated.
- Adding a short description.
- Linking an optional local Git repository folder.
- Editing project details.
- Archiving a project or restoring an archived project.
- Opening a linked repository folder in VS Code.

Project names are unique without regard to letter case. Archiving hides a project from the active project picker; it does not delete the project or its historical work logs. Archived projects remain available in project management and historical reporting.

### Link a local Git repository

During project creation or editing, choose a folder in the repository picker. The extension checks that the selected folder contains a `.git` entry (directory or worktree file). The selected local path is stored with the project.

Choose **Open linked repository** from that project's management actions to open the folder in VS Code. This is a local folder association only: the extension does not inspect commits, branches, remotes, or GitHub activity.

## 4. Use the dashboard

Run **DailyDev: Show Dashboard** from the Command Palette.

The dashboard includes:

- Active task and elapsed-time display.
- Daily, weekly, monthly, and custom date-range views.
- Previous/next period navigation and a Current button.
- Project and category filters.
- Work-entry rows and project totals.
- Summary cards for tracked time, work entries, and projects.
- Productivity insights, including comparisons with the previous period, active-day consistency, work streaks, and rule-based suggestions based on your tracked time and configured goals.
- Entry editing and resume actions where available.
- An option to add a forgotten/backdated entry for the current day.

### Date ranges and time zone

Dashboard calendar boundaries and reminder scheduling use Indian Standard Time (IST, UTC+05:30), not the machine's configured local time zone. A custom range requires valid start and end dates, with the start date on or before the end date.

Daily trend totals are derived from recorded work intervals. Intervals crossing IST midnight are split across the two calendar days. Paused intervals are not counted.

### Weekly productivity report and focus statistics

The weekly report summarizes active work days, average tracked time per calendar day, the highest-tracked day, and total tracked time. It appears when the **Weekly** reporting period is selected and follows the selected project and category filters.

Focus statistics summarize locally stored Focus Mode sessions for the selected reporting period: number of sessions, completed sessions, total focused time, and average focused time per session. Ending a session early records its elapsed portion; completed sessions are marked as completed. Up to 500 recent focus-session records are retained locally.

Configure these options in VS Code Settings (search for "DailyDev"):

- `dailydevTracker.focusStatsEnabled` — show or hide focus statistics in the dashboard (default: `true`).
- `dailydevTracker.focusWeeklyGoalMinutes` — weekly focus-time target in minutes (default: `600`; set to `0` to disable target progress text).

Focus statistics are descriptive and do not change task-tracking totals.

### Productivity insights

The dashboard derives descriptive statistics from the filtered entries:

- **Average session**: average duration per work entry.
- **Longest session**: longest recorded entry.
- **Top project**: project with the greatest total tracked time in the selected view.
- **Most productive day**: day with the greatest tracked time in the selected view.
- **Daily trend**: daily tracked-time totals.

Smart productivity insights summarize period-over-period changes, recorded work-day patterns, configured time goals, and the project receiving the most tracked time. Suggestions are generated with transparent local rules; they are not an AI assessment, a productivity score, or a measure of work quality. They use only the tracking data already available to the dashboard. An empty period displays an instruction to start tracking rather than fabricated results.

## 5. Copy and export reports

Use the dashboard actions:

- **Copy Summary** copies a readable text summary to the clipboard.
- **Export CSV** writes a CSV report.
- **Export Excel** writes an Excel-compatible XML workbook.

The exports include work-entry information such as date, project, category, task description, start/end time, and duration. Project/category filters and the selected report period determine the displayed report data.

**Important:** exported files are not encrypted by DailyDev Tracker. The dashboard displays a warning before writing CSV or Excel files. Store exports only in locations approved for the work information they contain.

## 6. Configure reminders

Open VS Code Settings and search for **DailyDev Tracker**.

| Setting | Default | Description |
|---|---|---|
| `dailydevTracker.reminderEnabled` | `true` | Enable or disable the daily review reminder |
| `dailydevTracker.reminderTime` | `18:00` | Reminder time in 24-hour `HH:mm` format |
| `dailydevTracker.workingDays` | Monday–Friday | Days on which the reminder should appear |

Reminder scheduling uses IST. If VS Code was closed when a reminder was due, the extension can show a catch-up reminder on activation, provided it has not already been shown that day. The reminder offers an **Open Dashboard** action.

## 7. Focus Mode

Run **DailyDev: Start Focus Session** and choose a 25-minute Pomodoro, 50-minute deep-focus session, 90-minute extended session, or a custom duration from 5 to 180 minutes. The countdown appears in the VS Code status bar. Click it to pause or end the session; use the Command Palette to resume a paused session. A completion notification appears when the countdown reaches zero.

Focus Mode is a timer and reminder, not a system-wide Do Not Disturb switch. It does not block notifications or change VS Code settings. It runs independently of work tracking: start or pause a work task separately when you need to control what time is recorded. An active or paused focus session is restored after VS Code restarts.

Configure `dailydevTracker.focusDurationMinutes` in Settings to change the default duration (25 minutes; allowed range 5–180 minutes).

## 8. Smart break reminders

When a task is actively being tracked, DailyDev Tracker can suggest a short break after a configurable period (90 minutes by default). The reminder appears only while VS Code is focused and the task timer is running; it waits during pauses and does not count paused time or earlier completed stints of a resumed work log.

Choose **Pause Task** to pause the work timer before taking a break, or **Remind me in 10 min** to snooze the suggestion. If the reminder is dismissed, it will wait for another full configured interval before appearing again. These reminders are local and do not send task information anywhere.

Settings:

- `dailydevTracker.breakReminderEnabled` — enable or disable the reminders (default: `true`).
- `dailydevTracker.breakReminderIntervalMinutes` — active tracking minutes between reminders (default: 90; allowed: 15–240).
- `dailydevTracker.breakReminderSnoozeMinutes` — additional active tracking minutes after snoozing (default: 10; allowed: 5–60).

## 9. Available commands

| Command | Purpose |
|---|---|
| `DailyDev: Start Task` | Start tracking a project task or Client Support work |
| `DailyDev: Add Project` | Add a project |
| `DailyDev: Manage Projects` | Add/edit projects, categories, tags, descriptions, repository links, archive/restore |
| `DailyDev: Switch Task` | Finish the current task and start another |
| `DailyDev: Pause Task` | Pause the active task |
| `DailyDev: Resume Task` | Resume a paused task |
| `DailyDev: Stop Task` | Finish the active task |
| `DailyDev: Task Menu` | Open active-task controls |
| `DailyDev: Correct Entry Duration` | Correct a past entry's duration |
| `DailyDev: Show Dashboard` | Open reports and insights |
| `DailyDev: Start Focus Session` | Start a timed focus session |
| `DailyDev: Pause Focus Session` | Pause the focus countdown |
| `DailyDev: Resume Focus Session` | Resume a paused countdown |
| `DailyDev: End Focus Session` | End the current focus session |

## Troubleshooting

- **No project appears:** check whether it has been archived. Restore it from **Manage Projects**.
- **A repository folder is rejected:** select the repository root, not a parent folder or a subfolder that does not contain `.git`.
- **The timer appears after restart:** this may be crash recovery. Check the task description and stop the session if it should no longer be active.
- **The database cannot be unlocked:** do not delete the database or key files. See [Data & Security](data-and-security.md#database-key-and-recovery).
- **The dashboard is empty:** check the selected period and clear project/category filters.

For a bug report, include the extension version, VS Code version, operating system, steps to reproduce, and relevant error output. Do not attach the database, encryption key, or real client/task data.
