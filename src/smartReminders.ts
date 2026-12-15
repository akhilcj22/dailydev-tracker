import * as vscode from 'vscode';
import * as session from './session';

const CONFIG_SECTION = 'dailydevTracker';
const REMINDER_STATE_KEY = 'dailydev-tracker.smartBreakReminder';
const DEFAULT_INTERVAL_MINUTES = 90;
const DEFAULT_SNOOZE_MINUTES = 10;
const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 240;
const MIN_SNOOZE_MINUTES = 5;
const MAX_SNOOZE_MINUTES = 60;

interface ReminderSchedule {
	sessionStartTime: string;
	nextReminderAfterMs: number;
}

export interface SmartReminderConfig {
	enabled: boolean;
	intervalMinutes: number;
	snoozeMinutes: number;
}

let checkInterval: ReturnType<typeof setInterval> | undefined;
let focusListener: vscode.Disposable | undefined;
let configListener: vscode.Disposable | undefined;
let promptInFlight = false;

export function readSmartReminderConfig(): SmartReminderConfig {
	const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
	const interval = config.get<number>('breakReminderIntervalMinutes', DEFAULT_INTERVAL_MINUTES);
	const snooze = config.get<number>('breakReminderSnoozeMinutes', DEFAULT_SNOOZE_MINUTES);
	return {
		enabled: config.get<boolean>('breakReminderEnabled', true),
		intervalMinutes: Number.isInteger(interval) && interval >= MIN_INTERVAL_MINUTES && interval <= MAX_INTERVAL_MINUTES
			? interval
			: DEFAULT_INTERVAL_MINUTES,
		snoozeMinutes: Number.isInteger(snooze) && snooze >= MIN_SNOOZE_MINUTES && snooze <= MAX_SNOOZE_MINUTES
			? snooze
			: DEFAULT_SNOOZE_MINUTES
	};
}

/** Active work time for the current session, excluding pauses and earlier stints of a resumed log. */
export function calculateActiveSessionMs(
	startTime: string,
	accumulatedPauseMs: number,
	now: number = Date.now()
): number {
	return Math.max(0, now - new Date(startTime).getTime() - Math.max(0, accumulatedPauseMs));
}

export function shouldShowBreakReminder(activeDurationMs: number, nextReminderAfterMs: number): boolean {
	return activeDurationMs >= nextReminderAfterMs;
}

async function evaluate(context: vscode.ExtensionContext): Promise<void> {
	if (promptInFlight) {
		return;
	}
	const config = readSmartReminderConfig();
	if (!config.enabled) {
		return;
	}
	const active = session.getSession(context);
	if (!active) {
		if (context.globalState.get<ReminderSchedule>(REMINDER_STATE_KEY)) {
			await context.globalState.update(REMINDER_STATE_KEY, undefined);
		}
		return;
	}
	if (active.pausedAt || !vscode.window.state.focused) {
		return;
	}

	const activeDurationMs = calculateActiveSessionMs(active.startTime, active.accumulatedPauseMs);
	let schedule = context.globalState.get<ReminderSchedule>(REMINDER_STATE_KEY);
	if (!schedule || schedule.sessionStartTime !== active.startTime) {
		schedule = {
			sessionStartTime: active.startTime,
			nextReminderAfterMs: config.intervalMinutes * 60_000
		};
		await context.globalState.update(REMINDER_STATE_KEY, schedule);
	}
	if (!shouldShowBreakReminder(activeDurationMs, schedule.nextReminderAfterMs)) {
		return;
	}

	// Advance the threshold before showing UI so a dismissed notification cannot repeat every tick.
	schedule = {
		sessionStartTime: active.startTime,
		nextReminderAfterMs: activeDurationMs + config.intervalMinutes * 60_000
	};
	await context.globalState.update(REMINDER_STATE_KEY, schedule);

	promptInFlight = true;
	try {
		const choice = await vscode.window.showInformationMessage(
			`You've been tracking continuously for about ${config.intervalMinutes} minutes. Consider taking a short break.`,
			'Pause Task',
			`Remind me in ${config.snoozeMinutes} min`
		);
		if (choice === 'Pause Task') {
			await vscode.commands.executeCommand('dailydev-tracker.pauseTask');
		} else if (choice) {
			const current = context.globalState.get<ReminderSchedule>(REMINDER_STATE_KEY);
			const latestSession = session.getSession(context);
			if (current?.sessionStartTime === active.startTime && latestSession?.startTime === active.startTime && !latestSession.pausedAt) {
				const latestActiveDurationMs = calculateActiveSessionMs(latestSession.startTime, latestSession.accumulatedPauseMs);
				await context.globalState.update(REMINDER_STATE_KEY, {
					...current,
					nextReminderAfterMs: latestActiveDurationMs + config.snoozeMinutes * 60_000
				});
			}
		}
	} finally {
		promptInFlight = false;
	}
}

function check(context: vscode.ExtensionContext): void {
	void evaluate(context).catch((error: unknown) => {
		console.error('DailyDev Tracker smart break reminder failed:', error);
	});
}

export function activateSmartReminders(context: vscode.ExtensionContext): void {
	check(context);
	checkInterval = setInterval(() => check(context), 30_000);
	focusListener = vscode.window.onDidChangeWindowState((state) => {
		if (state.focused) {
			check(context);
		}
	});
	configListener = vscode.workspace.onDidChangeConfiguration((event) => {
		if (
			event.affectsConfiguration(`${CONFIG_SECTION}.breakReminderEnabled`) ||
			event.affectsConfiguration(`${CONFIG_SECTION}.breakReminderIntervalMinutes`) ||
			event.affectsConfiguration(`${CONFIG_SECTION}.breakReminderSnoozeMinutes`)
		) {
			check(context);
		}
	});
}

export function dispose(): void {
	if (checkInterval) {
		clearInterval(checkInterval);
		checkInterval = undefined;
	}
	focusListener?.dispose();
	focusListener = undefined;
	configListener?.dispose();
	configListener = undefined;
	promptInFlight = false;
}
