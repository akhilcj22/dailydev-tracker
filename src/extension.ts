import * as vscode from 'vscode';
import * as db from './db';
import * as session from './session';
import * as dashboard from './dashboard';
import * as reminder from './reminder';
import * as focusMode from './focusMode';
import * as smartReminders from './smartReminders';
import { promptForProjectName } from './taskPicker';
import { promptForDurationMinutes } from './prompts';
import { showStartTaskModal } from './startTaskModal';
import { Project, WorkLogWithProjectName } from './models';
import { formatDuration } from './time';
import { formatIstDateTime, fromIstComponents, toIstCalendar } from './istTime';

/** Total tracked time so far today (IST calendar day), across all finished entries. */
function getTodaysTotalMs(): number {
	const cal = toIstCalendar(new Date());
	const dayStart = fromIstComponents(cal.getUTCFullYear(), cal.getUTCMonth(), cal.getUTCDate(), 0, 0, 0);
	const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
	const logs = db.listFinishedWorkLogsBetween(dayStart.toISOString(), dayEnd.toISOString());
	const totalSeconds = logs.reduce((sum, log) => sum + (log.durationSeconds ?? 0), 0);
	return totalSeconds * 1000;
}

function formatStoppedMessage(stopped: { label: string; description: string; durationSeconds: number }): string {
	return `Stopped: ${stopped.label} — ${stopped.description} (${formatDuration(stopped.durationSeconds * 1000)}) · Today's total: ${formatDuration(getTodaysTotalMs())}`;
}

async function startNewTaskFlow(context: vscode.ExtensionContext): Promise<void> {
	const result = await showStartTaskModal();
	if (!result) {
		return;
	}
	await session.beginSession(context, result.target, result.description, result.startTime);
	vscode.window.showInformationMessage(`Started: ${result.target.label} — ${result.description}`);
}

async function switchTaskFlow(context: vscode.ExtensionContext): Promise<void> {
	// Ask for and validate the next task before stopping the current one. If the user
	// cancels the modal, the existing session remains active and its timer is untouched.
	const result = await showStartTaskModal();
	if (!result) {
		return;
	}

	const stopped = await session.stopSession(context);
	if (stopped) {
		vscode.window.showInformationMessage(formatStoppedMessage(stopped));
	}

	await session.beginSession(context, result.target, result.description, result.startTime);
	vscode.window.showInformationMessage(`Started: ${result.target.label} — ${result.description}`);
}

function formatEntryTimeRange(entry: WorkLogWithProjectName): string {
	const start = formatIstDateTime(new Date(entry.startTime));
	const minutes = Math.round((entry.durationSeconds ?? 0) / 60);
	return `${start} — ${minutes} min`;
}

export async function activate(context: vscode.ExtensionContext) {
	await db.init(context);
	console.log('DailyDev Tracker is active!');
	await session.restoreOnActivate(context);
	reminder.activateReminders(context);
	await focusMode.activate(context);
	smartReminders.activateSmartReminders(context);
	dashboard.activateStatusBarButton(context);

	const addProjectCommand = vscode.commands.registerCommand('dailydev-tracker.addProject', async () => {
		const name = await promptForProjectName();
		if (!name) {
			return;
		}
		db.addProject(name);
		vscode.window.showInformationMessage(`Project "${name}" added.`);
	});


	const manageProjectsCommand = vscode.commands.registerCommand('dailydev-tracker.manageProjects', async () => {
		const categories = ['Development', 'Bug Fixing', 'Client Support', 'Research', 'Learning', 'Other'];
		const chooseDetails = async (project?: Project) => {
			const selectedCategory = await vscode.window.showQuickPick(
				[...categories.map((label) => ({ label })), { label: '$(edit) Custom category...' }],
				{ placeHolder: 'Choose a project category', title: project ? project.name : 'New project category' }
			);
			if (!selectedCategory) {
				return undefined;
			}
			let category = selectedCategory.label;
			if (category.includes('Custom category')) {
				const custom = await vscode.window.showInputBox({
					prompt: 'Enter a category name',
					value: project?.category ?? '',
					validateInput: (value) => value.trim() ? undefined : 'Category cannot be empty'
				});
				if (!custom) {
					return undefined;
				}
				category = custom.trim();
			}
			const tagsInput = await vscode.window.showInputBox({
				prompt: 'Enter tags separated by commas (optional)',
				placeHolder: 'Python, Frappe, ERP',
				value: project?.tags.join(', ') ?? ''
			});
			if (tagsInput === undefined) {
				return undefined;
			}
			const tags = [...new Set(tagsInput.split(',').map((tag) => tag.trim()).filter(Boolean))];
			const description = await vscode.window.showInputBox({
				prompt: 'Short project description (optional)',
				placeHolder: 'What is this project about?',
				value: project?.description ?? ''
			});
			if (description === undefined) {
				return undefined;
			}
			const repository = await vscode.window.showOpenDialog({
				canSelectFiles: false,
				canSelectFolders: true,
				canSelectMany: false,
				openLabel: 'Link Local Repository',
				title: 'Select a local Git repository (optional)'
			});
			let repositoryPath = project?.repositoryPath ?? '';
			if (repository?.[0]) {
				const gitDirectory = vscode.Uri.joinPath(repository[0], '.git');
				try {
					await vscode.workspace.fs.stat(gitDirectory);
				} catch {
					vscode.window.showErrorMessage('The selected folder is not a Git repository (.git was not found).');
					return undefined;
				}
				repositoryPath = repository[0].fsPath;
			}
			return { category, tags, description: description.trim(), repositoryPath };
		};

		const action = await vscode.window.showQuickPick(
			[{ label: '$(add) Add project' }, { label: '$(list-unordered) Edit / archive projects' }],
			{ placeHolder: 'Manage your projects' }
		);
		if (!action) {
			return;
		}

		if (action.label.includes('Add project')) {
			const name = await promptForProjectName();
			if (!name) {
				return;
			}
			const details = await chooseDetails();
			if (!details) {
				return;
			}
			db.addProject(name, details.category, details.tags, details.description, details.repositoryPath);
			vscode.window.showInformationMessage(`Project "${name}" added.`);
			return;
		}

		const projects = db.listProjects(true);
		if (!projects.length) {
			vscode.window.showInformationMessage('No projects found. Add a project first.');
			return;
		}
		const picked = await vscode.window.showQuickPick(
			projects.map((project) => ({
				label: project.name,
				description: `${project.category} · ${project.tags.join(', ') || 'No tags'}${project.archived ? ' · Archived' : ''}`,
				project
			})),
			{ placeHolder: 'Select a project to manage', matchOnDescription: true }
		);
		if (!picked) {
			return;
		}
		const project = picked.project;
		const choices = [
			{ label: '$(edit) Edit project details' },
			...(project.repositoryPath ? [{ label: '$(folder-opened) Open linked repository' }] : []),
			{ label: project.archived ? '$(refresh) Restore project' : '$(archive) Archive project' }
		];
		const selected = await vscode.window.showQuickPick(choices, { placeHolder: project.name });
		if (!selected) {
			return;
		}
		if (selected.label.includes('Open linked repository')) {
			await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(project.repositoryPath), false);
		} else if (selected.label.includes('Edit')) {
			const details = await chooseDetails(project);
			if (!details) {
				return;
			}
			db.updateProjectDetails(project.id, details.category, details.tags, details.description, details.repositoryPath);
			vscode.window.showInformationMessage(`Updated "${project.name}".`);
		} else {
			const archived = !project.archived;
			db.setProjectArchived(project.id, archived);
			vscode.window.showInformationMessage(archived ? `Archived "${project.name}". Existing time entries were kept.` : `Restored "${project.name}".`);
		}
	});

	const startTaskCommand = vscode.commands.registerCommand('dailydev-tracker.startTask', async () => {
		const current = session.getSession(context);
		if (current) {
			const choice = await vscode.window.showWarningMessage(
				`A task is already running: ${current.label} — ${current.description}. Switch to a new task instead?`,
				'Switch Task'
			);
			if (choice === 'Switch Task') {
				await switchTaskFlow(context);
			}
			return;
		}
		await startNewTaskFlow(context);
	});

	const switchTaskCommand = vscode.commands.registerCommand('dailydev-tracker.switchTask', async () => {
		await switchTaskFlow(context);
	});

	const pauseTaskCommand = vscode.commands.registerCommand('dailydev-tracker.pauseTask', async () => {
		const result = await session.pauseSession(context);
		if (result === 'none') {
			vscode.window.showWarningMessage('No active task to pause.');
		} else if (result === 'already-paused') {
			vscode.window.showInformationMessage('Task is already paused.');
		} else {
			vscode.window.showInformationMessage('Task paused.');
		}
	});

	const resumeTaskCommand = vscode.commands.registerCommand('dailydev-tracker.resumeTask', async () => {
		const result = await session.resumeSession(context);
		if (result === 'none') {
			vscode.window.showWarningMessage('No active task to resume.');
		} else if (result === 'not-paused') {
			vscode.window.showInformationMessage('Task is not paused.');
		} else {
			vscode.window.showInformationMessage('Task resumed.');
		}
	});

	const stopTaskCommand = vscode.commands.registerCommand('dailydev-tracker.stopTask', async () => {
		const result = await session.stopSession(context);
		if (!result) {
			vscode.window.showWarningMessage('No active task to stop.');
			return;
		}
		vscode.window.showInformationMessage(formatStoppedMessage(result));
	});

	const showActiveTaskMenuCommand = vscode.commands.registerCommand('dailydev-tracker.showActiveTaskMenu', async () => {
		const current = session.getSession(context);
		if (!current) {
			vscode.window.showInformationMessage('No active task.');
			return;
		}
		const items: vscode.QuickPickItem[] = current.pausedAt
			? [{ label: '$(play) Resume' }, { label: '$(primitive-square) Stop' }]
			: [{ label: '$(debug-pause) Pause' }, { label: '$(primitive-square) Stop' }, { label: '$(arrow-swap) Switch Task' }];
		const picked = await vscode.window.showQuickPick(items, {
			placeHolder: `${current.label}: ${current.description}`
		});
		if (!picked) {
			return;
		}
		if (picked.label.includes('Resume')) {
			await vscode.commands.executeCommand('dailydev-tracker.resumeTask');
		} else if (picked.label.includes('Pause')) {
			await vscode.commands.executeCommand('dailydev-tracker.pauseTask');
		} else if (picked.label.includes('Stop')) {
			await vscode.commands.executeCommand('dailydev-tracker.stopTask');
		} else if (picked.label.includes('Switch')) {
			await switchTaskFlow(context);
		}
	});

	const editEntryDurationCommand = vscode.commands.registerCommand('dailydev-tracker.editEntryDuration', async () => {
		const entries = db.listFinishedWorkLogs(20);
		if (entries.length === 0) {
			vscode.window.showInformationMessage('No finished entries to edit yet.');
			return;
		}
		const items = entries.map((entry) => ({
			label: `${entry.projectName} — ${entry.description}`,
			description: formatEntryTimeRange(entry),
			entry
		}));
		const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Select an entry to correct' });
		if (!picked) {
			return;
		}

		const minutes = await promptForDurationMinutes(
			`Corrected duration in minutes for "${picked.entry.description}"`,
			Math.round((picked.entry.durationSeconds ?? 0) / 60)
		);
		if (!minutes) {
			return;
		}

		db.updateWorkLogDuration(picked.entry.id, minutes * 60);
		vscode.window.showInformationMessage('Duration updated.');
	});

	const showDashboardCommand = vscode.commands.registerCommand('dailydev-tracker.showDashboard', () => {
		dashboard.showDashboard(context);
	});

	context.subscriptions.push(
		addProjectCommand,
		manageProjectsCommand,
		startTaskCommand,
		switchTaskCommand,
		pauseTaskCommand,
		resumeTaskCommand,
		stopTaskCommand,
		showActiveTaskMenuCommand,
		editEntryDurationCommand,
		showDashboardCommand
	);
}

export function deactivate() {
	session.dispose();
	dashboard.dispose();
	reminder.dispose();
	focusMode.dispose();
	smartReminders.dispose();
}
