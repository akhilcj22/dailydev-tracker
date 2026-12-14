import * as vscode from 'vscode';
import * as db from './db';
import { ActiveSession, WorkCategory } from './models';
import { formatDuration } from './time';

const SESSION_KEY = 'dailydev-tracker.activeSession';

let statusBarItem: vscode.StatusBarItem | undefined;
let tickInterval: ReturnType<typeof setInterval> | undefined;

export interface TaskTarget {
	projectId: number | null;
	category: WorkCategory;
	label: string;
}

export interface StopResult {
	label: string;
	description: string;
	durationSeconds: number;
}

export type PauseResult = 'paused' | 'already-paused' | 'none';
export type ResumeResult = 'resumed' | 'not-paused' | 'none';

function ensureStatusBarItem(): vscode.StatusBarItem {
	if (!statusBarItem) {
		statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
	}
	return statusBarItem;
}

export function getSession(context: vscode.ExtensionContext): ActiveSession | undefined {
	const persisted = db.getPersistedActiveSession();
	if (persisted.initialized) {
		return persisted.session;
	}

	// One-time migration for sessions saved by versions before the encrypted DB journal existed.
	const legacy = context.globalState.get<ActiveSession>(SESSION_KEY);
	if (legacy) {
		db.saveActiveSession(legacy);
	}
	return legacy;
}

async function setSession(context: vscode.ExtensionContext, session: ActiveSession | undefined): Promise<void> {
	// The encrypted database is the durable source of truth; globalState remains a compatibility
	// mirror. If VS Code exits between these writes, startup can reconcile from the database.
	db.saveActiveSession(session);
	await context.globalState.update(SESSION_KEY, session);
}

/** Exported for direct unit testing of the pause-exclusion math, without needing real timers. */
export function computeElapsedMs(session: ActiveSession, referenceTime: number = Date.now()): number {
	const reference = session.pausedAt ? new Date(session.pausedAt).getTime() : referenceTime;
	return (
		(session.priorDurationMs ?? 0) + reference - new Date(session.startTime).getTime() - session.accumulatedPauseMs
	);
}

function updateStatusBar(context: vscode.ExtensionContext): void {
	const session = getSession(context);
	const item = ensureStatusBarItem();
	if (!session) {
		item.text = '$(play) Start Task';
		item.tooltip = 'DailyDev Tracker: click to start a task';
		item.command = 'dailydev-tracker.startTask';
		item.show();
		return;
	}
	const elapsed = formatDuration(computeElapsedMs(session));
	item.text = session.pausedAt
		? `$(debug-pause) ${session.label}: ${session.description} (${elapsed})`
		: `$(clock) ${session.label}: ${session.description} (${elapsed})`;
	item.tooltip = session.pausedAt
		? 'Task paused — click to resume, stop, or switch'
		: 'Task running — click to pause, stop, or switch';
	item.command = 'dailydev-tracker.showActiveTaskMenu';
	item.show();
}

function startTicking(context: vscode.ExtensionContext): void {
	stopTicking();
	updateStatusBar(context);
	tickInterval = setInterval(() => updateStatusBar(context), 1000);
}

function stopTicking(): void {
	if (tickInterval) {
		clearInterval(tickInterval);
		tickInterval = undefined;
	}
}

export async function beginSession(
	context: vscode.ExtensionContext,
	target: TaskTarget,
	description: string,
	startTime: string = new Date().toISOString()
): Promise<void> {
	if (getSession(context)) {
		throw new Error('A task is already active.');
	}
	const workLog = db.addWorkLog({ projectId: target.projectId, category: target.category, description, startTime });
	const session: ActiveSession = {
		workLogId: workLog.id,
		projectId: target.projectId,
		category: target.category,
		label: target.label,
		description,
		startTime,
		accumulatedPauseMs: 0,
		pausedAt: null
	};
	await setSession(context, session);
	startTicking(context);
}

/**
 * Continues a previously finished work log instead of logging a separate entry for it: the
 * original row is reopened and this stint's time is merged back into it when the session stops,
 * so repeated resumes of the same task accumulate into one row rather than fragmenting the day.
 */
export async function resumeWorkLog(
	context: vscode.ExtensionContext,
	log: { id: number; projectId: number | null; category: WorkCategory; durationSeconds: number | null },
	label: string,
	description: string
): Promise<void> {
	if (getSession(context)) {
		throw new Error('A task is already active.');
	}
	db.reopenWorkLog(log.id);
	const resumedAt = new Date().toISOString();
	db.resumeWorkLogSegment(log.id, resumedAt);
	const session: ActiveSession = {
		workLogId: log.id,
		projectId: log.projectId,
		category: log.category,
		label,
		description,
		startTime: resumedAt,
		accumulatedPauseMs: 0,
		pausedAt: null,
		priorDurationMs: (log.durationSeconds ?? 0) * 1000
	};
	await setSession(context, session);
	startTicking(context);
}

export async function pauseSession(context: vscode.ExtensionContext): Promise<PauseResult> {
	const session = getSession(context);
	if (!session) {
		return 'none';
	}
	if (session.pausedAt) {
		return 'already-paused';
	}
	session.pausedAt = new Date().toISOString();
	db.pauseWorkLogSegment(session.workLogId, session.pausedAt);
	await setSession(context, session);
	stopTicking();
	updateStatusBar(context);
	return 'paused';
}

export async function resumeSession(context: vscode.ExtensionContext): Promise<ResumeResult> {
	const session = getSession(context);
	if (!session) {
		return 'none';
	}
	if (!session.pausedAt) {
		return 'not-paused';
	}
	const resumedAt = new Date().toISOString();
	session.accumulatedPauseMs += new Date(resumedAt).getTime() - new Date(session.pausedAt).getTime();
	db.resumeWorkLogSegment(session.workLogId, resumedAt);
	session.pausedAt = null;
	await setSession(context, session);
	startTicking(context);
	return 'resumed';
}

export async function stopSession(context: vscode.ExtensionContext): Promise<StopResult | undefined> {
	const session = getSession(context);
	if (!session) {
		return undefined;
	}
	// If currently paused, the work actually ended when the pause began.
	const effectiveEndTime = session.pausedAt ?? new Date().toISOString();
	const durationSeconds = Math.max(
		0,
		Math.round(computeElapsedMs(session, new Date(effectiveEndTime).getTime()) / 1000)
	);
	db.finishWorkLog(session.workLogId, effectiveEndTime, durationSeconds);
	await setSession(context, undefined);
	stopTicking();
	updateStatusBar(context);
	return { label: session.label, description: session.description, durationSeconds };
}

export function hasActiveSession(context: vscode.ExtensionContext): boolean {
	return !!getSession(context);
}

export async function restoreOnActivate(context: vscode.ExtensionContext): Promise<void> {
	let active = getSession(context);
	if (!active) {
		// Recover the narrow crash window where the work-log row reached disk but the session
		// journal did not. The unfinished row and its interval journal are sufficient to restore
		// the task without discarding tracked work.
		const orphan = db.listOpenWorkLogs()[0];
		if (orphan) {
			const openSegmentStart = db.getOpenWorkLogSegmentStart(orphan.id);
			const lastSegmentEnd = db.getLastWorkLogSegmentEnd(orphan.id);
			active = {
				workLogId: orphan.id,
				projectId: orphan.projectId,
				category: orphan.category,
				label: orphan.category === 'client-support' ? '$(law) Client Support' : orphan.projectName,
				description: orphan.description,
				startTime: orphan.startTime,
				accumulatedPauseMs: db.getWorkLogPauseDuration(orphan.id),
				pausedAt: openSegmentStart ? null : (lastSegmentEnd ?? null)
			};
			await setSession(context, active);
		}
	}

	if (!active) {
		updateStatusBar(context);
		return;
	}

	const workLog = db.getWorkLog(active.workLogId);
	if (!workLog || workLog.endTime) {
		// A stop may have reached the database just before VS Code exited, while the session
		// journal clear did not. Never resurrect a work log that is already finished.
		await setSession(context, undefined);
		updateStatusBar(context);
		return;
	}

	// Reconcile a crash between interval persistence and session-state persistence.
	const openSegmentStart = db.getOpenWorkLogSegmentStart(active.workLogId);
	if (active.pausedAt && openSegmentStart) {
		active.accumulatedPauseMs += Math.max(0, new Date(openSegmentStart).getTime() - new Date(active.pausedAt).getTime());
		active.pausedAt = null;
		await setSession(context, active);
	} else if (!active.pausedAt && !openSegmentStart) {
		const lastEnd = db.getLastWorkLogSegmentEnd(active.workLogId);
		if (lastEnd) {
			active.pausedAt = lastEnd;
			await setSession(context, active);
		}
	}

	if (active.pausedAt) {
		updateStatusBar(context);
		vscode.window.showInformationMessage(`Resumed paused task: ${active.label} — ${active.description}`);
		return;
	}
	startTicking(context);
	vscode.window.showInformationMessage(
		`Resumed tracking: ${active.label} — ${active.description}`,
		'Stop Now'
	).then((choice) => {
		if (choice === 'Stop Now') {
			void stopSession(context).then((result) => {
				if (result) {
					vscode.window.showInformationMessage(
						`Stopped: ${result.label} — ${result.description} (${formatDuration(result.durationSeconds * 1000)})`
					);
				}
			});
		}
	});
}

export function dispose(): void {
	stopTicking();
	statusBarItem?.dispose();
	statusBarItem = undefined;
}
