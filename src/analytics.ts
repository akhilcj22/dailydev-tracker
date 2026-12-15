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
export function calculateProductivityAnalytics(records: ProductivityRecord[], dailyRecords?: DailyProductivityTotal[]): ProductivityAnalytics {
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
		projects.set(record.project, (projects.get(record.project) ?? 0) + duration);
	}

	if (dailyRecords) {
		for (const item of dailyRecords) {
			daily.set(item.date, Math.max(0, item.durationSeconds));
		}
	} else {
		for (const record of records) {
			const duration = Math.max(0, record.durationSeconds);
			daily.set(record.date, (daily.get(record.date) ?? 0) + duration);
		}
	}

	// Daily records are supplied in chronological order by the database query.
	const dailyTotals = [...daily.entries()].map(([date, durationSeconds]) => ({ date, durationSeconds }));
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

/** Add an elapsed interval to IST calendar-day buckets, splitting at midnight. */
export function addIntervalToIstDailyTotals(totals: Map<string, number>, startMs: number, endMs: number): void {
	const istOffsetMs = (5 * 60 + 30) * 60 * 1000;
	const dayMs = 24 * 60 * 60 * 1000;
	let cursor = startMs;
	while (cursor < endMs) {
		const istDayStart = Math.floor((cursor + istOffsetMs) / dayMs) * dayMs - istOffsetMs;
		const nextMidnight = istDayStart + dayMs;
		const intervalEnd = Math.min(endMs, nextMidnight);
		const date = new Date(istDayStart + istOffsetMs).toISOString().slice(0, 10);
		totals.set(date, (totals.get(date) ?? 0) + intervalEnd - cursor);
		cursor = intervalEnd;
	}
}

export interface PeriodComparison {
	currentSeconds: number;
	previousSeconds: number;
	changeSeconds: number;
	changePercent: number | null;
	direction: 'up' | 'down' | 'same';
	label: string;
}

/** Compare two equal-length reporting periods without presenting a zero baseline as an infinite percentage. */
export function calculatePeriodComparison(currentSeconds: number, previousSeconds: number, label: string): PeriodComparison {
	const current = Math.max(0, Math.floor(currentSeconds));
	const previous = Math.max(0, Math.floor(previousSeconds));
	const changeSeconds = current - previous;
	return {
		currentSeconds: current,
		previousSeconds: previous,
		changeSeconds,
		changePercent: previous > 0 ? Math.round((changeSeconds / previous) * 100) : null,
		direction: changeSeconds > 0 ? 'up' : changeSeconds < 0 ? 'down' : 'same',
		label
	};
}
