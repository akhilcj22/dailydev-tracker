import * as assert from 'assert';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { computeElapsedMs } from '../session';
import { ActiveSession } from '../models';
import { formatIstTime24h } from '../istTime';
import * as dashboard from '../dashboard';
import { stubStartTaskModal, stubModalInput, findProjectOptionValue, stubGenericWebviewPanel } from './testUtils';

suite('time tracking', () => {
	test('computeElapsedMs excludes time spent paused', () => {
		const start = Date.UTC(2026, 0, 1, 9, 0, 0);
		const session: ActiveSession = {
			workLogId: 1,
			projectId: 1,
			category: 'project',
			label: 'ERPNext',
			description: 'Test',
			startTime: new Date(start).toISOString(),
			accumulatedPauseMs: 0,
			pausedAt: null
		};

		// Ran for 10s, then paused.
		const pausedAt = start + 10_000;
		const pausedSession: ActiveSession = { ...session, pausedAt: new Date(pausedAt).toISOString() };
		assert.strictEqual(computeElapsedMs(pausedSession, pausedAt + 999_999), 10_000, 'elapsed time must freeze while paused, regardless of reference time');

		// Resumed after a 5s pause, then ran for another 5s.
		const resumedSession: ActiveSession = { ...session, accumulatedPauseMs: 5_000, pausedAt: null };
		const referenceAfterResume = start + 10_000 + 5_000 + 5_000;
		assert.strictEqual(computeElapsedMs(resumedSession, referenceAfterResume), 15_000, 'elapsed time must resume counting from where it left off, excluding the paused gap');
	});

	suite('command flow', () => {
		async function getExtension(): Promise<vscode.Extension<unknown>> {
			const extension = vscode.extensions.getExtension('akhilcj22.dailydev-tracker');
			assert.ok(extension, 'extension should be discoverable by id');
			await extension!.activate();
			return extension!;
		}

		test('start, pause, resume, then stop records a finished entry and rejects a second stop', async () => {
			await getExtension();

			const originalShowInformationMessage = vscode.window.showInformationMessage;
			const originalShowWarningMessage = vscode.window.showWarningMessage;

			const infoMessages: string[] = [];
			const warningMessages: string[] = [];
			const projectName = `Smoke Pause Project ${Date.now()}`;

			try {
				(vscode.window as any).showWarningMessage = async (message: string) => {
					warningMessages.push(message);
					return undefined;
				};
				// Clear any session left dangling by a previous run before starting fresh.
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');
				warningMessages.length = 0;

				(vscode.window as any).showInformationMessage = async (message: string) => {
					infoMessages.push(message);
					return undefined;
				};

				const restoreModal = stubStartTaskModal(() => ({
					projectValue: 'add-new',
					newProjectName: projectName,
					description: 'Pause/resume task'
				}));
				await vscode.commands.executeCommand('dailydev-tracker.startTask');
				restoreModal();

				await vscode.commands.executeCommand('dailydev-tracker.pauseTask');
				await vscode.commands.executeCommand('dailydev-tracker.resumeTask');
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');
			} finally {
				(vscode.window as any).showInformationMessage = originalShowInformationMessage;
				(vscode.window as any).showWarningMessage = originalShowWarningMessage;
			}

			assert.ok(infoMessages.some((m) => m.startsWith('Started:') && m.includes(projectName)), 'expected a Started message');
			assert.ok(infoMessages.some((m) => /^Task paused\.?$/.test(m)), 'expected a paused confirmation');
			assert.ok(infoMessages.some((m) => /^Task resumed\.?$/.test(m)), 'expected a resumed confirmation');
			assert.ok(
				infoMessages.some((m) => m.startsWith('Stopped:') && /\d{2}:\d{2}:\d{2}/.test(m)),
				'expected a Stopped message with a formatted duration'
			);
			assert.ok(
				infoMessages.some((m) => m.startsWith('Stopped:') && m.includes("Today's total:")),
				'expected the Stopped message to include today\'s running total'
			);
			assert.ok(
				warningMessages.some((m) => m.includes('No active task to stop')),
				'the second stopTask call should warn that nothing is active'
			);
		});

		test('switching tasks stops the first entry and starts the next one, picking an existing project', async () => {
			await getExtension();

			const originalShowInformationMessage = vscode.window.showInformationMessage;
			const originalShowWarningMessage = vscode.window.showWarningMessage;

			const infoMessages: string[] = [];
			const projectA = `Smoke Switch A ${Date.now()}`;
			const projectB = `Smoke Switch B ${Date.now()}`;

			try {
				(vscode.window as any).showWarningMessage = async () => undefined;
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');

				(vscode.window as any).showInformationMessage = async (message: string) => {
					infoMessages.push(message);
					return undefined;
				};

				// Start on project A, creating it inline via the "+ Add new project..." option.
				let restoreModal = stubStartTaskModal(() => ({
					projectValue: 'add-new',
					newProjectName: projectA,
					description: 'Task on A'
				}));
				await vscode.commands.executeCommand('dailydev-tracker.startTask');
				restoreModal();

				// Create project B as a standalone project row (not starting a task on it yet)
				// via the plain "Add Project" command, so it already exists when we switch.
				const restoreAddProjectModal = stubModalInput(projectB);
				await vscode.commands.executeCommand('dailydev-tracker.addProject');
				restoreAddProjectModal();

				// Switch from A to B, picking B from the dropdown by name (real existing project).
				restoreModal = stubStartTaskModal((html) => {
					const projectBValue = findProjectOptionValue(html, projectB);
					return projectBValue ? { projectValue: projectBValue, description: 'Task on B' } : undefined;
				});
				await vscode.commands.executeCommand('dailydev-tracker.switchTask');
				restoreModal();

				// Clean up so this doesn't leak into later runs.
				(vscode.window as any).showInformationMessage = async () => undefined;
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');
			} finally {
				(vscode.window as any).showInformationMessage = originalShowInformationMessage;
				(vscode.window as any).showWarningMessage = originalShowWarningMessage;
			}

			assert.ok(infoMessages.some((m) => m.startsWith('Started:') && m.includes(projectA) && m.includes('Task on A')));
			assert.ok(infoMessages.some((m) => m.startsWith('Stopped:') && m.includes(projectA) && m.includes('Task on A')));
			assert.ok(infoMessages.some((m) => m.startsWith('Started:') && m.includes(projectB) && m.includes('Task on B')));
		});

		test('backdating the start time in the popup produces a correspondingly longer duration', async () => {
			await getExtension();

			const originalShowInformationMessage = vscode.window.showInformationMessage;
			const originalShowWarningMessage = vscode.window.showWarningMessage;

			const infoMessages: string[] = [];
			const projectName = `Smoke Backdate Project ${Date.now()}`;

			try {
				(vscode.window as any).showWarningMessage = async () => undefined;
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');

				(vscode.window as any).showInformationMessage = async (message: string) => {
					infoMessages.push(message);
					return undefined;
				};

				const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
				const backdatedTime = formatIstTime24h(tenMinutesAgo);

				const restoreModal = stubStartTaskModal(() => ({
					projectValue: 'add-new',
					newProjectName: projectName,
					description: 'Backdated task',
					startTime: backdatedTime
				}));
				await vscode.commands.executeCommand('dailydev-tracker.startTask');
				restoreModal();

				await vscode.commands.executeCommand('dailydev-tracker.stopTask');
			} finally {
				(vscode.window as any).showInformationMessage = originalShowInformationMessage;
				(vscode.window as any).showWarningMessage = originalShowWarningMessage;
			}

			const stoppedMessage = infoMessages.find((m) => m.startsWith('Stopped:') && m.includes(projectName));
			assert.ok(stoppedMessage, 'expected a Stopped message');
			const match = /(\d{2}):(\d{2}):(\d{2})/.exec(stoppedMessage!);
			assert.ok(match, 'expected a formatted HH:mm:ss duration');
			const totalSeconds = Number(match![1]) * 3600 + Number(match![2]) * 60 + Number(match![3]);
			// Allow a little slack for the HH:mm input's minute-level precision and test execution
			// time, but this must reflect the backdated start, not ~0s from "now".
			assert.ok(totalSeconds >= 9 * 60, `expected duration to reflect the backdated start time, got ${totalSeconds}s`);
		});

		test('cancelling task switch leaves the current task running', async () => {
			await getExtension();
			const originalShowInformationMessage = vscode.window.showInformationMessage;
			const originalShowWarningMessage = vscode.window.showWarningMessage;
			const projectName = `Switch Cancel ${Date.now()}`;

			try {
				(vscode.window as any).showInformationMessage = async () => undefined;
				(vscode.window as any).showWarningMessage = async () => undefined;
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');

				const restoreStart = stubStartTaskModal(() => ({
					projectValue: 'add-new',
					newProjectName: projectName,
					description: 'Keep this task running'
				}));
				await vscode.commands.executeCommand('dailydev-tracker.startTask');
				restoreStart();

				const restoreCancelledSwitch = stubStartTaskModal(() => undefined);
				await vscode.commands.executeCommand('dailydev-tracker.switchTask');
				restoreCancelledSwitch();

				const fakePanel = stubGenericWebviewPanel();
				try {
					await vscode.commands.executeCommand('dailydev-tracker.showDashboard');
					const state = fakePanel.posted.at(-1)?.state as { active: { label: string; description: string } | null };
					assert.ok(state.active, 'the original task should remain active after cancelling the switch');
					assert.strictEqual(state.active!.label, projectName);
					assert.strictEqual(state.active!.description, 'Keep this task running');
				} finally {
					fakePanel.closePanel();
					fakePanel.restore();
				}
			} finally {
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');
				(vscode.window as any).showInformationMessage = originalShowInformationMessage;
				(vscode.window as any).showWarningMessage = originalShowWarningMessage;
			}
		});

		test('dashboard summary and CSV export handle quoting, UTF-8, cancellation, and write errors', async () => {
			await getExtension();
			const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dailydev-dashboard-export-'));
			const csvPath = path.join(tempDir, 'daily-summary.csv');
			const originalInfo = vscode.window.showInformationMessage;
			const originalWarning = vscode.window.showWarningMessage;
			const originalError = vscode.window.showErrorMessage;
			const originalSaveDialog = vscode.window.showSaveDialog;
			let warningChoice: string | undefined = 'Export CSV';
			let saveUri: vscode.Uri | undefined = vscode.Uri.file(csvPath);
			let saveDialogCalls = 0;
			const errors: string[] = [];
			const projectName = `Export Test ${Date.now()}`;
			const fakePanel = stubGenericWebviewPanel();

			try {
				(vscode.window as any).showInformationMessage = async () => undefined;
				(vscode.window as any).showWarningMessage = async () => warningChoice;
				(vscode.window as any).showErrorMessage = async (message: string) => { errors.push(message); return undefined; };
				(vscode.window as any).showSaveDialog = async () => { saveDialogCalls++; return saveUri; };

				await vscode.commands.executeCommand('dailydev-tracker.stopTask');
				const restoreModal = stubStartTaskModal(() => ({
					projectValue: 'add-new',
					newProjectName: projectName,
					description: 'Fix, "quoted" task'
				}));
				await vscode.commands.executeCommand('dailydev-tracker.startTask');
				restoreModal();
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');

				await vscode.commands.executeCommand('dailydev-tracker.showDashboard');
				const summary = dashboard.buildSummary({
					period: 'day',
					customStartDate: '',
					customEndDate: '',
					selectedProject: '',
					selectedCategory: '',
					projectOptions: [projectName],
					categoryOptions: ['Other'],
					entryCount: 1,
					projectCount: 1,
					active: null,
					entries: [{
						id: 1,
						projectName,
						projectCategory: 'Other',
						description: 'Fix, "quoted" task',
						startDateLabel: 'Monday, 1 Jan 2026',
						startLabel: '9:00 AM',
						endLabel: '9:30 AM',
						durationLabel: '00:30:00',
						durationSeconds: 1800
					}],
					totals: [{ projectName, totalLabel: '00:30:00' }],
					grandTotalLabel: '00:30:00',
					dateLabel: 'Today — Monday, 1 Jan 2026',
					isToday: true,
					productivityConsistency: {
						activeDays: 1,
						periodDays: 1,
						consistencyPercent: 100,
						averageActiveDaySeconds: 1800,
						longestStreakDays: 1
					},
					smartInsights: [],
					comparison: {
						currentSeconds: 1800,
						previousSeconds: 900,
						changeSeconds: 900,
						changePercent: 100,
						direction: 'up',
						label: 'vs previous day'
					},
					goalTargetSeconds: 0,
					goalTrackedSeconds: 1800,
					goalProgressPercent: 0,
					goalSupported: true,
					focusStats: { sessionCount: 0, completedCount: 0, focusedSeconds: 0, averageSessionSeconds: 0 },
					focusStatsEnabled: true,
					focusWeeklyGoalMinutes: 600,
					analytics: {
						averageSessionSeconds: 1800,
						longestSessionSeconds: 1800,
						mostProductiveDay: 'Monday, 1 Jan 2026',
						topProject: projectName,
						dailyTotals: [{ date: 'Monday, 1 Jan 2026', durationSeconds: 1800 }]
					}
				});
				assert.ok(summary.includes('DailyDev Tracker'), 'summary should include the daily heading');
				assert.ok(summary.includes('Fix, "quoted" task'), 'summary should include the task description');
				assert.ok(summary.includes('Monday, 1 Jan 2026'), 'summary should include the entry date');

				await fakePanel.send({ type: 'exportCsv' });
				const csv = await fs.promises.readFile(csvPath);
				const csvText = csv.toString('utf8');
				assert.strictEqual(csvText.charCodeAt(0), 0xFEFF, 'CSV should include a UTF-8 BOM');
				assert.ok(csvText.includes('"Fix, ""quoted"" task"'), 'CSV should escape commas and embedded quotes');
				assert.ok(csvText.includes('\r\n'), 'CSV should use CRLF line endings');
				assert.ok(csvText.includes('Started,Project,Category,Task'), 'CSV should include the entry date column');

				warningChoice = undefined;
				const callsBeforeCancel = saveDialogCalls;
				await fakePanel.send({ type: 'exportCsv' });
				assert.strictEqual(saveDialogCalls, callsBeforeCancel, 'cancelling the warning should not open the save dialog');

				warningChoice = 'Export CSV';
				saveUri = undefined;
				const callsBeforeSaveCancel = saveDialogCalls;
				await fakePanel.send({ type: 'exportCsv' });
				assert.strictEqual(saveDialogCalls, callsBeforeSaveCancel + 1, 'the save dialog should open when export is confirmed');

				saveUri = vscode.Uri.file(tempDir); // writing to a directory must report an error
				await fakePanel.send({ type: 'exportCsv' });
				assert.ok(errors.some((message) => message.includes('Could not export DailyDev CSV')), 'write failures should be reported');

				const excelPath = path.join(tempDir, 'daily-summary.xml');
				warningChoice = 'Export Excel';
				saveUri = vscode.Uri.file(excelPath);
				await fakePanel.send({ type: 'exportExcel' });
				const excelText = await fs.promises.readFile(excelPath, 'utf8');
				assert.ok(excelText.includes('ss:Name="Work Entries"'), 'Excel export should include the work entries worksheet');
				assert.ok(excelText.includes('ss:Name="Project Totals"'), 'Excel export should include project totals worksheet');
				assert.ok(excelText.includes('Started'), 'Excel export should include the entry start-date column');
			} finally {
				fakePanel.closePanel();
				fakePanel.restore();
				(vscode.window as any).showInformationMessage = originalInfo;
				(vscode.window as any).showWarningMessage = originalWarning;
				(vscode.window as any).showErrorMessage = originalError;
				(vscode.window as any).showSaveDialog = originalSaveDialog;
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');
				fs.rmSync(tempDir, { recursive: true, force: true });
			}
		});

	});
});
