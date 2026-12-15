import * as vscode from 'vscode';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as db from './db';
import * as session from './session';
import { pickTaskTarget, promptForTaskDescription } from './taskPicker';
import { promptForDurationMinutes, promptForDescriptionEdit } from './prompts';
import { formatDuration } from './time';
import { calculatePeriodComparison, calculateProductivityAnalytics, calculateProductivityConsistency, generateSmartProductivityInsights } from './analytics';
import { getFocusSessionStatistics } from './focusMode';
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
	comparison: ReturnType<typeof calculatePeriodComparison>;
	productivityConsistency: ReturnType<typeof import('./analytics').calculateProductivityConsistency>;
	smartInsights: ReturnType<typeof generateSmartProductivityInsights>;
	goalTargetSeconds: number;
	goalTrackedSeconds: number;
	goalProgressPercent: number;
	goalSupported: boolean;
	focusStats: ReturnType<typeof getFocusSessionStatistics>;
	focusStatsEnabled: boolean;
	focusWeeklyGoalMinutes: number;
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
	const rawDailyTrackedTime = db.listDailyTrackedTimeBetween(startIso, endIso, selectedProject, selectedCategory);
	const dailyTrackedTime = rawDailyTrackedTime.map((item) => ({
		date: formatIstDateLong(new Date(`${item.date}T00:00:00+05:30`)),
		durationSeconds: item.durationSeconds
	}));
	const periodDays = Math.max(1, Math.ceil((new Date(endIso).getTime() - new Date(startIso).getTime()) / (24 * 60 * 60 * 1000)));
	const productivityConsistency = calculateProductivityConsistency(rawDailyTrackedTime, periodDays);
	const analytics = calculateProductivityAnalytics(entries.map((entry) => ({
		date: entry.startDateLabel,
		project: entry.projectName,
		durationSeconds: entry.durationSeconds
	})), dailyTrackedTime);
	const periodStartMs = new Date(startIso).getTime();
	const periodEndMs = new Date(endIso).getTime();
	const previousStartIso = new Date(periodStartMs - (periodEndMs - periodStartMs)).toISOString();
	const previousTrackedSeconds = db.listDailyTrackedTimeBetween(previousStartIso, startIso, selectedProject, selectedCategory)
		.reduce((sum, item) => sum + item.durationSeconds, 0);
	let currentTrackedSeconds = dailyTrackedTime.reduce((sum, item) => sum + item.durationSeconds, 0);
	if (activeSession && isCurrentPeriod) {
		const activeProject = activeSession.projectId === null ? 'Client Support' : (projectsById.get(activeSession.projectId)?.name ?? activeSession.label);
		const activeCategory = activeSession.projectId === null ? 'Client Support' : (projectsById.get(activeSession.projectId)?.category ?? 'Other');
		if ((!selectedProject || selectedProject === activeProject) && (!selectedCategory || selectedCategory === activeCategory)) {
			currentTrackedSeconds += Math.floor(session.computeElapsedMs(activeSession) / 1000);
		}
	}
	const comparisonLabel = viewedPeriod === 'day' ? 'vs previous day'
		: viewedPeriod === 'week' ? 'vs previous week'
			: viewedPeriod === 'month' ? 'vs previous month' : 'vs previous date range';
	const comparison = calculatePeriodComparison(currentTrackedSeconds, previousTrackedSeconds, comparisonLabel);
	const goalSupported = viewedPeriod !== 'custom';
	const goalTargetSeconds = viewedPeriod === 'custom' ? 0 : db.listTrackingGoals()[viewedPeriod];
	const finishedGoalSeconds = goalSupported
		? db.listDailyTrackedTimeBetween(startIso, endIso).reduce((sum, item) => sum + item.durationSeconds, 0)
		: 0;
	const activeGoalSeconds = activeSession ? Math.floor(session.computeElapsedMs(activeSession) / 1000) : 0;
	const goalTrackedSeconds = finishedGoalSeconds + activeGoalSeconds;
	const goalProgressPercent = goalTargetSeconds > 0
		? Math.min(100, Math.round((goalTrackedSeconds / goalTargetSeconds) * 100))
		: 0;
	const focusStats = getFocusSessionStatistics(context, startIso, endIso);
	const config = vscode.workspace.getConfiguration('dailydevTracker');
	const focusStatsEnabled = config.get<boolean>('focusStatsEnabled', true);
	const focusWeeklyGoalMinutes = config.get<number>('focusWeeklyGoalMinutes', 600);
	const smartInsights = generateSmartProductivityInsights({
		comparison,
		consistency: productivityConsistency,
		goalTargetSeconds,
		goalTrackedSeconds,
		topProject: analytics.topProject
	});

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
		analytics,
		comparison,
		productivityConsistency,
		smartInsights,
		goalTargetSeconds,
		goalTrackedSeconds,
		goalProgressPercent,
		goalSupported,
		focusStats,
		focusStatsEnabled,
		focusWeeklyGoalMinutes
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
:root { color-scheme:light dark; --dd-radius:12px; --dd-border:var(--vscode-widget-border,var(--vscode-panel-border)); --dd-surface:var(--vscode-sideBar-background,var(--vscode-editor-background)); --dd-card:var(--vscode-editorWidget-background,var(--vscode-editor-background)); --dd-muted:var(--vscode-descriptionForeground); --dd-shadow:0 6px 22px rgba(0,0,0,.08); }
* { box-sizing:border-box; }
body { margin:0; padding:28px clamp(16px,3vw,36px) 40px; color:var(--vscode-foreground); background:var(--vscode-editor-background); font-family:var(--vscode-font-family); font-size:var(--vscode-font-size); line-height:1.5; }
main { width:100%; max-width:1440px; margin:0 auto; }
h1,h2,h3,p { margin-top:0; } h1 { margin-bottom:4px; font-size:clamp(24px,3vw,30px); line-height:1.2; letter-spacing:-.6px; font-weight:700; } h2 { margin-bottom:14px; font-size:16px; font-weight:650; } h3 { margin-bottom:12px; font-size:14px; font-weight:650; }
.app-header { display:flex; align-items:flex-start; justify-content:space-between; gap:18px; margin-bottom:24px; } .brand-lockup { display:flex; align-items:center; gap:12px; } .brand-mark { display:grid; place-items:center; width:42px; height:42px; border-radius:13px; background:var(--vscode-button-background); color:var(--vscode-button-foreground); font-size:21px; font-weight:700; box-shadow:var(--dd-shadow); } .subtitle { color:var(--dd-muted); margin:4px 0 0; font-size:13px; } .version-label { color:var(--dd-muted); border:1px solid var(--dd-border); border-radius:999px; padding:4px 10px; font-size:11px; white-space:nowrap; }
.toolbar-panel,.surface { border:1px solid var(--dd-border); border-radius:var(--dd-radius); background:var(--dd-card); box-shadow:var(--dd-shadow); }
.goal-panel { margin-bottom:16px; padding:18px; } .goal-percent { font-size:20px; font-weight:750; font-variant-numeric:tabular-nums; } .goal-controls { display:flex; align-items:center; gap:9px; margin:12px 0; flex-wrap:wrap; } .goal-controls label { color:var(--dd-muted); font-size:12px; font-weight:600; } .goal-controls input { width:110px; } .goal-track { height:11px; border-radius:999px; background:var(--vscode-editorWidget-border,var(--dd-border)); overflow:hidden; } .goal-fill { height:100%; width:0; border-radius:999px; background:var(--vscode-charts-green,var(--vscode-button-background)); transition:width .2s ease; } .goal-track.complete .goal-fill { background:var(--vscode-testing-iconPassed,#3da66b); } .toolbar-panel { padding:14px; margin-bottom:18px; } .toolbar { display:flex; gap:8px; align-items:center; flex-wrap:wrap; } .toolbar + .toolbar { margin-top:12px; padding-top:12px; border-top:1px solid var(--dd-border); } .toolbar-label { color:var(--dd-muted); font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.07em; margin-right:3px; } .toolbar-spacer { flex:1; }
button,select,input { font:inherit; border-radius:8px; min-height:34px; } button { border:1px solid transparent; background:var(--vscode-button-background); color:var(--vscode-button-foreground); padding:7px 12px; cursor:pointer; font-weight:600; transition:background .15s ease,transform .15s ease; } button:hover { background:var(--vscode-button-hoverBackground); } button:active { transform:translateY(1px); } button.secondary { background:var(--vscode-button-secondaryBackground); color:var(--vscode-button-secondaryForeground); border-color:var(--dd-border); } button.secondary:hover { background:var(--vscode-button-secondaryHoverBackground,var(--vscode-list-hoverBackground)); } button:disabled { opacity:.42; cursor:not-allowed; transform:none; } select,input { color:var(--vscode-input-foreground); background:var(--vscode-input-background); border:1px solid var(--vscode-input-border,var(--dd-border)); padding:6px 9px; } select:focus,input:focus,button:focus-visible,.edit-link:focus-visible,.resume-link:focus-visible { outline:2px solid var(--vscode-focusBorder); outline-offset:2px; } #customRange { gap:7px; } #customRange[hidden] { display:none; } #customRange label { color:var(--dd-muted); font-size:12px; }
.active-card { position:relative; border:1px solid var(--dd-border); border-radius:var(--dd-radius); padding:20px; margin-bottom:18px; background:var(--dd-card); box-shadow:var(--dd-shadow); overflow:hidden; } .active-card:not(.idle) { border-color:var(--vscode-focusBorder); } .active-card:not(.idle)::before { content:""; position:absolute; inset:0 auto 0 0; width:4px; background:var(--vscode-charts-blue,var(--vscode-button-background)); } .active-card.idle { background:var(--dd-surface); } .active-topline { display:flex; align-items:center; justify-content:space-between; gap:12px; } .eyebrow { color:var(--dd-muted); font-size:11px; text-transform:uppercase; letter-spacing:.08em; font-weight:700; } .status-pill { display:inline-flex; align-items:center; gap:6px; border:1px solid var(--dd-border); border-radius:999px; padding:4px 9px; color:var(--dd-muted); font-size:11px; font-weight:650; } .status-dot { width:7px; height:7px; border-radius:50%; background:var(--vscode-testing-iconPassed,#3da66b); } .active-task-title { margin:9px 0 2px; font-size:16px; font-weight:650; } .active-description { color:var(--dd-muted); font-size:13px; } .timer { font-size:clamp(30px,5vw,42px); font-weight:700; letter-spacing:-1.5px; font-variant-numeric:tabular-nums; margin:12px 0 14px; line-height:1.1; } .buttons { display:flex; gap:8px; flex-wrap:wrap; }
.summary-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:12px; margin:0 0 18px; } .metric-card { padding:16px 18px; min-width:0; } .metric-label { color:var(--dd-muted); font-size:12px; font-weight:600; } .metric-value { display:block; margin-top:7px; font-size:clamp(20px,3vw,26px); font-weight:700; letter-spacing:-.5px; font-variant-numeric:tabular-nums; overflow-wrap:anywhere; } .metric-icon { float:right; color:var(--dd-muted); font-size:17px; }
.content-grid { display:grid; grid-template-columns:minmax(0,1.65fr) minmax(260px,1fr); gap:16px; align-items:start; } .section-card { padding:18px; min-width:0; margin-bottom:16px; } .section-heading { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:12px; } .section-heading h2 { margin:0; } .muted { color:var(--dd-muted); font-size:12px; } .table-wrap { width:100%; overflow-x:auto; } table { width:100%; border-collapse:collapse; margin-top:4px; min-width:650px; } th,td { text-align:left; padding:11px 10px; border-bottom:1px solid var(--dd-border); vertical-align:middle; } th { color:var(--dd-muted); font-size:10px; text-transform:uppercase; letter-spacing:.07em; font-weight:700; white-space:nowrap; } td { font-size:12px; } tbody tr:hover { background:var(--vscode-list-hoverBackground); } tbody tr:last-child td { border-bottom:0; } td:nth-child(7),#totalsTable td:last-child { font-variant-numeric:tabular-nums; font-weight:650; white-space:nowrap; } .edit-link,.resume-link { cursor:pointer; color:var(--vscode-textLink-foreground); margin-right:10px; font-size:11px; font-weight:650; } .resume-link.disabled { cursor:default; opacity:.45; color:var(--dd-muted); } .empty-state { text-align:center; padding:28px 12px; color:var(--dd-muted); } .insight-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; } .insight-card { padding:13px; border:1px solid var(--dd-border); border-radius:10px; background:var(--dd-surface); min-width:0; } .insight-card strong { display:block; margin-top:5px; font-size:16px; overflow-wrap:anywhere; } .smart-insights { margin-top:18px; } .smart-insights h3 { margin-bottom:9px; } .smart-insight-list { display:grid; gap:8px; } .smart-insight { padding:11px 12px; border:1px solid var(--dd-border); border-radius:9px; background:var(--dd-surface); } .smart-insight strong { display:block; font-size:12px; margin-bottom:4px; } .smart-insight p { margin:0; color:var(--dd-muted); font-size:11px; line-height:1.5; } .smart-insight[data-kind="positive"] { border-left:3px solid var(--vscode-testing-iconPassed,#3da66b); } .smart-insight[data-kind="suggestion"] { border-left:3px solid var(--vscode-editorWarning-foreground,#c9a227); } .comparison-card { margin-top:12px; padding:14px; border:1px solid var(--dd-border); border-radius:10px; background:var(--dd-surface); } .comparison-values { display:flex; align-items:baseline; gap:10px; flex-wrap:wrap; margin:5px 0; } .comparison-values strong { font-size:20px; font-variant-numeric:tabular-nums; } .comparison-values span { color:var(--dd-muted); font-size:12px; font-weight:650; } .comparison-card[data-direction="up"] .comparison-values span { color:var(--vscode-testing-iconPassed,#3da66b); } .comparison-card[data-direction="down"] .comparison-values span { color:var(--vscode-errorForeground,#d14); } .trend-row { display:grid; grid-template-columns:minmax(72px,100px) minmax(40px,1fr) auto; gap:9px; align-items:center; margin:11px 0; font-size:11px; } .trend-track { height:9px; background:var(--vscode-editorWidget-border,var(--dd-border)); border-radius:999px; overflow:hidden; } .trend-fill { height:100%; background:var(--vscode-charts-blue,var(--vscode-button-background)); border-radius:999px; min-width:2px; } .trend-value { font-variant-numeric:tabular-nums; font-weight:650; white-space:nowrap; } #totalsTable { min-width:0; } #totalsTable td { padding:9px 8px; } .grand-total { display:flex; justify-content:space-between; align-items:center; border-top:1px solid var(--dd-border); padding:14px 8px 0; margin-top:8px; font-weight:700; } .grand-total span:last-child { font-variant-numeric:tabular-nums; font-size:18px; }
@media(max-width:900px) { .content-grid { grid-template-columns:1fr; } .toolbar-spacer { display:none; } }
@media(max-width:620px) { body { padding:18px 12px 28px; } .app-header { margin-bottom:16px; } .version-label { display:none; } .toolbar-panel { padding:11px; } .toolbar { align-items:stretch; } .toolbar button,.toolbar select { flex:1 1 auto; } #customRange { display:flex; flex-wrap:wrap; } #customRange[hidden] { display:none; } #customRange input { flex:1 1 120px; } .summary-grid { grid-template-columns:1fr 1fr; gap:9px; } .summary-grid .metric-card:first-child { grid-column:1/-1; } .metric-card { padding:13px; } .active-card { padding:16px; } .section-card { padding:13px; } }
</style>
</head>
<body>
<main>
  <header class="app-header">
    <div class="brand-lockup"><div class="brand-mark" aria-hidden="true">D</div><div><h1>DailyDev Tracker</h1><p class="subtitle">Your workday, clearly tracked.</p></div></div>
    <span class="version-label">PERSONAL DEVELOPER WORKSPACE</span>
  </header>
  <section class="toolbar-panel" aria-label="Dashboard controls">
    <div class="toolbar"><span class="toolbar-label">Report period</span>
      <select id="periodSelect" aria-label="Report period"><option value="day">Daily</option><option value="week">Weekly</option><option value="month">Monthly</option><option value="custom">Custom range</option></select>
      <span id="customRange" class="toolbar" hidden><label for="startDate">From</label><input id="startDate" type="date" aria-label="Start date"><label for="endDate">To</label><input id="endDate" type="date" aria-label="End date"><button id="applyRangeBtn" class="secondary">Apply range</button></span>
      <span class="toolbar-spacer"></span><button id="prevDayBtn" class="secondary">← Previous</button><button id="todayBtn" class="secondary">Today</button><button id="nextPeriodBtn" class="secondary">Next →</button>
    </div>
    <div class="toolbar"><span class="toolbar-label">Filter</span>
      <select id="projectFilter" aria-label="Filter by project"><option value="">All projects</option></select><select id="categoryFilter" aria-label="Filter by category"><option value="">All categories</option></select>
      <span class="toolbar-spacer"></span><button id="addEntryBtn">＋ Add entry</button><button id="copySummaryBtn" class="secondary">Copy summary</button><button id="exportCsvBtn" class="secondary">Export CSV</button><button id="exportExcelBtn" class="secondary">Export Excel</button>
    </div>
  </section>
  <section id="activeCard" class="active-card idle" aria-live="polite">
    <div class="active-topline"><span class="eyebrow">Current session</span><span class="status-pill">● Not tracking</span></div><div class="active-task-title">Ready when you are</div><div class="active-description">Start a task to begin tracking your work.</div><div class="buttons"><button id="startBtn">Start a task</button></div>
  </section>
  <section class="summary-grid" aria-label="Report summary">
    <div class="surface metric-card"><span class="metric-icon" aria-hidden="true">◷</span><div class="metric-label">Total tracked time</div><strong class="metric-value" id="summaryTime">00:00:00</strong></div>
    <div class="surface metric-card"><span class="metric-icon" aria-hidden="true">▤</span><div class="metric-label">Work entries</div><strong class="metric-value" id="summaryEntries">0</strong></div>
    <div class="surface metric-card"><span class="metric-icon" aria-hidden="true">◇</span><div class="metric-label">Projects worked on</div><strong class="metric-value" id="summaryProjects">0</strong></div>
  </section>
  <section class="surface section-card goal-panel" aria-label="Time tracking goal">
    <div class="section-heading"><div><h2>Time goal</h2><p class="muted" id="goalPeriodLabel">Set a target for this reporting period.</p></div><span class="goal-percent" id="goalPercent">No goal</span></div>
    <div class="goal-controls"><label for="goalHours">Target hours</label><input id="goalHours" type="number" min="0" max="744" step="0.25" inputmode="decimal" aria-label="Target hours"><button id="saveGoalBtn">Save goal</button></div>
    <div class="goal-track" role="progressbar" aria-label="Tracked time against goal" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="goalProgress"><div class="goal-fill" id="goalProgressFill"></div></div>
    <p class="muted" id="goalProgressLabel">Choose a daily, weekly, or monthly period to set a goal.</p>
  </section>
  <div class="content-grid">
    <section class="surface section-card" aria-label="Work entries">
      <div class="section-heading"><h2>Work entries</h2><span id="dateLabel" class="muted"></span></div>
      <div class="table-wrap"><table id="entriesTable"><thead><tr><th>Started</th><th>Project</th><th>Category</th><th>Task</th><th>Start</th><th>End</th><th>Duration</th><th>Actions</th></tr></thead><tbody id="entriesBody"><tr><td colspan="8" class="empty-state">No entries yet.</td></tr></tbody></table></div>
    </section>
    <div>
      <section class="surface section-card" aria-label="Productivity insights">
        <div class="section-heading"><h2>Productivity insights</h2></div>
        <div class="insight-grid">
          <div class="insight-card"><div class="muted">Average session</div><strong id="averageSession">00:00:00</strong></div><div class="insight-card"><div class="muted">Longest session</div><strong id="longestSession">00:00:00</strong></div>
          <div class="insight-card"><div class="muted">Top project</div><strong id="topProject">—</strong></div><div class="insight-card"><div class="muted">Most productive day</div><strong id="bestDay">—</strong></div>
        </div>
        <section id="weeklyReport" class="comparison-card" aria-label="Weekly productivity report" hidden>
          <h3>Weekly productivity report</h3>
          <div class="insight-grid">
            <div class="insight-card"><div class="muted">Active days</div><strong id="weeklyActiveDays">0 / 7</strong></div>
            <div class="insight-card"><div class="muted">Average per day</div><strong id="weeklyAverage">00:00:00</strong></div>
            <div class="insight-card"><div class="muted">Peak day</div><strong id="weeklyPeakDay">—</strong></div>
            <div class="insight-card"><div class="muted">Weekly total</div><strong id="weeklyTotal">00:00:00</strong></div>
          </div>
        </section>
        <section id="focusStatsPanel" class="comparison-card" aria-label="Focus session statistics" hidden>
          <h3>Focus session statistics</h3>
          <div class="insight-grid">
            <div class="insight-card"><div class="muted">Sessions</div><strong id="focusSessionCount">0</strong></div>
            <div class="insight-card"><div class="muted">Completed</div><strong id="focusCompletedCount">0</strong></div>
            <div class="insight-card"><div class="muted">Focused time</div><strong id="focusTotalTime">00:00:00</strong></div>
            <div class="insight-card"><div class="muted">Average session</div><strong id="focusAverageTime">00:00:00</strong></div>
          </div>
          <p class="muted" id="focusGoalLabel"></p>
        </section>
        <div class="insight-grid consistency-grid" aria-label="Work consistency">
          <div class="insight-card"><div class="muted">Active days</div><strong id="activeDays">0 / 0</strong></div>
          <div class="insight-card"><div class="muted">Consistency</div><strong id="consistencyPercent">0%</strong></div>
          <div class="insight-card"><div class="muted">Average active day</div><strong id="averageActiveDay">00:00:00</strong></div>
          <div class="insight-card"><div class="muted">Longest work streak</div><strong id="longestWorkStreak">0 days</strong></div>
        </div>
        <section class="smart-insights" aria-label="Smart productivity insights"><h3>Smart productivity insights</h3><div id="smartInsightsList" class="smart-insight-list"><p class="muted">Insights will appear as you track work.</p></div></section>
        <div class="comparison-card" aria-live="polite"><div class="muted" id="comparisonLabel">Compared with previous period</div><div class="comparison-values"><strong id="comparisonChange">00:00:00</strong><span id="comparisonPercent">No previous activity</span></div><div class="muted" id="comparisonDetail">Current: 00:00:00 · Previous: 00:00:00</div></div>
        <div style="margin-top:20px;"><h3>Daily tracked-time trend</h3><div id="dailyTrend" aria-label="Daily tracked-time trend"><p class="muted">No recorded work for this period.</p></div></div>
      </section>
      <section class="surface section-card totals" aria-label="Project totals"><div class="section-heading"><h2>Project totals</h2></div><table id="totalsTable"><tbody id="totalsBody"></tbody></table><div class="grand-total"><span>Total tracked</span><span id="grandTotal">00:00:00</span></div></section>
    </div>
  </div>
</main>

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
	document.getElementById('saveGoalBtn').addEventListener('click', () => send('saveGoal', { hours: Number(document.getElementById('goalHours').value) }));

	function renderActive(active, isToday) {
		const card = document.getElementById('activeCard');
		if (!active) {
			card.classList.add('idle');
			card.innerHTML = isToday
				? '<div class="active-topline"><span class="eyebrow">Current session</span><span class="status-pill">● Not tracking</span></div><div class="active-task-title">Ready when you are</div><div class="active-description">Start a task to begin tracking your work.</div><div class="buttons"><button id="startBtn">Start a task</button></div>'
				: '<div class="active-topline"><span class="eyebrow">Current session</span><span class="status-pill">Viewing history</span></div><div class="active-task-title">Past reporting period</div><div class="active-description">Session controls are available for the current day only.</div>';
			const startBtn = document.getElementById('startBtn');
			if (startBtn) { startBtn.addEventListener('click', () => send('start')); }
			return;
		}
		card.classList.remove('idle');
		card.innerHTML =
			'<div class="active-topline"><span class="eyebrow">Current session</span><span class="status-pill"><span class="status-dot"></span>' + (active.paused ? 'Paused' : 'Tracking now') + '</span></div>' +
			'<div class="active-task-title">' + escapeHtml(active.label) + '</div><div class="active-description">' + escapeHtml(active.description) + '</div>' +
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
			body.innerHTML = '<tr><td colspan="8" class="empty-state">No entries for this period. Try another date range or clear the filters.</td></tr>';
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

	function renderSmartInsights(insights) {
		const container = document.getElementById('smartInsightsList');
		container.innerHTML = '';
		for (const insight of insights) {
			const card = document.createElement('article');
			card.className = 'smart-insight';
			card.setAttribute('data-kind', insight.kind);
			const title = document.createElement('strong');
			title.textContent = insight.title;
			const description = document.createElement('p');
			description.textContent = insight.description;
			card.append(title, description);
			container.appendChild(card);
		}
	}

	function renderAnalytics(analytics, comparison, consistency) {
		document.getElementById('averageSession').textContent = formatSeconds(analytics.averageSessionSeconds);
		document.getElementById('longestSession').textContent = formatSeconds(analytics.longestSessionSeconds);
		document.getElementById('topProject').textContent = analytics.topProject;
		document.getElementById('bestDay').textContent = analytics.mostProductiveDay;
		document.getElementById('activeDays').textContent = consistency.activeDays + ' / ' + consistency.periodDays;
		document.getElementById('consistencyPercent').textContent = consistency.consistencyPercent + '%';
		document.getElementById('averageActiveDay').textContent = formatSeconds(consistency.averageActiveDaySeconds);
		document.getElementById('longestWorkStreak').textContent = consistency.longestStreakDays + (consistency.longestStreakDays === 1 ? ' day' : ' days');
		document.getElementById('comparisonLabel').textContent = comparison.label;
		const comparisonCard = document.querySelector('.comparison-card');
		comparisonCard.setAttribute('data-direction', comparison.direction);
		const changePrefix = comparison.changeSeconds > 0 ? '+' : comparison.changeSeconds < 0 ? '−' : '';
		document.getElementById('comparisonChange').textContent = changePrefix + formatSeconds(Math.abs(comparison.changeSeconds));
		document.getElementById('comparisonPercent').textContent = comparison.changePercent === null
			? (comparison.currentSeconds > 0 ? 'New activity' : 'No previous activity')
			: (comparison.changePercent > 0 ? '+' : '') + comparison.changePercent + '%';
		document.getElementById('comparisonDetail').textContent = 'Current: ' + formatSeconds(comparison.currentSeconds) + ' · Previous: ' + formatSeconds(comparison.previousSeconds);
		const trend = document.getElementById('dailyTrend');
		if (!analytics.dailyTotals.length) {
			trend.innerHTML = '<p class="muted">No recorded work for this period.</p>';
			return;
		}
		const maxSeconds = Math.max(...analytics.dailyTotals.map((item) => item.durationSeconds), 1);
		trend.innerHTML = analytics.dailyTotals.map((item) => {
			const width = Math.max(2, Math.round((item.durationSeconds / maxSeconds) * 100));
			return '<div class="trend-row">' +
				'<span>' + escapeHtml(item.date) + '</span>' +
				'<div class="trend-track"><div class="trend-fill" style="width:' + width + '%;"></div></div>' +
				'<strong class="trend-value">' + formatSeconds(item.durationSeconds) + '</strong></div>';
		}).join('');
	}

	function renderWeeklyAndFocusReports(state) {
		const weekly = document.getElementById('weeklyReport');
		weekly.hidden = state.period !== 'week';
		if (state.period === 'week') {
			const daily = state.analytics.dailyTotals;
			const total = daily.reduce((sum, item) => sum + item.durationSeconds, 0);
			document.getElementById('weeklyActiveDays').textContent = state.productivityConsistency.activeDays + ' / 7';
			document.getElementById('weeklyAverage').textContent = formatSeconds(Math.floor(total / 7));
			document.getElementById('weeklyPeakDay').textContent = state.analytics.mostProductiveDay;
			document.getElementById('weeklyTotal').textContent = state.grandTotalLabel;
		}
		const focusPanel = document.getElementById('focusStatsPanel');
		focusPanel.hidden = !state.focusStatsEnabled;
		if (!state.focusStatsEnabled) { return; }
		document.getElementById('focusSessionCount').textContent = String(state.focusStats.sessionCount);
		document.getElementById('focusCompletedCount').textContent = String(state.focusStats.completedCount);
		document.getElementById('focusTotalTime').textContent = formatSeconds(state.focusStats.focusedSeconds);
		document.getElementById('focusAverageTime').textContent = formatSeconds(state.focusStats.averageSessionSeconds);
		const targetSeconds = Math.max(0, state.focusWeeklyGoalMinutes) * 60;
		document.getElementById('focusGoalLabel').textContent = state.period !== 'week'
			? 'Select the Weekly report to compare focused time with your weekly target.'
			: (targetSeconds > 0
				? 'Weekly focus target: ' + state.focusWeeklyGoalMinutes + ' min · ' + Math.min(100, Math.round(state.focusStats.focusedSeconds / targetSeconds * 100)) + '% of target.'
				: 'Set a weekly focus target in VS Code Settings → DailyDev Tracker.');
	}

	function renderGoal(state) {
		const labels = { day: 'Daily goal', week: 'Weekly goal', month: 'Monthly goal', custom: 'Custom range' };
		const limits = { day: 24, week: 168, month: 744, custom: 0 };
		document.getElementById('goalPeriodLabel').textContent = labels[state.period] + ' · ' + state.dateLabel;
		const input = document.getElementById('goalHours');
		input.max = String(limits[state.period]);
		input.disabled = !state.goalSupported;
		input.value = state.goalTargetSeconds ? String(Number((state.goalTargetSeconds / 3600).toFixed(2))) : '';
		document.getElementById('saveGoalBtn').disabled = !state.goalSupported;
		const percent = state.goalTargetSeconds > 0 ? state.goalProgressPercent : 0;
		document.getElementById('goalPercent').textContent = state.goalTargetSeconds > 0 ? percent + '%' : 'No goal';
		const track = document.getElementById('goalProgress');
		track.setAttribute('aria-valuenow', String(percent));
		track.classList.toggle('complete', state.goalTargetSeconds > 0 && state.goalTrackedSeconds >= state.goalTargetSeconds);
		document.getElementById('goalProgressFill').style.width = percent + '%';
		document.getElementById('goalProgressLabel').textContent = state.goalSupported
			? (state.goalTargetSeconds > 0 ? formatSeconds(state.goalTrackedSeconds) + ' of ' + formatSeconds(state.goalTargetSeconds) + ' tracked' : 'Set a target in hours to track your progress.')
			: 'Goal tracking is available for daily, weekly, and monthly reports.';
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
			renderAnalytics(state.analytics, state.comparison, state.productivityConsistency);
			renderWeeklyAndFocusReports(state);
			renderSmartInsights(state.smartInsights);
			renderGoal(state);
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

	panel.webview.onDidReceiveMessage(async (message: { type: string; id?: number; period?: string; startDate?: string; endDate?: string; project?: string; category?: string; hours?: number }) => {
		switch (message.type) {
			case 'saveGoal':
				if (viewedPeriod === 'custom') { break; }
				if (typeof message.hours !== 'number' || !Number.isFinite(message.hours) || message.hours < 0 || message.hours > (viewedPeriod === 'day' ? 24 : viewedPeriod === 'week' ? 168 : 744)) {
					vscode.window.showWarningMessage('Enter a valid goal within the selected period limit.');
					break;
				}
				db.setTrackingGoal(viewedPeriod, Math.round(message.hours * 3600));
				vscode.window.showInformationMessage('Time goal saved.');
				break;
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
