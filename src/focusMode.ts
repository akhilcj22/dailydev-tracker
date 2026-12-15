import * as vscode from 'vscode';

const FOCUS_STATE_KEY = 'dailydev-tracker.focusSession';
const MIN_DURATION_MINUTES = 5;
const MAX_DURATION_MINUTES = 180;

export interface FocusSessionRecord {
	startedAt: string;
	durationMs: number;
	focusedMs: number;
	completed: boolean;
}

export interface FocusSessionStatistics {
	sessionCount: number;
	completedCount: number;
	focusedSeconds: number;
	averageSessionSeconds: number;
}

const FOCUS_HISTORY_KEY = 'dailydev-tracker.focusHistory';
const MAX_FOCUS_HISTORY = 500;

export function calculateFocusSessionStatistics(records: FocusSessionRecord[]): FocusSessionStatistics {
	const valid = records.filter((record) => Number.isFinite(Date.parse(record.startedAt)) && Number.isFinite(record.focusedMs) && record.focusedMs > 0);
	const focusedMs = valid.reduce((sum, record) => sum + Math.max(0, record.focusedMs), 0);
	return {
		sessionCount: valid.length,
		completedCount: valid.filter((record) => record.completed).length,
		focusedSeconds: Math.floor(focusedMs / 1000),
		averageSessionSeconds: valid.length ? Math.floor(focusedMs / 1000 / valid.length) : 0
	};
}

export function getFocusSessionStatistics(context: vscode.ExtensionContext, startIso: string, endIso: string): FocusSessionStatistics {
	const history = context.globalState.get<FocusSessionRecord[]>(FOCUS_HISTORY_KEY, []);
	const start = Date.parse(startIso);
	const end = Date.parse(endIso);
	return calculateFocusSessionStatistics(history.filter((record) => {
		const started = Date.parse(record.startedAt);
		return Number.isFinite(started) && started >= start && started < end;
	}));
}

export interface FocusSessionState {
	startedAt: string;
	durationMs: number;
	endsAt: string | null;
	pausedRemainingMs: number | null;
}

let statusBarItem: vscode.StatusBarItem | undefined;
let tickInterval: ReturnType<typeof setInterval> | undefined;
let completionNotified = false;

export function calculateRemainingMs(state: FocusSessionState, now: number = Date.now()): number {
	if (state.pausedRemainingMs !== null) {
		return Math.max(0, state.pausedRemainingMs);
	}
	if (!state.endsAt) {
		return 0;
	}
	return Math.max(0, new Date(state.endsAt).getTime() - now);
}

export function formatFocusRemaining(remainingMs: number): string {
	const totalSeconds = Math.ceil(Math.max(0, remainingMs) / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) {
		return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
	}
	return [minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
}

function getState(context: vscode.ExtensionContext): FocusSessionState | undefined {
	const state = context.globalState.get<FocusSessionState>(FOCUS_STATE_KEY);
	if (!state || !Number.isFinite(state.durationMs) || state.durationMs <= 0) {
		return undefined;
	}
	if (state.pausedRemainingMs !== null && state.pausedRemainingMs !== undefined) {
		return { ...state, pausedRemainingMs: Math.max(0, state.pausedRemainingMs) };
	}
	if (!state.endsAt || Number.isNaN(new Date(state.endsAt).getTime())) {
		return undefined;
	}
	return { ...state, pausedRemainingMs: null };
}

async function recordFocusSession(context: vscode.ExtensionContext, state: FocusSessionState, completed: boolean): Promise<void> {
	const remaining = completed ? 0 : calculateRemainingMs(state);
	const focusedMs = Math.max(0, state.durationMs - remaining);
	if (focusedMs <= 0) { return; }
	const history = context.globalState.get<FocusSessionRecord[]>(FOCUS_HISTORY_KEY, []);
	history.push({ startedAt: state.startedAt, durationMs: state.durationMs, focusedMs, completed });
	await context.globalState.update(FOCUS_HISTORY_KEY, history.slice(-MAX_FOCUS_HISTORY));
}

async function saveState(context: vscode.ExtensionContext, state: FocusSessionState | undefined): Promise<void> {
	await context.globalState.update(FOCUS_STATE_KEY, state);
}

function ensureStatusBarItem(): vscode.StatusBarItem {
	if (!statusBarItem) {
		statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
		statusBarItem.command = 'dailydev-tracker.focusMenu';
	}
	return statusBarItem;
}

function stopTicking(): void {
	if (tickInterval) {
		clearInterval(tickInterval);
		tickInterval = undefined;
	}
}

async function completeFocusSession(context: vscode.ExtensionContext): Promise<void> {
	stopTicking();
	const state = getState(context);
	if (state) { await recordFocusSession(context, state, true); }
	await saveState(context, undefined);
	statusBarItem?.hide();
	if (!completionNotified) {
		completionNotified = true;
		vscode.window.showInformationMessage('Focus session complete. Take a short break before your next session.');
	}
}

function updateDisplay(context: vscode.ExtensionContext): void {
	const state = getState(context);
	if (!state) {
		statusBarItem?.hide();
		return;
	}
	const remaining = calculateRemainingMs(state);
	if (remaining <= 0 && state.pausedRemainingMs === null) {
		void completeFocusSession(context);
		return;
	}
	const item = ensureStatusBarItem();
	item.text = state.pausedRemainingMs !== null
		? `$(debug-pause) Focus paused (${formatFocusRemaining(remaining)})`
		: `$(target) Focus ${formatFocusRemaining(remaining)}`;
	item.tooltip = state.pausedRemainingMs !== null
		? 'Focus session paused — click to resume or end'
		: 'Focus session running — click to pause or end';
	item.show();
}

function startTicking(context: vscode.ExtensionContext): void {
	stopTicking();
	updateDisplay(context);
	tickInterval = setInterval(() => updateDisplay(context), 1000);
}

async function beginFocusSession(context: vscode.ExtensionContext, minutes: number): Promise<void> {
	const now = Date.now();
	completionNotified = false;
	await saveState(context, {
		startedAt: new Date(now).toISOString(),
		durationMs: minutes * 60_000,
		endsAt: new Date(now + minutes * 60_000).toISOString(),
		pausedRemainingMs: null
	});
	startTicking(context);
	vscode.window.showInformationMessage(`Focus session started for ${minutes} minutes. Your task tracking continues independently.`);
}

async function chooseDuration(context: vscode.ExtensionContext): Promise<void> {
	if (getState(context)) {
		vscode.window.showWarningMessage('A focus session is already active. Pause or end it before starting another.');
		return;
	}
	const configured = vscode.workspace.getConfiguration('dailydevTracker').get<number>('focusDurationMinutes', 25);
	const defaultMinutes = Number.isInteger(configured) && configured >= MIN_DURATION_MINUTES && configured <= MAX_DURATION_MINUTES
		? configured
		: 25;
	const options = [
		{ label: `Recommended · ${defaultMinutes} minutes`, minutes: defaultMinutes },
		{ label: '25 minutes · Pomodoro', minutes: 25 },
		{ label: '50 minutes · Deep focus', minutes: 50 },
		{ label: '90 minutes · Extended focus', minutes: 90 },
		{ label: 'Custom duration…', minutes: null }
	].filter((item, index, list) => item.minutes === null || list.findIndex((candidate) => candidate.minutes === item.minutes) === index);
	const selected = await vscode.window.showQuickPick(options, {
		title: 'Start Focus Mode',
		placeHolder: 'Choose how long you want to focus'
	});
	if (!selected) {
		return;
	}
	let minutes = selected.minutes;
	if (minutes === null) {
		const value = await vscode.window.showInputBox({
			title: 'Custom focus duration',
			prompt: `Enter a duration from ${MIN_DURATION_MINUTES} to ${MAX_DURATION_MINUTES} minutes`,
			value: String(defaultMinutes),
			validateInput: (input) => {
				const parsed = Number(input);
				return Number.isInteger(parsed) && parsed >= MIN_DURATION_MINUTES && parsed <= MAX_DURATION_MINUTES
					? undefined
					: `Enter a whole number between ${MIN_DURATION_MINUTES} and ${MAX_DURATION_MINUTES}.`;
			}
		});
		if (value === undefined) {
			return;
		}
		minutes = Number(value);
	}
	if (minutes !== null) {
		await beginFocusSession(context, minutes);
	}
}

async function pauseFocusSession(context: vscode.ExtensionContext): Promise<void> {
	const state = getState(context);
	if (!state || state.pausedRemainingMs !== null) {
		return;
	}
	const remaining = calculateRemainingMs(state);
	if (remaining <= 0) {
		await completeFocusSession(context);
		return;
	}
	await saveState(context, { ...state, endsAt: null, pausedRemainingMs: remaining });
	stopTicking();
	updateDisplay(context);
	vscode.window.showInformationMessage('Focus session paused.');
}

async function resumeFocusSession(context: vscode.ExtensionContext): Promise<void> {
	const state = getState(context);
	if (!state || state.pausedRemainingMs === null) {
		return;
	}
	const now = Date.now();
	await saveState(context, {
		...state,
		endsAt: new Date(now + state.pausedRemainingMs).toISOString(),
		pausedRemainingMs: null
	});
	startTicking(context);
	vscode.window.showInformationMessage('Focus session resumed.');
}

async function endFocusSession(context: vscode.ExtensionContext): Promise<void> {
	if (!getState(context)) {
		return;
	}
	stopTicking();
	const state = getState(context);
	if (state) { await recordFocusSession(context, state, false); }
	await saveState(context, undefined);
	statusBarItem?.hide();
	vscode.window.showInformationMessage('Focus session ended.');
}

async function showFocusMenu(context: vscode.ExtensionContext): Promise<void> {
	const state = getState(context);
	if (!state) {
		await chooseDuration(context);
		return;
	}
	const options = state.pausedRemainingMs !== null
		? [{ label: '$(play) Resume focus session', action: 'resume' }, { label: '$(stop) End focus session', action: 'end' }]
		: [{ label: '$(debug-pause) Pause focus session', action: 'pause' }, { label: '$(stop) End focus session', action: 'end' }];
	const selected = await vscode.window.showQuickPick(options, { placeHolder: 'Focus Mode' });
	if (selected?.action === 'pause') {
		await pauseFocusSession(context);
	} else if (selected?.action === 'resume') {
		await resumeFocusSession(context);
	} else if (selected?.action === 'end') {
		await endFocusSession(context);
	}
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	completionNotified = false;
	const state = getState(context);
	if (state && state.pausedRemainingMs === null && calculateRemainingMs(state) <= 0) {
		await recordFocusSession(context, state, true);
		await saveState(context, undefined);
		vscode.window.showInformationMessage('Your focus session finished while VS Code was closed.');
	} else if (state) {
		if (state.pausedRemainingMs === null) {
			startTicking(context);
		} else {
			updateDisplay(context);
		}
	}

	context.subscriptions.push(
		vscode.commands.registerCommand('dailydev-tracker.startFocus', () => chooseDuration(context)),
		vscode.commands.registerCommand('dailydev-tracker.pauseFocus', () => pauseFocusSession(context)),
		vscode.commands.registerCommand('dailydev-tracker.resumeFocus', () => resumeFocusSession(context)),
		vscode.commands.registerCommand('dailydev-tracker.endFocus', () => endFocusSession(context)),
		vscode.commands.registerCommand('dailydev-tracker.focusMenu', () => showFocusMenu(context))
	);
}

export function dispose(): void {
	stopTicking();
	statusBarItem?.dispose();
	statusBarItem = undefined;
}
