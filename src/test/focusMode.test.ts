import * as assert from 'assert';
import { calculateFocusSessionStatistics, calculateRemainingMs, formatFocusRemaining } from '../focusMode';
import type { FocusSessionState } from '../focusMode';

suite('Focus Mode timer calculations', () => {
	test('counts down from the persisted end time', () => {
		const state: FocusSessionState = {
			startedAt: new Date(1_000).toISOString(),
			durationMs: 25 * 60_000,
			endsAt: new Date(61_000).toISOString(),
			pausedRemainingMs: null
		};
		assert.strictEqual(calculateRemainingMs(state, 31_000), 30_000);
	});

	test('does not let a running countdown become negative', () => {
		const state: FocusSessionState = {
			startedAt: new Date(1_000).toISOString(),
			durationMs: 60_000,
			endsAt: new Date(61_000).toISOString(),
			pausedRemainingMs: null
		};
		assert.strictEqual(calculateRemainingMs(state, 90_000), 0);
	});

	test('keeps paused time unchanged regardless of current time', () => {
		const state: FocusSessionState = {
			startedAt: new Date(1_000).toISOString(),
			durationMs: 60_000,
			endsAt: null,
			pausedRemainingMs: 12_345
		};
		assert.strictEqual(calculateRemainingMs(state, 9_999_999), 12_345);
	});

	test('formats minute and hour countdowns consistently', () => {
		assert.strictEqual(formatFocusRemaining(25 * 60_000), '25:00');
		assert.strictEqual(formatFocusRemaining(90 * 60_000), '01:30:00');
		assert.strictEqual(formatFocusRemaining(1), '00:01');
		assert.strictEqual(formatFocusRemaining(-1), '00:00');
	});
});

suite('Focus Mode statistics', () => {
	test('summarizes valid focus sessions and completed sessions', () => {
		const result = calculateFocusSessionStatistics([
			{ startedAt: '2026-01-01T09:00:00.000Z', durationMs: 25 * 60_000, focusedMs: 25 * 60_000, completed: true },
			{ startedAt: '2026-01-02T09:00:00.000Z', durationMs: 50 * 60_000, focusedMs: 20 * 60_000, completed: false },
			{ startedAt: 'invalid', durationMs: 10 * 60_000, focusedMs: 10 * 60_000, completed: true },
			{ startedAt: '2026-01-03T09:00:00.000Z', durationMs: 10 * 60_000, focusedMs: 0, completed: false }
		]);
		assert.deepStrictEqual(result, {
			sessionCount: 2,
			completedCount: 1,
			focusedSeconds: 2700,
			averageSessionSeconds: 1350
		});
	});

	test('returns zeroed statistics for an empty history', () => {
		assert.deepStrictEqual(calculateFocusSessionStatistics([]), {
			sessionCount: 0,
			completedCount: 0,
			focusedSeconds: 0,
			averageSessionSeconds: 0
		});
	});
});
