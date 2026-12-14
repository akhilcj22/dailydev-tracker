import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as db from '../db';
import { createFakeGlobalState, createFakeSecretStorage } from './testUtils';

suite('db', () => {
	// Uses its own isolated SQLite file under a fresh temp dir, independent of the live
	// extension's data — this exercises db.ts's query logic directly, not through commands.
	async function freshDb(): Promise<void> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dailydev-tracker-db-test-'));
		const fakeContext = {
			globalStorageUri: vscode.Uri.file(dir),
			secrets: createFakeSecretStorage(),
			globalState: createFakeGlobalState()
		} as unknown as vscode.ExtensionContext;
		await db.init(fakeContext);
	}

	test('listRecentDescriptions returns distinct descriptions, most recent first, scoped per project', async () => {
		await freshDb();

		const projectA = db.addProject(`Project A ${Date.now()}`);
		const projectB = db.addProject(`Project B ${Date.now()}`);

		const baseTime = Date.now();
		const at = (offsetMs: number) => new Date(baseTime + offsetMs).toISOString();

		// Project A: three distinct descriptions, plus a repeat of the oldest one (should not
		// duplicate in the result, and its most recent use should win for ordering).
		db.addFinishedWorkLog({ projectId: projectA.id, category: 'project', description: 'Oldest task', startTime: at(0), endTime: at(60_000), durationSeconds: 60 });
		db.addFinishedWorkLog({ projectId: projectA.id, category: 'project', description: 'Middle task', startTime: at(60_000), endTime: at(120_000), durationSeconds: 60 });
		db.addFinishedWorkLog({ projectId: projectA.id, category: 'project', description: 'Newest task', startTime: at(120_000), endTime: at(180_000), durationSeconds: 60 });
		db.addFinishedWorkLog({ projectId: projectA.id, category: 'project', description: 'Oldest task', startTime: at(180_000), endTime: at(240_000), durationSeconds: 60 });

		// Project B: unrelated entry that must not leak into Project A's suggestions.
		db.addFinishedWorkLog({ projectId: projectB.id, category: 'project', description: 'Other project task', startTime: at(0), endTime: at(60_000), durationSeconds: 60 });

		// Client Support: project_id is NULL, must not be confused with a real project's rows.
		db.addFinishedWorkLog({ projectId: null, category: 'client-support', description: 'Support ticket', startTime: at(0), endTime: at(60_000), durationSeconds: 60 });

		const recentA = db.listRecentDescriptions(projectA.id, 3);
		assert.deepStrictEqual(recentA, ['Oldest task', 'Newest task', 'Middle task'], 'repeated description re-surfaces by its latest use, without duplicating');

		const recentB = db.listRecentDescriptions(projectB.id, 3);
		assert.deepStrictEqual(recentB, ['Other project task']);

		const recentSupport = db.listRecentDescriptions(null, 3);
		assert.deepStrictEqual(recentSupport, ['Support ticket']);
	});

	test('listRecentDescriptions respects the limit', async () => {
		await freshDb();

		const project = db.addProject(`Limit Test ${Date.now()}`);
		const baseTime = Date.now();
		for (let i = 0; i < 5; i++) {
			db.addFinishedWorkLog({
				projectId: project.id,
				category: 'project',
				description: `Task ${i}`,
				startTime: new Date(baseTime + i * 60_000).toISOString(),
				endTime: new Date(baseTime + (i + 1) * 60_000).toISOString(),
				durationSeconds: 60
			});
		}

		const recent = db.listRecentDescriptions(project.id, 3);
		assert.strictEqual(recent.length, 3);
		assert.deepStrictEqual(recent, ['Task 4', 'Task 3', 'Task 2']);
	});

	test('project categories and tags are persisted and projects can be archived and restored', async () => {
		await freshDb();
		const project = db.addProject('Categorized project', 'Development', ['Python', 'Frappe', 'Python']);
		assert.strictEqual(project.category, 'Development');
		assert.deepStrictEqual(project.tags, ['Python', 'Frappe']);
		assert.strictEqual(project.description, '');
		assert.strictEqual(project.repositoryPath, '');

		db.updateProjectDetails(project.id, 'Research', ['AI', 'TypeScript', 'AI'], 'Researching local AI tooling', '/workspace/research-tool');
		const updated = db.listProjects().find((item) => item.id === project.id);
		assert.ok(updated);
		assert.strictEqual(updated!.category, 'Research');
		assert.deepStrictEqual(updated!.tags, ['AI', 'TypeScript']);
		assert.strictEqual(updated!.description, 'Researching local AI tooling');
		assert.strictEqual(updated!.repositoryPath, '/workspace/research-tool');

		db.setProjectArchived(project.id, true);
		assert.strictEqual(db.listProjects().some((item) => item.id === project.id), false);
		assert.strictEqual(db.listProjects(true).find((item) => item.id === project.id)?.archived, true);

		db.setProjectArchived(project.id, false);
		assert.strictEqual(db.listProjects().find((item) => item.id === project.id)?.archived, false);
	});

	test('listDailyTrackedTimeBetween filters by project category', async () => {
		await freshDb();
		const development = db.addProject('Development project', 'Development');
		const learning = db.addProject('Learning project', 'Learning');
		const start = '2026-01-05T04:00:00.000Z';
		const end = '2026-01-05T05:00:00.000Z';
		for (const project of [development, learning]) {
			db.addFinishedWorkLog({ projectId: project.id, category: 'project', description: project.name, startTime: start, endTime: end, durationSeconds: 3600 });
		}
		const totals = db.listDailyTrackedTimeBetween('2026-01-04T18:30:00.000Z', '2026-01-05T18:30:00.000Z', '', 'Development');
		assert.deepStrictEqual(totals, [{ date: '2026-01-05', durationSeconds: 3600 }]);
	});

	test('listDailyTrackedTimeBetween filters by project category', async () => {
		await freshDb();
		const development = db.addProject('Development project', 'Development');
		const learning = db.addProject('Learning project', 'Learning');
		const start = '2026-01-05T04:00:00.000Z';
		const end = '2026-01-05T05:00:00.000Z';
		for (const project of [development, learning]) {
			db.addFinishedWorkLog({ projectId: project.id, category: 'project', description: project.name, startTime: start, endTime: end, durationSeconds: 3600 });
		}
		const totals = db.listDailyTrackedTimeBetween('2026-01-04T18:30:00.000Z', '2026-01-05T18:30:00.000Z', '', 'Development');
		assert.deepStrictEqual(totals, [{ date: '2026-01-05', durationSeconds: 3600 }]);
	});

	test('listDailyTrackedTimeBetween splits a cross-midnight session by IST day', async () => {
		await freshDb();
		const project = db.addProject(`Midnight Test ${Date.now()}`);
		db.addFinishedWorkLog({
			projectId: project.id,
			category: 'project',
			description: 'Cross-midnight task',
			startTime: '2026-01-01T18:00:00.000Z', // 11:30 PM IST
			endTime: '2026-01-01T19:00:00.000Z', // 12:30 AM IST
			durationSeconds: 3600
		});

		const totals = db.listDailyTrackedTimeBetween(
			'2025-12-31T18:30:00.000Z',
			'2026-01-02T18:30:00.000Z',
			project.name
		);
		assert.deepStrictEqual(totals, [
			{ date: '2026-01-01', durationSeconds: 1800 },
			{ date: '2026-01-02', durationSeconds: 1800 }
		]);
	});
});
