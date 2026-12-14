import * as vscode from 'vscode';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as db from './db';
import * as session from './session';
import { pickTaskTarget, promptForTaskDescription } from './taskPicker';
import { promptForDurationMinutes, promptForDescriptionEdit } from './prompts';
import { formatDuration } from './time';
import { calculateProductivityAnalytics } from './analytics';
import { formatIstDateLong, formatIstTime12h, fromIstComponents, toIstCalendar } from './istTime';

let panel: vscode.WebviewPanel | undefined;
let tickInterval: ReturnType<typeof setInterval> | undefined;
let statusBarButton: vscode.StatusBarItem | undefined;
/** Period offset from the current period; 0 = current period. Resets when the panel is reopened. */
let viewedDayOffset = 0;
type ReportPeriod = 'day' | 'week' | 'month' | 'custom';
let viewedPeriod: ReportPeriod = 'day';
let customStartDate = '';
let customEndDate = '';
let selectedProject = '';
let selectedCategory = '';

export function activateStatusBarButton(context: vscode.ExtensionContext): void {
	statusBarButton = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
	statusBarButton.text = '$(graph) Dashboard';
	statusBarButton.tooltip = 'Open DailyDev Tracker dashboard';
	statusBarButton.command = 'dailydev-tracker.showDashboard';
	statusBarButton.show();
	context.subscriptions.push(statusBarButton);
}

export interface DashboardEntry {
	id: number;
	projectName: string;
	projectCategory: string;
	description: string;
	startDateLabel: string;
	startLabel: string;
	endLabel: string;
	durationLabel: string;
	durationSeconds: number;
}

interface ProjectTotal {
	projectName: string;
	totalLabel: string;
}

interface ActiveInfo {
	label: string;
	description: string;
	elapsedLabel: string;
	paused: boolean;
}

export interface DashboardState {
	period: ReportPeriod;
	customStartDate: string;
	customEndDate: string;
	selectedProject: string;
	selectedCategory: string;
	projectOptions: string[];
	categoryOptions: string[];
	entryCount: number;
	projectCount: number;
	active: ActiveInfo | null;
	entries: DashboardEntry[];
	totals: ProjectTotal[];
	grandTotalLabel: string;
	dateLabel: string;
	isToday: boolean;
	analytics: ReturnType<typeof calculateProductivityAnalytics>;
}

function parseDateInput(value: string): Date | undefined {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) { return undefined; }
	const [year, month, day] = value.split('-').map(Number);
	const date = new Date(Date.UTC(year, month - 1, day));
	if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) { return undefined; }
	return fromIstComponents(year, month - 1, day, 0, 0, 0);
}

function getPeriodBounds(offset: number, period: ReportPeriod, startDate: string, endDate: string): { startIso: string; endIso: string; dateLabel: string } {
	if (period === 'custom') {
		const start = parseDateInput(startDate);
		const endDay = parseDateInput(endDate);
		if (!start || !endDay || start.getTime() > endDay.getTime()) { throw new Error('Choose a valid custom date range.'); }
		const end = new Date(endDay.getTime() + 24 * 60 * 60 * 1000);
		return { startIso: start.toISOString(), endIso: end.toISOString(), dateLabel: 'Custom: ' + formatIstDateLong(start) + ' – ' + formatIstDateLong(endDay) };
	}
	const cal = toIstCalendar(new Date());
	let year = cal.getUTCFullYear();
	let month = cal.getUTCMonth();
	let day = cal.getUTCDate();
	if (period === 'day') { day -= offset; }
	else if (period === 'week') {
		const weekday = new Date(Date.UTC(year, month, day)).getUTCDay();
		day -= (weekday + 6) % 7;
		day -= offset * 7;
	} else { month -= offset; day = 1; }
	const start = fromIstComponents(year, month, day, 0, 0, 0);
	const end = period === 'day' ? fromIstComponents(year, month, day + 1, 0, 0, 0)
		: period === 'week' ? fromIstComponents(year, month, day + 7, 0, 0, 0)
		: fromIstComponents(year, month + 1, 1, 0, 0, 0);
	const startLabel = formatIstDateLong(start);
	const endLabel = formatIstDateLong(new Date(end.getTime() - 1));
	const dateLabel = period === 'day' ? (offset === 0 ? 'Today — ' + startLabel : startLabel)
		: (period === 'week' ? 'Week: ' : 'Month: ') + startLabel + ' – ' + endLabel;
	return { startIso: start.toISOString(), endIso: end.toISOString(), dateLabel };
}
function buildState(context: vscode.ExtensionContext): DashboardState {
	const isCurrentPeriod = viewedPeriod !== 'custom' && viewedDayOffset === 0;
	const isToday = viewedPeriod === 'day' && viewedDayOffset === 0;

	const activeSession = isCurrentPeriod ? session.getSession(context) : undefined;
	const active: ActiveInfo | null = activeSession
		? {
				label: activeSession.label,
				description: activeSession.description,
				elapsedLabel: formatDuration(session.computeElapsedMs(activeSession)),
				paused: !!activeSession.pausedAt
			}
		: null;

	const { startIso, endIso, dateLabel } = getPeriodBounds(viewedDayOffset, viewedPeriod, customStartDate, customEndDate);
	const logs = db.listFinishedWorkLogsBetween(startIso, endIso);
	const projectOptions = [...new Set(logs.map((log) => log.projectName))].sort((a, b) => a.localeCompare(b));
	const projectsById = new Map(db.listProjects(true).map((project) => [project.id, project]));
	const categoryForLog = (log: typeof logs[number]) => log.projectId === null ? 'Client Support' : (projectsById.get(log.projectId)?.category ?? 'Other');
	const categoryOptions = [...new Set(logs.map(categoryForLog))].sort((a, b) => a.localeCompare(b));

	const allEntries: DashboardEntry[] = logs.map((log) => ({
		id: log.id,
		projectName: log.projectName,
		projectCategory: categoryForLog(log),
		description: log.description,
		startDateLabel: formatIstDateLong(new Date(log.startTime)),
		startLabel: formatIstTime12h(new Date(log.startTime)),
		endLabel: log.endTime ? formatIstTime12h(new Date(log.endTime)) : '—',
		durationLabel: formatDuration((log.durationSeconds ?? 0) * 1000),
		durationSeconds: log.durationSeconds ?? 0
	}));
	const entries = allEntries.filter((entry) =>
		(!selectedProject || entry.projectName === selectedProject) &&
		(!selectedCategory || entry.projectCategory === selectedCategory)
	);

	const totalsByProject = new Map<string, number>();
	for (const entry of entries) {
		totalsByProject.set(entry.projectName, (totalsByProject.get(entry.projectName) ?? 0) + entry.durationSeconds);
	}
	const totals: ProjectTotal[] = [...totalsByProject.entries()].map(([projectName, totalSeconds]) => ({
		projectName,
		totalLabel: formatDuration(totalSeconds * 1000)
	}));
	const grandTotalSeconds = entries.reduce((sum, entry) => sum + entry.durationSeconds, 0);
	const dailyTrackedTime = db.listDailyTrackedTimeBetween(startIso, endIso, selectedProject, selectedCategory).map((item) => ({
		date: formatIstDateLong(new Date(`${item.date}T00:00:00+05:30`)),
		durationSeconds: item.durationSeconds
	}));
	const analytics = calculateProductivityAnalytics(entries.map((entry) => ({
		date: entry.startDateLabel,
		project: entry.projectName,
		durationSeconds: entry.durationSeconds
	})), dailyTrackedTime);

	return {
		period: viewedPeriod,
		customStartDate,
		customEndDate,
		selectedProject,
		selectedCategory,
		projectOptions,
		categoryOptions,
		entryCount: entries.length,
		projectCount: totals.length,
		active,
		entries,
		totals,
		grandTotalLabel: formatDuration(grandTotalSeconds * 1000),
		dateLabel,
		isToday: isCurrentPeriod,
		analytics
	};
}

function postState(context: vscode.ExtensionContext): void {
	panel?.webview.postMessage({ type: 'state', state: buildState(context) });
}

export function buildSummary(state: DashboardState): string {
	const projectLines = state.totals.length
		? state.totals.map((total) => `- ${total.projectName}: ${total.totalLabel}`).join('\n')
		: '- No recorded work';
	const entryLines = state.entries.map((entry) =>
		`- ${entry.startDateLabel} | ${entry.projectName} | ${entry.projectCategory} | ${entry.description} | ${entry.startLabel}–${entry.endLabel} | ${entry.durationLabel}`
	).join('\n');

	return [
		`DailyDev Tracker — ${state.dateLabel}`,
		'',
		'Project totals:',
		projectLines,
		`Total: ${state.grandTotalLabel}`,
		'',
		'Work entries:',
		entryLines || '- No entries'
	].join('\n');
}

function csvCell(value: string | number): string {
	const text = String(value);
	return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function copySummary(context: vscode.ExtensionContext): Promise<void> {
	await vscode.env.clipboard.writeText(buildSummary(buildState(context)));
	vscode.window.showInformationMessage('Daily summary copied to clipboard.');
}

async function exportCsv(context: vscode.ExtensionContext): Promise<void> {
	const state = buildState(context);
	const choice = await vscode.window.showWarningMessage(
		'CSV files are plain text and are not encrypted like your local DailyDev database. Continue only if you are comfortable storing this work information in the selected location.',
		{ modal: true },
		'Export CSV'
	);
	if (choice !== 'Export CSV') {
		return;
	}

	const datePart = state.dateLabel.replace(/^Today — /, '').replace(/[^A-Za-z0-9-]+/g, '-');
	const uri = await vscode.window.showSaveDialog({
		saveLabel: 'Export DailyDev CSV',
		filters: { 'CSV files': ['csv'] },
		title: `Export DailyDev-${datePart}.csv`
	});
	if (!uri) {
		return;
	}

	const rows = [
		['Started', 'Project', 'Category', 'Task', 'Start', 'End', 'Duration', 'Duration Seconds'],
		...state.entries.map((entry) => [
			entry.startDateLabel,
			entry.projectName,
			entry.projectCategory,
			entry.description,
			entry.startLabel,
			entry.endLabel,
			entry.durationLabel,
			entry.durationSeconds
		])
	];
	const csv = '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
	try {
		// showSaveDialog handles the user's overwrite confirmation before this write.
		await fs.promises.writeFile(uri.fsPath, csv, { encoding: 'utf8' });
		vscode.window.showInformationMessage('DailyDev CSV exported successfully.');
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		vscode.window.showErrorMessage(`Could not export DailyDev CSV: ${detail}`);
	}
}

function xmlCell(value: string | number): string {
	const type = typeof value === 'number' ? 'Number' : 'String';
	const escaped = String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
	return `<Cell><Data ss:Type="${type}">${escaped}</Data></Cell>`;
}

async function exportExcel(context: vscode.ExtensionContext): Promise<void> {
	const state = buildState(context);
	const choice = await vscode.window.showWarningMessage(
		'Excel exports are unencrypted files and may contain client or project information. Continue only if you are comfortable storing this data in the selected location.',
		{ modal: true },
		'Export Excel'
	);
	if (choice !== 'Export Excel') {
		return;
	}

	const rows: Array<Array<string | number>> = [
		['Started', 'Project', 'Category', 'Task', 'Start', 'End', 'Duration', 'Duration Seconds'],
		...state.entries.map((entry) => [
			entry.startDateLabel,
			entry.projectName,
			entry.projectCategory,
			entry.description,
			entry.startLabel,
			entry.endLabel,
			entry.durationLabel,
			entry.durationSeconds
		])
	];
	const worksheet = rows.map((row) => `<Row>${row.map(xmlCell).join('')}</Row>`).join('');
	const totalRows = [
		['Project', 'Total Duration'],
		...state.totals.map((total) => [total.projectName, total.totalLabel])
	];
	const totalsWorksheet = totalRows.map((row) => `<Row>${row.map(xmlCell).join('')}</Row>`).join('');
	const workbook = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
	<Worksheet ss:Name="Work Entries"><Table>${worksheet}</Table></Worksheet>
	<Worksheet ss:Name="Project Totals"><Table>${totalsWorksheet}</Table></Worksheet>
</Workbook>`;

	const datePart = state.dateLabel.replace(/^Today — /, '').replace(/[^A-Za-z0-9-]+/g, '-');
	const uri = await vscode.window.showSaveDialog({
		saveLabel: 'Export DailyDev Excel',
		filters: { 'Excel XML Workbook': ['xml'] },
		title: `Export DailyDev-${datePart}.xml`
	});
	if (!uri) {
		return;
	}
	try {
		await fs.promises.writeFile(uri.fsPath, workbook, { encoding: 'utf8' });
		vscode.window.showInformationMessage('DailyDev Excel-compatible workbook exported successfully.');
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		vscode.window.showErrorMessage(`Could not export DailyDev Excel workbook: ${detail}`);
	}
}

function startTicking(context: vscode.ExtensionContext): void {
	stopTicking();
	tickInterval = setInterval(() => postState(context), 1000);
}

function stopTicking(): void {
	if (tickInterval) {
		clearInterval(tickInterval);
		tickInterval = undefined;
	}
}

async function editEntry(id: number): Promise<void> {
	if (viewedDayOffset !== 0) {
		return;
	}
	const log = db.getWorkLog(id);
	if (!log) {
		return;
	}
	const choice = await vscode.window.showQuickPick(['Edit duration', 'Edit description'], {
		placeHolder: log.description
	});
	if (!choice) {
		return;
	}
	if (choice === 'Edit duration') {
		const minutes = await promptForDurationMinutes(
			`Corrected duration in minutes for "${log.description}"`,
			Math.round((log.durationSeconds ?? 0) / 60)
		);
		if (!minutes) {
			return;
		}
		db.updateWorkLogDuration(id, minutes * 60);
	} else {
		const newDescription = await promptForDescriptionEdit(log.description);
		if (!newDescription) {
			return;
		}
		db.updateWorkLogDescription(id, newDescription);
	}
}

async function resumeEntry(context: vscode.ExtensionContext, id: number): Promise<void> {
	if (viewedDayOffset !== 0) {
		return;
	}
	if (session.hasActiveSession(context)) {
		vscode.window.showWarningMessage('Stop or finish the current task before resuming another.');
		return;
	}
	const log = db.getWorkLog(id);
	if (!log) {
		return;
	}
	const label =
		log.category === 'client-support'
			? '$(law) Client Support'
			: (db.listProjects().find((p) => p.id === log.projectId)?.name ?? 'Unknown project');
	await session.resumeWorkLog(context, log, label, log.description);
	vscode.window.showInformationMessage(`Resumed: ${label} — ${log.description}`);
}

async function addMissingEntry(): Promise<void> {
	if (viewedDayOffset !== 0) {
		return;
	}
	const target = await pickTaskTarget();
	if (!target) {
		return;
	}
	const description = await promptForTaskDescription();
	if (!description) {
		return;
	}
	const minutes = await promptForDurationMinutes('How many minutes did you spend on this?', 30);
	if (!minutes) {
		return;
	}
	const durationSeconds = minutes * 60;
	const endTime = new Date().toISOString();
	const startTime = new Date(Date.now() - durationSeconds * 1000).toISOString();
	db.addFinishedWorkLog({
		projectId: target.projectId,
		category: target.category,
		description,
		startTime,
		endTime,
		durationSeconds
	});
	vscode.window.showInformationMessage(`Added: ${target.label} — ${description} (${minutes} min)`);
}

function getNonce(): string {
	return crypto.randomBytes(16).toString('hex');
}

function getHtml(): string {
	const nonce = getNonce();
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>DailyDev Tracker</title>
<style>
	body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; }
	h2, h3 { margin-top: 0; }
	.section-header { display: flex; justify-content: space-between; align-items: center; }
	.active-card { border: 1px solid var(--vscode-widget-border, #444); border-radius: 6px; padding: 12px; margin-bottom: 20px; }
	.active-card.idle { opacity: 0.7; }
	.timer { font-size: 28px; font-variant-numeric: tabular-nums; margin: 8px 0; }
	.buttons button { margin-right: 8px; }
	button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 12px; border-radius: 3px; cursor: pointer; }
	button:hover { background: var(--vscode-button-hoverBackground); }
	button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
	table { width: 100%; border-collapse: collapse; margin-top: 8px; }
	th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--vscode-widget-border, #333); }
	tr:hover { background: var(--vscode-list-hoverBackground); }
	.totals { margin-top: 20px; }
	.summary-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin: 16px 0; }
	.summary-grid .active-card { margin: 0; }
	.summary-grid strong { display: block; font-size: 1.25em; margin-top: 6px; font-variant-numeric: tabular-nums; }
	.muted { color: var(--vscode-descriptionForeground); font-size: 0.9em; }
	.edit-link, .resume-link { cursor: pointer; color: var(--vscode-textLink-foreground); margin-right: 10px; }
	.resume-link.disabled { cursor: default; opacity: 0.5; color: var(--vscode-descriptionForeground); }
	.toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
	button:disabled { opacity: 0.5; cursor: default; }
</style>
</head>
<body>
	<div class="section-header">
		<h2 id="dateLabel"></h2>
		<div class="toolbar">
			<select id="periodSelect" aria-label="Report period" class="secondary"><option value="day">Daily</option><option value="week">Weekly</option><option value="month">Monthly</option><option value="custom">Custom range</option></select>
			<span id="customRange" class="toolbar" hidden><label for="startDate">From</label><input id="startDate" type="date" aria-label="Start date"><label for="endDate">To</label><input id="endDate" type="date" aria-label="End date"><button id="applyRangeBtn" class="secondary">Apply</button></span>
			<button id="prevDayBtn" class="secondary">◀ Previous</button>
			<button id="todayBtn" class="secondary">Current</button>
			<button id="nextPeriodBtn" class="secondary">Next ▶</button>
			<button id="addEntryBtn">+ Add forgotten entry</button>
			<button id="copySummaryBtn" class="secondary">Copy Summary</button>
			<button id="exportCsvBtn" class="secondary">Export CSV</button>
			<button id="exportExcelBtn" class="secondary">Export Excel</button>
			<select id="projectFilter" aria-label="Filter by project" class="secondary"><option value="">All projects</option></select>
			<select id="categoryFilter" aria-label="Filter by category" class="secondary"><option value="">All categories</option></select>
		</div>
	</div>

	<div id="activeCard" class="active-card idle">
		<div class="muted">No active task</div>
		<div class="buttons"><button id="startBtn">Start Task</button></div>
	</div>

	<table id="entriesTable">
		<thead><tr><th>Started</th><th>Project</th><th>Category</th><th>Task</th><th>Start</th><th>End</th><th>Duration</th><th></th></tr></thead>
		<tbody id="entriesBody"><tr><td colspan="8" class="muted">No entries yet.</td></tr></tbody>
	</table>

	<div class="summary-grid" aria-label="Report summary">
		<div class="active-card"><div class="muted">Tracked time</div><strong id="summaryTime">00:00:00</strong></div>
		<div class="active-card"><div class="muted">Work entries</div><strong id="summaryEntries">0</strong></div>
		<div class="active-card"><div class="muted">Projects</div><strong id="summaryProjects">0</strong></div>
	</div>

	<section aria-label="Productivity insights" style="margin-top: 18px;">
		<h3>Productivity Insights</h3>
		<div class="summary-grid">
			<div class="active-card"><div class="muted">Average session</div><strong id="averageSession">00:00:00</strong></div>
			<div class="active-card"><div class="muted">Longest session</div><strong id="longestSession">00:00:00</strong></div>
			<div class="active-card"><div class="muted">Top project</div><strong id="topProject">—</strong></div>
			<div class="active-card"><div class="muted">Most productive day</div><strong id="bestDay">—</strong></div>
		</div>
		<div class="totals">
			<h3>Daily tracked-time trend</h3>
			<div id="dailyTrend" aria-label="Daily tracked-time trend"></div>
		</div>
	</section>

	<div class="totals">
		<h3>Project Totals</h3>
		<table id="totalsTable"><tbody id="totalsBody"></tbody></table>
		<p><strong>Total: <span id="grandTotal">00:00:00</span></strong></p>
	</div>

<script nonce="${nonce}">
	const vscode = acquireVsCodeApi();

	function send(type, extra) { vscode.postMessage(Object.assign({ type }, extra)); }

	function escapeHtml(s) {
		return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
	}

	document.getElementById('addEntryBtn').addEventListener('click', () => send('addEntry'));
	document.getElementById('prevDayBtn').addEventListener('click', () => send('previousPeriod'));
	document.getElementById('todayBtn').addEventListener('click', () => send('currentPeriod'));
	document.getElementById('nextPeriodBtn').addEventListener('click', () => send('nextPeriod'));
	document.getElementById('periodSelect').addEventListener('change', (event) => send('changePeriod', { period: event.target.value }));
	document.getElementById('applyRangeBtn').addEventListener('click', () => send('applyCustomRange', { startDate: document.getElementById('startDate').value, endDate: document.getElementById('endDate').value }));
	document.getElementById('copySummaryBtn').addEventListener('click', () => send('copySummary'));
	document.getElementById('exportCsvBtn').addEventListener('click', () => send('exportCsv'));
	document.getElementById('exportExcelBtn').addEventListener('click', () => send('exportExcel'));
	document.getElementById('projectFilter').addEventListener('change', (event) => send('filterProject', { project: event.target.value }));
	document.getElementById('categoryFilter').addEventListener('change', (event) => send('filterCategory', { category: event.target.value }));

	function renderActive(active, isToday) {
		const card = document.getElementById('activeCard');
		if (!active) {
			card.classList.add('idle');
			card.innerHTML = isToday
				? '<div class="muted">No active task</div><div class="buttons"><button id="startBtn">Start Task</button></div>'
				: '<div class="muted">Viewing a past day</div>';
			const startBtn = document.getElementById('startBtn');
			if (startBtn) { startBtn.addEventListener('click', () => send('start')); }
			return;
		}
		card.classList.remove('idle');
		card.innerHTML =
			'<div>' + escapeHtml(active.label) + ' — ' + escapeHtml(active.description) + (active.paused ? ' <span class="muted">(paused)</span>' : '') + '</div>' +
			'<div class="timer">' + active.elapsedLabel + '</div>' +
			'<div class="buttons">' +
				(active.paused ? '<button id="resumeBtn">Resume</button>' : '<button id="pauseBtn">Pause</button>') +
				'<button id="stopBtn" class="secondary">Stop</button>' +
				'<button id="switchBtn" class="secondary">Switch Task</button>' +
			'</div>';
		const resumeBtn = document.getElementById('resumeBtn');
		if (resumeBtn) { resumeBtn.addEventListener('click', () => send('resume')); }
		const pauseBtn = document.getElementById('pauseBtn');
		if (pauseBtn) { pauseBtn.addEventListener('click', () => send('pause')); }
		document.getElementById('stopBtn').addEventListener('click', () => send('stop'));
		document.getElementById('switchBtn').addEventListener('click', () => send('switch'));
	}

	function renderEntries(entries, isToday, hasActive) {
		const body = document.getElementById('entriesBody');
		if (!entries.length) {
			body.innerHTML = '<tr><td colspan="8" class="muted">No entries for this period.</td></tr>';
			return;
		}
		body.innerHTML = entries.map((e) =>
			'<tr>' +
				'<td>' + escapeHtml(e.startDateLabel) + '</td>' +
				'<td>' + escapeHtml(e.projectName) + '</td>' +
				'<td>' + escapeHtml(e.projectCategory) + '</td>' +
				'<td>' + escapeHtml(e.description) + '</td>' +
				'<td>' + e.startLabel + '</td>' +
				'<td>' + e.endLabel + '</td>' +
				'<td>' + e.durationLabel + '</td>' +
				'<td>' + (isToday
					? '<span class="edit-link" data-id="' + e.id + '">Edit</span>' +
						'<span class="resume-link' + (hasActive ? ' disabled' : '') + '" data-id="' + e.id + '">Resume</span>'
					: '') + '</td>' +
			'</tr>'
		).join('');
		body.querySelectorAll('.edit-link').forEach((el) => {
			el.addEventListener('click', () => send('editEntry', { id: Number(el.getAttribute('data-id')) }));
		});
		body.querySelectorAll('.resume-link').forEach((el) => {
			el.addEventListener('click', () => {
				if (el.classList.contains('disabled')) { return; }
				send('resumeEntry', { id: Number(el.getAttribute('data-id')) });
			});
		});
	}

	function formatSeconds(seconds) {
		const safe = Math.max(0, Math.floor(seconds));
		const hours = Math.floor(safe / 3600);
		const minutes = Math.floor((safe % 3600) / 60);
		const remaining = safe % 60;
		return [hours, minutes, remaining].map((part) => String(part).padStart(2, '0')).join(':');
	}

	function renderAnalytics(analytics) {
		document.getElementById('averageSession').textContent = formatSeconds(analytics.averageSessionSeconds);
		document.getElementById('longestSession').textContent = formatSeconds(analytics.longestSessionSeconds);
		document.getElementById('topProject').textContent = analytics.topProject;
		document.getElementById('bestDay').textContent = analytics.mostProductiveDay;
		const trend = document.getElementById('dailyTrend');
		if (!analytics.dailyTotals.length) {
			trend.innerHTML = '<p class="muted">No recorded work for this period.</p>';
			return;
		}
		const maxSeconds = Math.max(...analytics.dailyTotals.map((item) => item.durationSeconds), 1);
		trend.innerHTML = analytics.dailyTotals.map((item) => {
			const width = Math.max(2, Math.round((item.durationSeconds / maxSeconds) * 100));
			return '<div style="display:grid;grid-template-columns:minmax(100px, 180px) 1fr auto;gap:10px;align-items:center;margin:8px 0;">' +
				'<span>' + escapeHtml(item.date) + '</span>' +
				'<div style="height:10px;background:var(--vscode-editorWidget-border);border-radius:6px;overflow:hidden;"><div style="height:100%;width:' + width + '%;background:var(--vscode-charts-blue);border-radius:6px;"></div></div>' +
				'<strong>' + formatSeconds(item.durationSeconds) + '</strong></div>';
		}).join('');
	}

	function renderTotals(totals, grandTotalLabel) {
		document.getElementById('totalsBody').innerHTML = totals.map((t) =>
			'<tr><td>' + escapeHtml(t.projectName) + '</td><td>' + t.totalLabel + '</td></tr>'
		).join('');
		document.getElementById('grandTotal').textContent = grandTotalLabel;
	}

	window.addEventListener('message', (event) => {
		const message = event.data;
		if (message.type === 'state') {
			const state = message.state;
			document.getElementById('dateLabel').textContent = state.dateLabel;
			document.getElementById('projectFilter').innerHTML = '<option value="">All projects</option>' + state.projectOptions.map((name) => '<option value="' + escapeHtml(name) + '">' + escapeHtml(name) + '</option>').join('');
			document.getElementById('projectFilter').value = state.selectedProject;
			document.getElementById('categoryFilter').innerHTML = '<option value="">All categories</option>' + state.categoryOptions.map((name) => '<option value="' + escapeHtml(name) + '">' + escapeHtml(name) + '</option>').join('');
			document.getElementById('categoryFilter').value = state.selectedCategory;
			document.getElementById('summaryTime').textContent = state.grandTotalLabel;
			document.getElementById('summaryEntries').textContent = String(state.entryCount);
			document.getElementById('summaryProjects').textContent = String(state.projectCount);
			renderAnalytics(state.analytics);
			document.getElementById('todayBtn').disabled = state.isToday;
			document.getElementById('nextPeriodBtn').disabled = state.isToday || state.period === 'custom';
			document.getElementById('prevDayBtn').disabled = state.period === 'custom';
			document.getElementById('periodSelect').value = state.period;
			document.getElementById('customRange').hidden = state.period !== 'custom';
			document.getElementById('startDate').value = state.customStartDate;
			document.getElementById('endDate').value = state.customEndDate;
			document.getElementById('addEntryBtn').disabled = !state.isToday;
			renderActive(state.active, state.isToday);
			renderEntries(state.entries, state.isToday, !!state.active);
			renderTotals(state.totals, state.grandTotalLabel);
		}
	});

	send('refresh');
</script>
</body>
</html>`;
}

export function showDashboard(context: vscode.ExtensionContext): void {
	if (panel) {
		panel.reveal();
		postState(context);
		return;
	}

	viewedDayOffset = 0;
	viewedPeriod = 'day';
	selectedProject = '';
	selectedCategory = '';
	panel = vscode.window.createWebviewPanel('dailydevDashboard', 'DailyDev Tracker', vscode.ViewColumn.One, {
		enableScripts: true,
		retainContextWhenHidden: true,
		localResourceRoots: []
	});
	panel.webview.html = getHtml();

	panel.onDidDispose(() => {
		panel = undefined;
		stopTicking();
	});

	panel.onDidChangeViewState(() => {
		if (panel?.visible) {
			startTicking(context);
			postState(context);
		} else {
			stopTicking();
		}
	});

	panel.webview.onDidReceiveMessage(async (message: { type: string; id?: number; period?: string; startDate?: string; endDate?: string; project?: string; category?: string }) => {
		switch (message.type) {
			case 'filterProject':
				selectedProject = typeof message.project === 'string' ? message.project : '';
				break;
			case 'filterCategory':
				selectedCategory = typeof message.category === 'string' ? message.category : '';
				break;
			case 'refresh':
				postState(context);
				return;
			case 'start':
				await vscode.commands.executeCommand('dailydev-tracker.startTask');
				break;
			case 'pause':
				await vscode.commands.executeCommand('dailydev-tracker.pauseTask');
				break;
			case 'resume':
				await vscode.commands.executeCommand('dailydev-tracker.resumeTask');
				break;
			case 'stop':
				await vscode.commands.executeCommand('dailydev-tracker.stopTask');
				break;
			case 'switch':
				await vscode.commands.executeCommand('dailydev-tracker.switchTask');
				break;
			case 'editEntry':
				if (Number.isSafeInteger(message.id) && message.id! > 0) {
					await editEntry(message.id!);
				}
				break;
			case 'resumeEntry':
				if (Number.isSafeInteger(message.id) && message.id! > 0) {
					await resumeEntry(context, message.id!);
				}
				break;
			case 'addEntry':
				await addMissingEntry();
				break;
			case 'copySummary':
				await copySummary(context);
				break;
			case 'exportCsv':
				await exportCsv(context);
				break;
			case 'exportExcel':
				await exportExcel(context);
				break;
			case 'previousPeriod':
			case 'prevDay': // Backward compatibility for existing dashboard tests and webview messages.
				viewedDayOffset += 1;
				break;
			case 'nextPeriod':
				viewedDayOffset = Math.max(0, viewedDayOffset - 1);
				break;
			case 'currentPeriod':
			case 'today': // Backward compatibility for existing dashboard tests and webview messages.
				viewedPeriod = 'day';
				viewedDayOffset = 0;
				break;
			case 'changePeriod':
				if (message.period === 'day' || message.period === 'week' || message.period === 'month' || message.period === 'custom') {
					viewedPeriod = message.period;
					viewedDayOffset = 0;
					if (message.period === 'custom' && !customStartDate) {
						const cal = toIstCalendar(new Date());
						const today = [cal.getUTCFullYear(), String(cal.getUTCMonth() + 1).padStart(2, '0'), String(cal.getUTCDate()).padStart(2, '0')].join('-');
						customStartDate = today;
						customEndDate = today;
					}
				}
				break;
			case 'applyCustomRange':
				if (message.startDate && message.endDate) {
					const start = parseDateInput(message.startDate);
					const end = parseDateInput(message.endDate);
					if (start && end && start.getTime() <= end.getTime()) {
						customStartDate = message.startDate;
						customEndDate = message.endDate;
						viewedPeriod = 'custom';
						viewedDayOffset = 0;
					} else { vscode.window.showWarningMessage('Choose valid dates. The start date must be on or before the end date.'); }
				}
				break;
		}
		postState(context);
	});

	startTicking(context);
	postState(context);
}

export function dispose(): void {
	stopTicking();
	panel?.dispose();
	panel = undefined;
}
