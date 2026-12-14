export interface Project {
	id: number;
	name: string;
	description: string;
	repositoryPath: string;
	category: string;
	tags: string[];
	createdAt: string;
	archived: boolean;
}

export type WorkCategory = 'project' | 'client-support';

export interface WorkLog {
	id: number;
	projectId: number | null;
	category: WorkCategory;
	description: string;
	startTime: string;
	endTime: string | null;
	durationSeconds: number | null;
	/** True once the task has been explicitly marked Complete; such entries are no longer offered for Resume. */
	completed: boolean;
}

export interface NewWorkLog {
	projectId: number | null;
	category: WorkCategory;
	description: string;
	startTime: string;
}

export interface WorkLogWithProjectName extends WorkLog {
	projectName: string;
}

export interface ActiveSession {
	workLogId: number;
	projectId: number | null;
	category: WorkCategory;
	label: string;
	description: string;
	startTime: string;
	/** Total milliseconds spent paused so far, excluded from the tracked duration. */
	accumulatedPauseMs: number;
	/** Set while paused; the moment the current pause began. */
	pausedAt: string | null;
	/** Duration already logged against workLogId from earlier stints, added on top when this one stops. */
	priorDurationMs?: number;
}
