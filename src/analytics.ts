export interface ProductivityRecord {
	date: string;
	project: string;
	durationSeconds: number;
}

export interface DailyProductivityTotal {
	date: string;
	durationSeconds: number;
}

export interface ProductivityAnalytics {
	averageSessionSeconds: number;
	longestSessionSeconds: number;
	mostProductiveDay: string;
	topProject: string;
	dailyTotals: DailyProductivityTotal[];
}

/**
 * Derives descriptive metrics from the entries already selected by the dashboard.
 * It intentionally avoids inventing a productivity score without user-defined goals.
 */
export function calculateProductivityAnalytics(records: ProductivityRecord[]): ProductivityAnalytics {
	if (records.length === 0) {
		return {
			averageSessionSeconds: 0,
			longestSessionSeconds: 0,
			mostProductiveDay: '—',
			topProject: '—',
			dailyTotals: []
		};
	}

	const daily = new Map<string, number>();
	const projects = new Map<string, number>();
	let totalSeconds = 0;
	let longestSessionSeconds = 0;

	for (const record of records) {
		const duration = Math.max(0, record.durationSeconds);
		totalSeconds += duration;
		longestSessionSeconds = Math.max(longestSessionSeconds, duration);
		daily.set(record.date, (daily.get(record.date) ?? 0) + duration);
		projects.set(record.project, (projects.get(record.project) ?? 0) + duration);
	}

	const dailyTotals = [...daily.entries()]
		.map(([date, durationSeconds]) => ({ date, durationSeconds }))
		; // Input entries are already ordered by start time; preserve chronological first-seen order.
	const mostProductiveDay = [...dailyTotals].sort((a, b) => b.durationSeconds - a.durationSeconds)[0]?.date ?? '—';
	const topProject = [...projects.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '—';

	return {
		averageSessionSeconds: Math.round(totalSeconds / records.length),
		longestSessionSeconds,
		mostProductiveDay,
		topProject,
		dailyTotals
	};
}
