# Development & Testing

This guide is for contributors working on DailyDev Tracker.

## 1. Prerequisites

The repository currently targets:

- Node.js 24 (used by CI).
- npm with the committed `package-lock.json`.
- VS Code Engine `^1.150.0` as declared in `package.json`.
- A desktop/display-capable test environment for the VS Code integration tests. CI runs tests under `xvfb-run` on Ubuntu.

Use the Node version expected by CI to avoid differences in dependency resolution and packaging.

## 2. Set up the repository

```sh
git clone https://github.com/akhilcj22/dailydev-tracker.git
cd dailydev-tracker
npm ci
```

Open the folder in VS Code. Use the Run and Debug view to launch the extension development host using the repository's available launch configuration, if present.

## 3. Build and validation commands

| Command | Purpose |
|---|---|
| `npm ci` | Install exact dependencies from the lockfile |
| `npm run check-types` | Run TypeScript type checking |
| `npm run lint` | Run ESLint over `src` |
| `npm run compile` | Type-check, lint, and compile the extension bundle |
| `npm run compile-tests` | Compile test TypeScript and copy the SQL.js WASM runtime |
| `npm test` | Run VS Code extension tests |
| `npm run package` | Validate and build the production extension bundle |
| `npm run package:vsix` | Create a VSIX package |

The `pretest` lifecycle also runs test compilation, extension compilation, and lint before invoking the VS Code test runner.

## 4. Test organization

Tests are under `src/test/`. Current suites cover areas including:

- Database initialization, migrations, project metadata, work-log queries, and interval aggregation.
- Time tracking, pause/resume/stop, and session recovery.
- Dashboard state, date navigation, filters, and report behaviour.
- Productivity analytics and IST midnight splitting.
- Reminder scheduling and catch-up behaviour.
- Extension command integration.

Database tests create isolated temporary storage directories and fake VS Code secret/global state interfaces so database behaviour can be tested without using the developer's live DailyDev data.

## 5. CI workflow

The GitHub Actions workflow runs on pushes to `master` and pull requests targeting `master`. It ignores Markdown-only and license-only changes.

The Build & Test job:

1. Checks out the repository.
2. Sets up Node.js 24.
3. Runs `npm ci`.
4. Runs `npm run compile` (type-check, lint, bundle).
5. Runs `xvfb-run -a npm test`.
6. Runs `npm run package`.

Documentation-only pull requests may not trigger this workflow because the workflow is configured with Markdown path ignores.

## 6. Contribution workflow

1. Start from an up-to-date `master`.
2. Create a focused feature or documentation branch.
3. Keep changes scoped and preserve existing behaviour/data compatibility.
4. Add or update tests for behavioural changes.
5. Run the relevant local checks.
6. Push the branch and open a pull request targeting `master`.
7. Review the diff and wait for applicable CI checks before merging.

Use merge commits when merging pull requests so individual commits and branch history remain visible. Do not merge a pull request without explicit maintainer approval.

## 7. Implementation guidelines

- Keep persistent user data in the encrypted database layer; do not add a remote backend without an explicit product/security decision.
- Prefer additive schema migrations with safe defaults. Do not drop or recreate project/work-log tables to add metadata.
- Keep paused time excluded from elapsed duration.
- Keep date calculations aligned with the existing IST helpers.
- For daily reports, use work-log intervals to split sessions across IST midnight; do not attribute an entire cross-midnight session to its start date.
- Keep analytics descriptive and transparent. Do not invent a productivity score.
- Treat project repository paths as local metadata; do not silently add network/GitHub access.
- Do not log or expose task descriptions, encryption keys, or database contents unnecessarily.
- Keep CSV/Excel export warnings because exported files are not encrypted.

## 8. Pull request checklist

- [ ] Scope and behaviour are documented.
- [ ] Existing database migration paths remain compatible.
- [ ] Tests cover new logic and important edge cases.
- [ ] Type checking and lint pass.
- [ ] Extension tests pass.
- [ ] VSIX packaging succeeds.
- [ ] No secrets, local database files, or real client data are committed.
- [ ] README/user documentation is updated where user-visible behaviour changes.
