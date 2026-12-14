# Architecture

This document describes the current DailyDev Tracker implementation (extension version 0.3.0).

## 1. High-level design

DailyDev Tracker is a local-first VS Code extension. The extension host owns task/session operations, project management, reminders, persistence, and report aggregation. A VS Code webview renders the dashboard and sends user actions back to the extension host through typed message names.

```text
VS Code Extension Host
  ├── extension.ts       Commands and user workflows
  ├── session.ts         Active timer and recovery
  ├── taskPicker.ts      Project / Client Support selection
  ├── startTaskModal.ts  Task start form
  ├── reminder.ts        IST-based reminder scheduling
  ├── dashboard.ts       Report state, webview, exports
  ├── analytics.ts       Descriptive productivity metrics
  ├── istTime.ts         IST calendar/date helpers
  └── db.ts              SQL.js, migrations, encryption, persistence
          │
          ▼
  Encrypted local SQLite database
          │
          ▼
  VS Code Dashboard Webview
  (renders state; sends commands/messages to extension host)
```

The database is the durable source of truth for work entries and the active-session journal. VS Code `globalState` is retained as a compatibility mirror for the active session and stores reminder bookkeeping. The encryption key is stored separately from the encrypted database.

## 2. Source layout

| Path | Responsibility |
|---|---|
| `src/extension.ts` | Registers commands and coordinates task/project workflows |
| `src/session.ts` | Starts, pauses, resumes, stops, and restores active sessions; updates status bar |
| `src/taskPicker.ts` | Project and Client Support selection |
| `src/startTaskModal.ts` | Task start form and start-time input |
| `src/dashboard.ts` | Dashboard state, webview HTML, filters, period navigation, copy/export |
| `src/analytics.ts` | Pure productivity calculations and IST daily interval bucketing |
| `src/db.ts` | SQL.js schema, additive migrations, queries, encrypted persistence |
| `src/reminder.ts` | Config-driven reminder scheduling and catch-up logic |
| `src/istTime.ts` | IST calendar conversion helpers |
| `src/models.ts` | Project, work-log, and active-session TypeScript contracts |
| `src/test/` | Extension, database, time tracking, dashboard, reminder, and analytics tests |

## 3. Core domain model

### Project

A project contains:

- `id`: local database identifier.
- `name`: case-insensitive unique project name.
- `description`: optional project description.
- `category`: built-in or custom category (defaults to Other for older records).
- `tags`: de-duplicated list stored as JSON text in SQLite.
- `repositoryPath`: optional local filesystem path to a Git repository.
- `createdAt`: creation timestamp.
- `archived`: whether the project is hidden from active project selection.

Categories are stored as project metadata, not as a separate normalized category table. Custom category names are supported.

### Work log

A work log represents one task entry:

- Optional `project_id` (NULL for Client Support).
- Work category: `project` or `client-support`.
- Task description.
- Start and end timestamps.
- Tracked duration in seconds.
- Completion flag.

A project may have many work logs. Archiving a project does not cascade-delete those logs.

### Work-log segments

Each active/pause/resume cycle is represented as an interval in `work_log_segments`. A segment has a start timestamp and an optional end timestamp. This interval journal allows the application to exclude paused time and split daily reporting at IST midnight.

### Active session

The active-session state records the current work-log ID, project/category, task label/description, start time, accumulated pause time, and current pause timestamp. The database journal is authoritative; a legacy/globalState copy supports compatibility and recovery.

## 4. Persistence and schema evolution

The database is implemented with SQL.js and stored in the extension's VS Code global storage directory as `dailydev-tracker.sqlite`. The database file is encrypted before it is written.

The schema includes these tables:

| Table | Purpose |
|---|---|
| `projects` | Project metadata and archive state |
| `work_logs` | Task entries and final durations |
| `work_log_segments` | Active intervals used for pause and daily aggregation |
| `active_session_state` | Durable active-session journal |

Schema evolution is additive. Initialization checks existing table columns and adds missing fields with defaults. Current project migrations add category, tags, description, and repository path. Work-log migrations add completion state and legacy-duration compatibility. This allows older local databases to gain new fields without recreating project/work-log records.

## 5. Task lifecycle

### Start

1. The user selects a project or Client Support and enters a description.
2. The extension creates a work-log row.
3. It creates an open interval in `work_log_segments`.
4. It persists the active-session state.
5. The status bar timer begins updating.

### Pause and resume

- Pause closes the current interval and stores the pause timestamp.
- Resume opens another interval and accumulates the paused duration.
- Elapsed-time calculations subtract accumulated pause time.
- The work-log row remains the same across pause/resume cycles.

### Stop

1. The current interval is closed (or the pause-start moment is used if the task is paused).
2. The final duration is calculated, excluding pauses.
3. The work log is marked finished.
4. The active-session journal is cleared.
5. The status bar returns to its idle state.

### Switch and resume a previous entry

Switching finishes the active task and proceeds through the new-task flow. Resuming a finished entry reopens that work-log row and accumulates the new stint into the existing entry rather than creating a separate unrelated row.

### Crash recovery

At activation, the extension reconciles the active-session journal with the open work-log and interval records. This covers interruption between writing the work-log row, interval, and session state. A finished row is not resurrected as active.

## 6. Dashboard and reporting flow

1. The dashboard calculates the selected period boundaries.
2. The database returns finished work logs in that range.
3. The dashboard joins project metadata to resolve category labels.
4. Project/category filters are applied to the selected entries.
5. Totals and descriptive analytics are derived from those filtered entries.
6. The database aggregates daily time from work-log segments, splitting intervals at IST midnight and excluding pauses.
7. The extension posts a state snapshot to the webview.
8. Webview actions are sent to the extension host; the host validates/handles them and posts refreshed state.

The dashboard supports day, week, month, and custom date ranges. Date boundaries use IST. The daily trend is based on actual intervals rather than assigning an entire cross-midnight session to its start date. Older work logs without interval history use the legacy start-date fallback.

### Analytics definitions

- Average session: total non-negative entry durations divided by entry count, rounded to seconds.
- Longest session: maximum non-negative entry duration.
- Top project: project with the greatest total duration in the selected entries.
- Most productive day: date with the greatest daily interval total.
- Daily trend: ordered daily interval totals.

The application intentionally does not create a synthetic productivity score.

## 7. Reminder scheduling

Reminder settings are read from VS Code configuration. The reminder scheduler:

- Uses IST calendar/time calculations.
- Selects the next configured working day and reminder time.
- Stores the last reminder date in VS Code globalState to avoid showing it more than once per day.
- Can issue a catch-up reminder when VS Code activates after the configured time.
- Reschedules when reminder settings change.

## 8. Local repository association

A project can store a local repository folder path. The project-management flow checks for a `.git` entry using VS Code filesystem APIs. The user can later open the stored path as a VS Code folder.

This feature does not invoke Git commands, read commit history, inspect remotes, connect to GitHub, or send repository paths to a service. It is a folder shortcut/association only.

## 9. Architectural boundaries

- No backend service or account system is required.
- Project and work-log data are stored locally.
- The dashboard webview does not directly query SQLite; it requests state through extension-host messages.
- Report exports are generated locally.
- The extension's network restrictions are described in [Data & Security](data-and-security.md).
