import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import initSqlJs = require('sql.js');
import { ActiveSession, NewWorkLog, Project, WorkCategory, WorkLog, WorkLogWithProjectName } from './models';
import { addIntervalToIstDailyTotals } from './analytics';

let sql: import('sql.js').SqlJsStatic;
let db: import('sql.js').Database;
let dbFilePath: string;
let dbKey: Buffer;

const DB_KEY_SECRET_ID = 'dailydev-tracker.dbEncryptionKey';
const USE_FALLBACK_KEY_STORAGE_FLAG = 'dailydev-tracker.useFallbackKeyStorage';
const FALLBACK_KEY_FILENAME = '.dailydev-tracker.key';
const SECRET_STORAGE_TIMEOUT_MS = 3000;
// Real SQLite files start with this magic header; used to detect a pre-encryption (0.1.0 and
// earlier) plaintext data file so it can be migrated in place instead of being quarantined as corrupt.
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');

/** Exported so the resilience mechanism can be unit-tested with a short artificial delay, without waiting out the real SECRET_STORAGE_TIMEOUT_MS on every test run. */
export const TIMED_OUT = Symbol('secret-storage-timed-out');

/**
 * VS Code's SecretStorage relies on an OS keychain (Credential Manager / Keychain / Linux
 * Secret Service). On a Linux box with no secret-service daemon running — a bare WSL2 install,
 * for instance — a call into it can hang for several seconds (or longer) instead of failing
 * fast. Racing it against a timeout keeps a missing keychain from blocking extension activation.
 */
export function withTimeout<T>(promise: Thenable<T>, ms: number): Promise<T | typeof TIMED_OUT> {
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				resolve(TIMED_OUT);
			}
		}, ms);
		Promise.resolve(promise).then(
			(value) => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					resolve(value);
				}
			},
			() => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					resolve(TIMED_OUT);
				}
			}
		);
	});
}

function readFallbackKeyFile(storageDir: string): Buffer | undefined {
	const fallbackKeyPath = path.join(storageDir, FALLBACK_KEY_FILENAME);
	return fs.existsSync(fallbackKeyPath) ? fs.readFileSync(fallbackKeyPath) : undefined;
}

function writeFallbackKeyFile(storageDir: string, key: Buffer): void {
	const fallbackKeyPath = path.join(storageDir, FALLBACK_KEY_FILENAME);
	fs.writeFileSync(fallbackKeyPath, key);
	try {
		fs.chmodSync(fallbackKeyPath, 0o600);
	} catch {
		// Best-effort; see the matching comment in persist().
	}
}

function readOrCreateFallbackKeyFile(storageDir: string): Buffer {
	const existing = readFallbackKeyFile(storageDir);
	if (existing) {
		return existing;
	}
	const key = crypto.randomBytes(32);
	writeFallbackKeyFile(storageDir, key);
	return key;
}

/**
 * Prefers the OS keychain via SecretStorage; falls back to a file-based key (still random,
 * still file-permission-restricted) when the keychain is slow or unavailable, and remembers that
 * choice in globalState so later activations go straight to the fallback instead of re-paying a
 * multi-second delay on every startup.
 */
async function getOrCreateKey(context: vscode.ExtensionContext, storageDir: string): Promise<Buffer> {
	const alreadyUsingFallback = context.globalState.get<boolean>(USE_FALLBACK_KEY_STORAGE_FLAG, false);

	if (!alreadyUsingFallback) {
		const existing = await withTimeout(context.secrets.get(DB_KEY_SECRET_ID), SECRET_STORAGE_TIMEOUT_MS);
		if (existing !== TIMED_OUT) {
			if (existing) {
				const key = Buffer.from(existing, 'base64');
				// Do not replace a different mirrored key before decrypt() has had a chance to
				// validate the keychain value and try the backup. The backup may be the only
				// surviving key for the current database.
				const backupKey = readFallbackKeyFile(storageDir);
				if (!backupKey || backupKey.equals(key)) {
					writeFallbackKeyFile(storageDir, key);
				}
				return key;
			}
			// If SecretStorage was reset but our mirrored key file survived, reuse that key.
			// Generating a replacement here would overwrite the only copy that can decrypt
			// the existing database.
			const fallbackKey = readFallbackKeyFile(storageDir);
			const key = fallbackKey ?? crypto.randomBytes(32);
			const stored = await withTimeout(context.secrets.store(DB_KEY_SECRET_ID, key.toString('base64')), SECRET_STORAGE_TIMEOUT_MS);
			if (stored !== TIMED_OUT) {
				writeFallbackKeyFile(storageDir, key);
				return key;
			}
			if (fallbackKey) {
				await context.globalState.update(USE_FALLBACK_KEY_STORAGE_FLAG, true);
				return fallbackKey;
			}
		}
		await context.globalState.update(USE_FALLBACK_KEY_STORAGE_FLAG, true);
	}

	return readOrCreateFallbackKeyFile(storageDir);
}

/** AES-256-GCM: random 12-byte IV and 16-byte auth tag are stored alongside the ciphertext. */
function encrypt(data: Buffer): Buffer {
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv('aes-256-gcm', dbKey, iv);
	const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

function decryptWithKey(data: Buffer, key: Buffer): Buffer {
	const iv = data.subarray(0, 12);
	const authTag = data.subarray(12, 28);
	const ciphertext = data.subarray(28);
	const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
	decipher.setAuthTag(authTag);
	return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function tryDecryptWithKey(data: Buffer, key: Buffer): Buffer | undefined {
	try {
		return decryptWithKey(data, key);
	} catch {
		return undefined;
	}
}

/**
 * Decrypts with the active dbKey, but falls back to the locally mirrored backup key before giving
 * up. SecretStorage can report a successful store() without durably persisting it (no
 * libsecret/keyring daemon, as on a bare WSL2 install) — a later activation then "finds" no key,
 * generates a brand new one, and this session's dbKey no longer matches what actually encrypted
 * the file on disk. Without this recovery step that mismatch looked identical to real corruption,
 * and init() would quarantine (i.e. delete) perfectly good data on every such restart.
 */
function decrypt(data: Buffer, context: vscode.ExtensionContext, storageDir: string): Buffer {
	const direct = tryDecryptWithKey(data, dbKey);
	if (direct) {
		return direct;
	}
	const backupKey = readFallbackKeyFile(storageDir);
	if (backupKey && !backupKey.equals(dbKey)) {
		const recovered = tryDecryptWithKey(data, backupKey);
		if (recovered) {
			dbKey = backupKey;
			void context.globalState.update(USE_FALLBACK_KEY_STORAGE_FLAG, true);
			return recovered;
		}
	}
	throw new Error('Decryption failed');
}

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS projects (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL UNIQUE COLLATE NOCASE,
		created_at TEXT NOT NULL,
		archived INTEGER NOT NULL DEFAULT 0
	);
	CREATE TABLE IF NOT EXISTS work_logs (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		project_id INTEGER REFERENCES projects(id),
		category TEXT NOT NULL CHECK (category IN ('project', 'client-support')),
		description TEXT NOT NULL,
		start_time TEXT NOT NULL,
		end_time TEXT,
		duration_seconds INTEGER,
		legacy_duration_seconds INTEGER NOT NULL DEFAULT 0
	);
	CREATE TABLE IF NOT EXISTS work_log_segments (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		work_log_id INTEGER NOT NULL REFERENCES work_logs(id) ON DELETE CASCADE,
		started_at TEXT NOT NULL,
		ended_at TEXT
	);
	CREATE INDEX IF NOT EXISTS idx_work_log_segments_log_time ON work_log_segments(work_log_id, started_at, ended_at);
	CREATE TABLE IF NOT EXISTS active_session_state (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		payload TEXT
	);
	CREATE TABLE IF NOT EXISTS tracking_goals (
		period TEXT PRIMARY KEY CHECK (period IN ('day', 'week', 'month')),
		target_seconds INTEGER NOT NULL CHECK (target_seconds >= 0),
		updated_at TEXT NOT NULL
	);
`;

export class DatabaseDecryptionError extends Error {
	constructor() {
		super('The encrypted database could not be decrypted with the available key. The original file has been preserved.');
		this.name = 'DatabaseDecryptionError';
	}
}

export class DatabaseMigrationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'DatabaseMigrationError';
	}
}

export async function init(context: vscode.ExtensionContext): Promise<void> {
	const storageDir = context.globalStorageUri.fsPath;
	fs.mkdirSync(storageDir, { recursive: true });
	dbFilePath = path.join(storageDir, 'dailydev-tracker.sqlite');
	dbKey = await getOrCreateKey(context, storageDir);

	sql = await initSqlJs({
		locateFile: (file: string) => path.join(__dirname, file)
	});

	const onDisk = fs.existsSync(dbFilePath) ? fs.readFileSync(dbFilePath) : undefined;
	const isLegacyPlaintext = !!onDisk && onDisk.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC);
	let existing: Buffer | undefined;

	// Authentication failure is not proof of corruption: it can mean the OS keychain was
	// reset, the user profile was moved, or a key was lost. Never quarantine or overwrite
	// encrypted bytes unless decryption succeeded and SQLite itself then proves unreadable.
	if (onDisk && !isLegacyPlaintext) {
		try {
			existing = decrypt(onDisk, context, storageDir);
		} catch (error) {
			if (error instanceof Error && error.message === 'Decryption failed') {
				vscode.window.showErrorMessage(
					'DailyDev Tracker could not unlock its encrypted database. Your original data file was preserved. Restore the matching encryption key or a backup before continuing.'
				);
				throw new DatabaseDecryptionError();
			}
			throw error;
		}
	} else if (isLegacyPlaintext) {
		existing = onDisk;
	}

	try {
		db = new sql.Database(existing);
	} catch (error) {
		if (!onDisk || !existing) {
			throw error;
		}
		const quarantinePath = `${dbFilePath}.corrupt-${Date.now()}`;
		fs.copyFileSync(dbFilePath, quarantinePath);
		vscode.window.showErrorMessage(
			`DailyDev Tracker's database could not be read by SQLite. A copy was preserved at ${quarantinePath}; a fresh database will be created.`
		);
		db = new sql.Database();
	}

	if (existing) {
		try {
			const integrity = db.exec('PRAGMA quick_check');
			const status = integrity[0]?.values[0]?.[0];
			if (status !== 'ok') {
				throw new Error(`SQLite integrity check failed: ${String(status ?? 'no result')}`);
			}
		} catch (error) {
			const quarantinePath = `${dbFilePath}.corrupt-${Date.now()}`;
			fs.copyFileSync(dbFilePath, quarantinePath);
			vscode.window.showErrorMessage(
				`DailyDev Tracker detected SQLite corruption. A copy of the original database was preserved at ${quarantinePath}; a fresh database will be created.`
			);
			db = new sql.Database();
		}
	}

	try {
		db.run(SCHEMA);
		migrateSchema();
	} catch (error) {
		// A migration failure is not corruption. Leave the original on-disk file untouched
		// and fail activation so a later fixed version can retry the migration.
		throw new DatabaseMigrationError(error instanceof Error ? error.message : String(error));
	}
	persist();
}

/** Apply additive schema migrations explicitly; do not swallow unrelated SQL errors. */
function migrateSchema(): void {
	const projectColumns = db.exec('PRAGMA table_info(projects)')[0]?.values.map((row) => String(row[1])) ?? [];
	if (!projectColumns.includes('project_category')) {
		db.run("ALTER TABLE projects ADD COLUMN project_category TEXT NOT NULL DEFAULT 'Other'");
	}
	if (!projectColumns.includes('tags_json')) {
		db.run("ALTER TABLE projects ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
	}
	if (!projectColumns.includes('project_description')) {
		db.run("ALTER TABLE projects ADD COLUMN project_description TEXT NOT NULL DEFAULT ''");
	}
	if (!projectColumns.includes('repository_path')) {
		db.run("ALTER TABLE projects ADD COLUMN repository_path TEXT NOT NULL DEFAULT ''");
	}
	const result = db.exec('PRAGMA table_info(work_logs)');
	const columns = result[0]?.values.map((row) => String(row[1])) ?? [];
	if (!columns.includes('completed')) {
		db.run('ALTER TABLE work_logs ADD COLUMN completed INTEGER NOT NULL DEFAULT 0');
	}
	if (!columns.includes('legacy_duration_seconds')) {
		db.run('ALTER TABLE work_logs ADD COLUMN legacy_duration_seconds INTEGER NOT NULL DEFAULT 0');
	}
}

function persist(): void {
	const data = encrypt(Buffer.from(db.export()));
	const tempPath = `${dbFilePath}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
	let fd: number | undefined;

	try {
		// Flush a complete encrypted snapshot before replacing the last known-good database.
		// A crash during the write cannot leave the primary database file truncated.
		fd = fs.openSync(tempPath, 'wx', 0o600);
		fs.writeFileSync(fd, data);
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		fs.renameSync(tempPath, dbFilePath);

		try {
			fs.chmodSync(dbFilePath, 0o600);
		} catch {
			// Encryption at rest remains the primary protection on unsupported filesystems.
		}
	} catch (error) {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* Ignore cleanup errors. */ }
		}
		try { fs.unlinkSync(tempPath); } catch { /* The temp file may not have been created. */ }
		throw error;
	}
}

export type TrackingGoalPeriod = 'day' | 'week' | 'month';

/** Read goal targets from the encrypted local database. */
export function listTrackingGoals(): Record<TrackingGoalPeriod, number> {
	const goals: Record<TrackingGoalPeriod, number> = { day: 0, week: 0, month: 0 };
	const result = db.exec('SELECT period, target_seconds FROM tracking_goals');
	for (const row of result[0]?.values ?? []) {
		const period = String(row[0]) as TrackingGoalPeriod;
		if (period === 'day' || period === 'week' || period === 'month') {
			goals[period] = Math.max(0, Number(row[1]) || 0);
		}
	}
	return goals;
}

/** Save a daily, weekly, or monthly target in the same encrypted database as work logs. */
export function setTrackingGoal(period: TrackingGoalPeriod, targetSeconds: number): void {
	if (period !== 'day' && period !== 'week' && period !== 'month') {
		throw new Error('Unsupported tracking goal period.');
	}
	if (!Number.isSafeInteger(targetSeconds) || targetSeconds < 0) {
		throw new Error('Tracking goal must be a non-negative whole number of seconds.');
	}
	db.run(
		'INSERT INTO tracking_goals (period, target_seconds, updated_at) VALUES (?, ?, ?) ON CONFLICT(period) DO UPDATE SET target_seconds = excluded.target_seconds, updated_at = excluded.updated_at',
		[period, targetSeconds, new Date().toISOString()]
	);
	persist();
}

export function addProject(name: string, category = 'Other', tags: string[] = [], description = '', repositoryPath = ''): Project {
	const createdAt = new Date().toISOString();
	const normalizedTags = normalizeProjectTags(tags);
	const normalizedDescription = description.trim();
	db.run(
		'INSERT INTO projects (name, created_at, archived, project_category, tags_json, project_description, repository_path) VALUES (?, ?, 0, ?, ?, ?, ?)',
		[name, createdAt, category.trim() || 'Other', JSON.stringify(normalizedTags), normalizedDescription, repositoryPath.trim()]
	);
	const id = getLastInsertRowId();
	persist();
	return { id, name, description: normalizedDescription, repositoryPath: repositoryPath.trim(), category: category.trim() || 'Other', tags: normalizedTags, createdAt, archived: false };
}

function normalizeProjectTags(tags: string[]): string[] {
	return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];
}

export function updateProjectDetails(id: number, category: string, tags: string[], description = '', repositoryPath = ''): void {
	db.run('UPDATE projects SET project_category = ?, tags_json = ?, project_description = ?, repository_path = ? WHERE id = ?', [
		category.trim() || 'Other',
		JSON.stringify(normalizeProjectTags(tags)),
		description.trim(),
		repositoryPath.trim(),
		id
	]);
	persist();
}

export function setProjectArchived(id: number, archived: boolean): void {
	db.run('UPDATE projects SET archived = ? WHERE id = ?', [archived ? 1 : 0, id]);
	persist();
}

export function listProjects(includeArchived = false): Project[] {
	const result = db.exec(
		includeArchived
			? 'SELECT id, name, project_description, repository_path, project_category, tags_json, created_at, archived FROM projects ORDER BY name COLLATE NOCASE'
			: 'SELECT id, name, project_description, repository_path, project_category, tags_json, created_at, archived FROM projects WHERE archived = 0 ORDER BY name COLLATE NOCASE'
	);
	if (result.length === 0) {
		return [];
	}
	return result[0].values.map((row) => {
		let tags: string[] = [];
		try {
			const parsed: unknown = JSON.parse(String(row[5] ?? '[]'));
			if (Array.isArray(parsed)) {
				tags = parsed.filter((tag): tag is string => typeof tag === 'string');
			}
		} catch {
			// A malformed optional tag value should not make existing project data unavailable.
		}
		return {
			id: Number(row[0]),
			name: String(row[1]),
			description: String(row[2] ?? ''),
			repositoryPath: String(row[3] ?? ''),
			category: String(row[4] ?? 'Other'),
			tags,
			createdAt: String(row[6]),
			archived: Number(row[7]) === 1
		};
	});
}

export function findProjectByName(name: string): Project | undefined {
	return listProjects(true).find((p) => p.name.toLowerCase() === name.toLowerCase());
}

export function addWorkLog(entry: NewWorkLog): WorkLog {
	let id = 0;
	db.run('BEGIN');
	try {
		db.run(
			'INSERT INTO work_logs (project_id, category, description, start_time, end_time, duration_seconds) VALUES (?, ?, ?, ?, NULL, NULL)',
			[entry.projectId, entry.category, entry.description, entry.startTime]
		);
		id = getLastInsertRowId();
		db.run('INSERT INTO work_log_segments (work_log_id, started_at, ended_at) VALUES (?, ?, NULL)', [id, entry.startTime]);
		db.run('COMMIT');
		persist();
	} catch (error) {
		try { db.run('ROLLBACK'); } catch { /* Ignore rollback errors. */ }
		throw error;
	}
	return {
		id,
		projectId: entry.projectId,
		category: entry.category as WorkCategory,
		description: entry.description,
		startTime: entry.startTime,
		endTime: null,
		durationSeconds: null,
		completed: false
	};
}

function getLastInsertRowId(): number {
	const result = db.exec('SELECT last_insert_rowid()');
	return Number(result[0].values[0][0]);
}

/** Read the durable session journal. `initialized` distinguishes a deliberately cleared session from pre-journal versions. */
export function getPersistedActiveSession(): { initialized: boolean; session?: ActiveSession } {
	const result = db.exec('SELECT payload FROM active_session_state WHERE id = 1');
	if (result.length === 0) {
		return { initialized: false };
	}
	const payload = result[0].values[0][0];
	return payload === null
		? { initialized: true }
		: { initialized: true, session: JSON.parse(String(payload)) as ActiveSession };
}

/** Persist the session journal in the same encrypted database as its work log. */
export function saveActiveSession(session: ActiveSession | undefined): void {
	db.run(
		'INSERT INTO active_session_state (id, payload) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload',
		[session ? JSON.stringify(session) : null]
	);
	persist();
}

export function hasOpenWorkLogSegment(id: number): boolean {
	return db.exec('SELECT 1 FROM work_log_segments WHERE work_log_id = ? AND ended_at IS NULL LIMIT 1', [id]).length > 0;
}

export function getLastWorkLogSegmentEnd(id: number): string | undefined {
	const result = db.exec('SELECT ended_at FROM work_log_segments WHERE work_log_id = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1', [id]);
	return result.length ? String(result[0].values[0][0]) : undefined;
}

export function getOpenWorkLogSegmentStart(id: number): string | undefined {
	const result = db.exec('SELECT started_at FROM work_log_segments WHERE work_log_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', [id]);
	return result.length ? String(result[0].values[0][0]) : undefined;
}

/** Total known gaps between active segments; no pause timestamps are fabricated for legacy rows. */
export function getWorkLogPauseDuration(id: number): number {
	const result = db.exec('SELECT started_at, ended_at FROM work_log_segments WHERE work_log_id = ? ORDER BY started_at ASC', [id]);
	const rows = result[0]?.values ?? [];
	let pausedMs = 0;
	let previousEnd: number | undefined;
	for (const row of rows) {
		const start = new Date(String(row[0])).getTime();
		if (previousEnd !== undefined && start > previousEnd) {
			pausedMs += start - previousEnd;
		}
		if (row[1] !== null) {
			previousEnd = new Date(String(row[1])).getTime();
		} else {
			previousEnd = undefined;
		}
	}
	return pausedMs;
}

export function listOpenWorkLogs(): WorkLogWithProjectName[] {
	const result = db.exec(
		`SELECT w.id, w.project_id, w.category, w.description, w.start_time, w.end_time, w.duration_seconds, w.completed,
				COALESCE(p.name, 'Client Support') AS project_name
		 FROM work_logs w LEFT JOIN projects p ON p.id = w.project_id
		 WHERE w.end_time IS NULL ORDER BY w.start_time DESC`
	);
	return (result[0]?.values ?? []).map((row) => ({
		...rowToWorkLog(row.slice(0, 8)),
		projectName: String(row[8])
	}));
}

function rowToWorkLog(row: (string | number | Uint8Array | null)[]): WorkLog {
	return {
		id: Number(row[0]),
		projectId: row[1] === null ? null : Number(row[1]),
		category: row[2] as WorkCategory,
		description: String(row[3]),
		startTime: String(row[4]),
		endTime: row[5] === null ? null : String(row[5]),
		durationSeconds: row[6] === null ? null : Number(row[6]),
		completed: Number(row[7]) === 1
	};
}

const WORK_LOG_COLUMNS = 'id, project_id, category, description, start_time, end_time, duration_seconds, completed';

export function getWorkLog(id: number): WorkLog | undefined {
	const result = db.exec(`SELECT ${WORK_LOG_COLUMNS} FROM work_logs WHERE id = ?`, [id]);
	if (result.length === 0) {
		return undefined;
	}
	return rowToWorkLog(result[0].values[0]);
}

export function finishWorkLog(id: number, endTime: string, durationSeconds: number): void {
	db.run('BEGIN');
	try {
		db.run('UPDATE work_logs SET end_time = ?, duration_seconds = ? WHERE id = ?', [endTime, durationSeconds, id]);
		db.run('UPDATE work_log_segments SET ended_at = ? WHERE work_log_id = ? AND ended_at IS NULL', [endTime, id]);
		db.run('COMMIT');
		persist();
	} catch (error) {
		try { db.run('ROLLBACK'); } catch { /* Ignore rollback errors. */ }
		throw error;
	}
}

/** Close the current active interval when a task is paused. */
export function pauseWorkLogSegment(id: number, pausedAt: string): void {
	db.run('UPDATE work_log_segments SET ended_at = ? WHERE work_log_id = ? AND ended_at IS NULL', [pausedAt, id]);
	persist();
}

/** Begin a new active interval after a pause or a resume of a finished entry. */
export function resumeWorkLogSegment(id: number, resumedAt: string): void {
	db.run('INSERT INTO work_log_segments (work_log_id, started_at, ended_at) VALUES (?, ?, NULL)', [id, resumedAt]);
	persist();
}

/**
 * Marks a finished work log as fully done: it stops showing up as resumable, both for the
 * dashboard's per-entry Resume link and for the Start Task auto-resume match.
 */
export function completeWorkLog(id: number): void {
	db.run('UPDATE work_logs SET completed = 1 WHERE id = ?', [id]);
	persist();
}

/** Clears end_time/duration/completed on an already-finished row so a resumed stint can be merged back into it on stop. */
export function reopenWorkLog(id: number, resumedAt?: string): void {
	const result = db.exec(
		'SELECT duration_seconds, legacy_duration_seconds, (SELECT COUNT(*) FROM work_log_segments WHERE work_log_id = work_logs.id) FROM work_logs WHERE id = ?',
		[id]
	);
	if (result.length === 0) {
		throw new Error(`Work log ${id} not found`);
	}
	const row = result[0].values[0];
	const hasSegments = Number(row[2]) > 0;
	const legacyDuration = hasSegments ? Number(row[1] ?? 0) : Number(row[0] ?? 0);
	db.run('BEGIN');
	try {
		db.run(
			'UPDATE work_logs SET end_time = NULL, duration_seconds = NULL, legacy_duration_seconds = ?, completed = 0 WHERE id = ?',
			[legacyDuration, id]
		);
		if (resumedAt) {
			db.run('INSERT INTO work_log_segments (work_log_id, started_at, ended_at) VALUES (?, ?, NULL)', [id, resumedAt]);
		}
		db.run('COMMIT');
		persist();
	} catch (error) {
		try { db.run('ROLLBACK'); } catch { /* Ignore rollback errors. */ }
		throw error;
	}
}

/**
 * The most recent finished-but-not-completed entry for this exact project/category/description,
 * if any — used by Start Task to continue a repeated task instead of logging a duplicate row.
 */
export function findResumableWorkLog(projectId: number | null, category: WorkCategory, description: string): WorkLog | undefined {
	const result = db.exec(
		`SELECT ${WORK_LOG_COLUMNS} FROM work_logs
		 WHERE project_id IS ? AND category = ? AND description = ? COLLATE NOCASE
			 AND end_time IS NOT NULL AND completed = 0
		 ORDER BY start_time DESC
		 LIMIT 1`,
		[projectId, category, description]
	);
	if (result.length === 0) {
		return undefined;
	}
	return rowToWorkLog(result[0].values[0]);
}

export function listFinishedWorkLogs(limit: number): WorkLogWithProjectName[] {
	const result = db.exec(
		`SELECT w.id, w.project_id, w.category, w.description, w.start_time, w.end_time, w.duration_seconds, w.completed,
				COALESCE(p.name, 'Client Support') AS project_name
		 FROM work_logs w
		 LEFT JOIN projects p ON p.id = w.project_id
		 WHERE w.end_time IS NOT NULL
		 ORDER BY w.start_time DESC
		 LIMIT ?`,
		[limit]
	);
	if (result.length === 0) {
		return [];
	}
	return result[0].values.map((row) => ({
		...rowToWorkLog(row.slice(0, 8)),
		projectName: String(row[8])
	}));
}

export function updateWorkLogDuration(id: number, durationSeconds: number): WorkLog {
	const log = getWorkLog(id);
	if (!log) {
		throw new Error(`Work log ${id} not found`);
	}
	const endTime = new Date(new Date(log.startTime).getTime() + durationSeconds * 1000).toISOString();
	db.run('BEGIN');
	try {
		db.run('DELETE FROM work_log_segments WHERE work_log_id = ?', [id]);
		db.run('UPDATE work_logs SET end_time = ?, duration_seconds = ?, legacy_duration_seconds = ? WHERE id = ?', [endTime, durationSeconds, durationSeconds, id]);
		db.run('COMMIT');
		persist();
	} catch (error) {
		try { db.run('ROLLBACK'); } catch { /* Ignore rollback errors. */ }
		throw error;
	}
	return { ...log, endTime, durationSeconds };
}

export function updateWorkLogDescription(id: number, description: string): WorkLog {
	const log = getWorkLog(id);
	if (!log) {
		throw new Error(`Work log ${id} not found`);
	}
	db.run('UPDATE work_logs SET description = ? WHERE id = ?', [description, id]);
	persist();
	return { ...log, description };
}

export function listFinishedWorkLogsBetween(startIso: string, endIso: string): WorkLogWithProjectName[] {
	const startMs = new Date(startIso).getTime();
	const endMs = new Date(endIso).getTime();
	const result = db.exec(
		`SELECT w.id, w.project_id, w.category, w.description, w.start_time, w.end_time, w.duration_seconds, w.completed,
				COALESCE(p.name, 'Client Support') AS project_name, w.legacy_duration_seconds
		 FROM work_logs w
		 LEFT JOIN projects p ON p.id = w.project_id
		 WHERE w.end_time IS NOT NULL AND w.start_time < ? AND w.end_time > ?
		 ORDER BY w.start_time ASC`,
		[endIso, startIso]
	);
	if (result.length === 0) {
		return [];
	}

	const entries: WorkLogWithProjectName[] = [];
	for (const row of result[0].values) {
		const log = rowToWorkLog(row.slice(0, 8));
		const segments = db.exec(
			' SELECT started_at, ended_at FROM work_log_segments WHERE work_log_id = ? AND ended_at IS NOT NULL AND started_at < ? AND ended_at > ?',
			[log.id, endIso, startIso]
		);
		let trackedMs = 0;
		for (const segment of segments[0]?.values ?? []) {
			const segmentStart = new Date(String(segment[0])).getTime();
			const segmentEnd = new Date(String(segment[1])).getTime();
			trackedMs += Math.max(0, Math.min(segmentEnd, endMs) - Math.max(segmentStart, startMs));
		}

		const hasAnySegments = db.exec('SELECT 1 FROM work_log_segments WHERE work_log_id = ? LIMIT 1', [log.id]).length > 0;
		const startsOnThisDay = log.startTime >= startIso && log.startTime < endIso;
		if (hasAnySegments && startsOnThisDay) {
			trackedMs += Number(row[9] ?? 0) * 1000;
		}
		if (!hasAnySegments && startsOnThisDay) {
			// Legacy entries have no pause timestamps. Keep their full recorded duration on
			// their original start date; do not invent a cross-midnight split.
			trackedMs = (log.durationSeconds ?? 0) * 1000;
		}
		if (trackedMs <= 0) {
			continue;
		}
		entries.push({
			...log,
			durationSeconds: Math.round(trackedMs / 1000),
			projectName: String(row[8])
		});
	}
	return entries;
}


/**
 * Aggregate actual tracked intervals by IST calendar day for dashboard analytics.
 * Paused time is excluded; legacy rows without segment history remain on their start date.
 */
export function listDailyTrackedTimeBetween(startIso: string, endIso: string, projectName = '', projectCategory = ''): Array<{ date: string; durationSeconds: number }> {
	const startMs = new Date(startIso).getTime();
	const endMs = new Date(endIso).getTime();
	const logs = db.exec(
		`SELECT w.id, w.start_time, w.duration_seconds, w.legacy_duration_seconds,
				COALESCE(p.name, 'Client Support') AS project_name,
				COALESCE(p.project_category, 'Client Support') AS project_category
		 FROM work_logs w
		 LEFT JOIN projects p ON p.id = w.project_id
		 WHERE w.end_time IS NOT NULL AND w.start_time < ? AND w.end_time > ?
			AND (? = '' OR COALESCE(p.name, 'Client Support') = ?)
			AND (? = '' OR COALESCE(p.project_category, 'Client Support') = ?)
		 ORDER BY w.start_time ASC`,
		[endIso, startIso, projectName, projectName, projectCategory, projectCategory]
	);
	const totalsMs = new Map<string, number>();
	for (const row of logs[0]?.values ?? []) {
		const id = Number(row[0]);
		const startTime = new Date(String(row[1])).getTime();
		const durationSeconds = Number(row[2] ?? 0);
		const legacyDurationSeconds = Number(row[3] ?? 0);
		const segments = db.exec(
			'SELECT started_at, ended_at FROM work_log_segments WHERE work_log_id = ? AND ended_at IS NOT NULL',
			[id]
		);
		if (!segments.length || segments[0].values.length === 0) {
			if (startTime >= startMs && startTime < endMs) {
				const istDate = new Date(startTime + (5 * 60 + 30) * 60 * 1000).toISOString().slice(0, 10);
				totalsMs.set(istDate, (totalsMs.get(istDate) ?? 0) + durationSeconds * 1000);
			}
			continue;
		}
		for (const segment of segments[0].values) {
			const segmentStart = Math.max(new Date(String(segment[0])).getTime(), startMs);
			const segmentEnd = Math.min(new Date(String(segment[1])).getTime(), endMs);
			if (segmentEnd > segmentStart) {
				addIntervalToIstDailyTotals(totalsMs, segmentStart, segmentEnd);
			}
		}
		if (legacyDurationSeconds > 0 && startTime >= startMs && startTime < endMs) {
			const istDate = new Date(startTime + (5 * 60 + 30) * 60 * 1000).toISOString().slice(0, 10);
			totalsMs.set(istDate, (totalsMs.get(istDate) ?? 0) + legacyDurationSeconds * 1000);
		}
	}
	return [...totalsMs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, milliseconds]) => ({
		date,
		durationSeconds: Math.round(milliseconds / 1000)
	}));
}

export function listRecentDescriptions(projectId: number | null, limit: number): string[] {
	const result = db.exec(
		`SELECT description, MAX(start_time) AS last_used
		 FROM work_logs
		 WHERE project_id IS ?
		 GROUP BY description
		 ORDER BY last_used DESC
		 LIMIT ?`,
		[projectId, limit]
	);
	if (result.length === 0) {
		return [];
	}
	return result[0].values.map((row) => String(row[0]));
}

export function addFinishedWorkLog(entry: {
	projectId: number | null;
	category: WorkCategory;
	description: string;
	startTime: string;
	endTime: string;
	durationSeconds: number;
}): WorkLog {
	let id = 0;
	db.run('BEGIN');
	try {
		db.run(
			'INSERT INTO work_logs (project_id, category, description, start_time, end_time, duration_seconds, legacy_duration_seconds) VALUES (?, ?, ?, ?, ?, ?, 0)',
			[entry.projectId, entry.category, entry.description, entry.startTime, entry.endTime, entry.durationSeconds]
		);
		id = getLastInsertRowId();
		db.run('INSERT INTO work_log_segments (work_log_id, started_at, ended_at) VALUES (?, ?, ?)', [id, entry.startTime, entry.endTime]);
		db.run('COMMIT');
		persist();
	} catch (error) {
		try { db.run('ROLLBACK'); } catch { /* Ignore rollback errors. */ }
		throw error;
	}
	return {
		id,
		projectId: entry.projectId,
		category: entry.category,
		description: entry.description,
		startTime: entry.startTime,
		endTime: entry.endTime,
		durationSeconds: entry.durationSeconds,
		completed: false
	};
}
