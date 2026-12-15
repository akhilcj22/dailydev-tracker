import * as assert from 'assert';
import { addIntervalToIstDailyTotals, calculatePeriodComparison, calculateProductivityAnalytics, calculateProductivityConsistency, generateSmartProductivityInsights } from '../analytics';

suite('productivity analytics', () => {
	test('calculates average, longest session, top project and daily totals', () => {
		const result = calculateProductivityAnalytics([
			{ date: '01 Jan 2026', project: 'ERPNext', durationSeconds: 3600 },
			{ date: '01 Jan 2026', project: 'Website', durationSeconds: 1800 },
			{ date: '02 Jan 2026', project: 'ERPNext', durationSeconds: 7200 }
		]);

		assert.strictEqual(result.averageSessionSeconds, 4200);
		assert.strictEqual(result.longestSessionSeconds, 7200);
		assert.strictEqual(result.mostProductiveDay, '02 Jan 2026');
		assert.strictEqual(result.topProject, 'ERPNext');
		assert.deepStrictEqual(result.dailyTotals, [
			{ date: '01 Jan 2026', durationSeconds: 5400 },
			{ date: '02 Jan 2026', durationSeconds: 7200 }
		]);
	});

	test('returns safe empty-state values when there are no entries', () => {
		assert.deepStrictEqual(calculateProductivityAnalytics([]), {
			averageSessionSeconds: 0,
			longestSessionSeconds: 0,
			mostProductiveDay: '—',
			topProject: '—',
			dailyTotals: []
		});
	});

	test('does not allow negative durations to reduce totals', () => {
		const result = calculateProductivityAnalytics([
			{ date: '01 Jan 2026', project: 'ERPNext', durationSeconds: -60 },
			{ date: '01 Jan 2026', project: 'ERPNext', durationSeconds: 120 }
		]);
		assert.strictEqual(result.averageSessionSeconds, 60);
		assert.strictEqual(result.longestSessionSeconds, 120);
		assert.strictEqual(result.dailyTotals[0].durationSeconds, 120);
	});
});

suite('IST daily interval aggregation', () => {
	test('splits a tracked interval at IST midnight', () => {
		const totals = new Map<string, number>();
		const start = new Date('2026-01-01T18:00:00.000Z').getTime(); // 11:30 PM IST
		const end = new Date('2026-01-01T19:00:00.000Z').getTime(); // 12:30 AM IST
		addIntervalToIstDailyTotals(totals, start, end);
		assert.deepStrictEqual([...totals.entries()], [
			['2026-01-01', 30 * 60 * 1000],
			['2026-01-02', 30 * 60 * 1000]
		]);
	});
});

suite('period comparisons', () => {
	test('reports an increase against the previous period', () => {
		assert.deepStrictEqual(calculatePeriodComparison(7200, 3600, 'vs previous day'), {
			currentSeconds: 7200, previousSeconds: 3600, changeSeconds: 3600,
			changePercent: 100, direction: 'up', label: 'vs previous day'
		});
	});

	test('reports a decrease and handles an empty baseline without an infinite percentage', () => {
		const decrease = calculatePeriodComparison(1800, 3600, 'vs previous week');
		assert.strictEqual(decrease.changeSeconds, -1800);
		assert.strictEqual(decrease.changePercent, -50);
		assert.strictEqual(decrease.direction, 'down');
		const firstActivity = calculatePeriodComparison(900, 0, 'vs previous month');
		assert.strictEqual(firstActivity.changePercent, null);
		assert.strictEqual(firstActivity.direction, 'up');
	});

	test('clamps negative totals and identifies no change', () => {
		const result = calculatePeriodComparison(-10, -20, 'vs previous range');
		assert.strictEqual(result.currentSeconds, 0);
		assert.strictEqual(result.previousSeconds, 0);
		assert.strictEqual(result.changeSeconds, 0);
		assert.strictEqual(result.direction, 'same');
	});
});


suite('productivity consistency insights', () => {
	test('calculates active days, consistency, average active-day time, and longest streak', () => {
		const result = calculateProductivityConsistency([
			{ date: '2026-01-01', durationSeconds: 3600 },
			{ date: '2026-01-02', durationSeconds: 7200 },
			{ date: '2026-01-04', durationSeconds: 1800 },
			{ date: '2026-01-05', durationSeconds: 0 }
		], 7);
		assert.deepStrictEqual(result, {
			activeDays: 3,
			periodDays: 7,
			consistencyPercent: 43,
			averageActiveDaySeconds: 4200,
			longestStreakDays: 2
		});
	});

	test('handles empty, invalid, and duplicate dates safely', () => {
		const result = calculateProductivityConsistency([
			{ date: 'not-a-date', durationSeconds: 500 },
			{ date: '2026-01-01', durationSeconds: 60 },
			{ date: '2026-01-01', durationSeconds: 120 },
			{ date: '2026-01-03', durationSeconds: -10 }
		], 0);
		assert.deepStrictEqual(result, {
			activeDays: 1,
			periodDays: 1,
			consistencyPercent: 100,
			averageActiveDaySeconds: 180,
			longestStreakDays: 1
		});
	});
});


suite('smart productivity insights', () => {
	const consistency = {
		activeDays: 4,
		periodDays: 5,
		consistencyPercent: 80,
		averageActiveDaySeconds: 3600,
		longestStreakDays: 3
	};

	test('highlights increased tracking, a work streak, and an achieved goal', () => {
		const insights = generateSmartProductivityInsights({
			comparison: calculatePeriodComparison(7200, 3600, 'vs previous day'),
			consistency,
			goalTargetSeconds: 6000,
			goalTrackedSeconds: 7200,
			topProject: 'ERPNext'
		});
		assert.deepStrictEqual(insights.map((item) => item.title), [
			'Tracked time increased',
			'Consistent work streak',
			'Time goal achieved'
		]);
		assert.strictEqual(insights[0].kind, 'positive');
		assert.ok(insights[2].description.includes('100%'));
	});

	test('suggests reviewing a decrease and building a repeatable rhythm', () => {
		const insights = generateSmartProductivityInsights({
			comparison: calculatePeriodComparison(1800, 3600, 'vs previous week'),
			consistency: { ...consistency, activeDays: 2, longestStreakDays: 1 },
			goalTargetSeconds: 0,
			goalTrackedSeconds: 1800,
			topProject: 'ERPNext'
		});
		assert.strictEqual(insights[0].title, 'Tracked time decreased');
		assert.strictEqual(insights[0].kind, 'suggestion');
		assert.strictEqual(insights[1].title, 'Build a repeatable rhythm');
	});

	test('returns a useful empty-state insight without inventing a score', () => {
		assert.deepStrictEqual(generateSmartProductivityInsights({
			comparison: calculatePeriodComparison(0, 0, 'vs previous day'),
			consistency: { ...consistency, activeDays: 0, longestStreakDays: 0 },
			goalTargetSeconds: 0,
			goalTrackedSeconds: 0,
			topProject: '—'
		}), [{
			title: 'Start with one task',
			description: 'Track a task to build your work pattern. Insights will appear as you record sessions.',
			kind: 'neutral'
		}]);
	});
});


suite('smart insight active-session edge cases', () => {
	const emptyConsistency = {
		activeDays: 0,
		periodDays: 1,
		consistencyPercent: 0,
		averageActiveDaySeconds: 0,
		longestStreakDays: 0
	};

	test('does not claim zero active days while an active session contributes to the period total', () => {
		const insights = generateSmartProductivityInsights({
			comparison: calculatePeriodComparison(1200, 0, 'vs previous day'),
			consistency: emptyConsistency,
			goalTargetSeconds: 0,
			goalTrackedSeconds: 1200,
			topProject: '—'
		});
		assert.ok(!insights.some((item) => item.title === 'Build a repeatable rhythm'));
	});
});
