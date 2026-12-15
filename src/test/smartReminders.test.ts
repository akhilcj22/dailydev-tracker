import * as assert from 'assert';
import { calculateActiveSessionMs, shouldShowBreakReminder } from '../smartReminders';

suite('smart break reminder calculations', () => {
	test('counts only the current active stint, excluding paused time', () => {
		const start = Date.UTC(2026, 0, 1, 9, 0, 0);
		assert.strictEqual(calculateActiveSessionMs(new Date(start).toISOString(), 5 * 60_000, start + 95 * 60_000), 90 * 60_000);
	});

	test('does not include earlier work-log stints in the current session duration', () => {
		const start = Date.UTC(2026, 0, 1, 9, 0, 0);
		assert.strictEqual(calculateActiveSessionMs(new Date(start).toISOString(), 0, start + 20 * 60_000), 20 * 60_000);
	});

	test('clamps negative elapsed durations to zero', () => {
		const start = Date.UTC(2026, 0, 1, 9, 0, 0);
		assert.strictEqual(calculateActiveSessionMs(new Date(start).toISOString(), 0, start - 10_000), 0);
	});

	test('shows a reminder only after the configured active-time threshold', () => {
		assert.strictEqual(shouldShowBreakReminder(89 * 60_000, 90 * 60_000), false);
		assert.strictEqual(shouldShowBreakReminder(90 * 60_000, 90 * 60_000), true);
		assert.strictEqual(shouldShowBreakReminder(100 * 60_000, 90 * 60_000), true);
	});
});
