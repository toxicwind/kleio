// helper/crud-store.ts — Kleio CRUD store (SQLite via bun:sqlite).
//
// Full CRUD for the four first-class record types:
//   findings (anomaly records), notes (session annotations), patterns
//   (custom regex detectors), reports (generated audit reports).
//
// Runtime state, not source: default ./kleio-crud.db (gitignored). Set
// KLEIO_CRUD_DB to override (tests use :memory: or a temp file).
//
// scanSessions() ingests the session registry into findings: phantom-todo
// sessions, anomaly-score sessions, and every enabled custom regex matched
// against a text projection of the session (title/intent/pattern descriptions).
// Ingest is idempotent on (session_file, pattern_id).

import { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import { mkdirSync } from "node:fs";

export type CrudTable = "findings" | "notes" | "patterns" | "reports";
export type ReviewStatus = "open" | "acknowledged" | "resolved";
export type Severity = "low" | "medium" | "high" | "critical";

export interface Finding {
	id: number;
	session_file: string;
	source: string;
	pattern_id: string;
	severity: Severity;
	title: string;
	snippet: string;
	status: ReviewStatus;
	created_at: string;
	updated_at: string;
}

export interface Note {
	id: number;
	session_file: string;
	body: string;
	author: string;
	created_at: string;
	updated_at: string;
}

export interface PatternRule {
	id: number;
	name: string;
	description: string;
	severity: Severity;
	regex: string;
	enabled: number;
	created_at: string;
	updated_at: string;
}

export interface Report {
	id: number;
	title: string;
	body: string;
	created_at: string;
	updated_at: string;
}

export type CrudRecord = Finding | Note | PatternRule | Report;

const DEFAULT_DB = join(import.meta.dir, "..", "kleio-crud.db");
const SEVERITIES: Severity[] = ["low", "medium", "high", "critical"];
const STATUSES: ReviewStatus[] = ["open", "acknowledged", "resolved"];
const TABLES: CrudTable[] = ["findings", "notes", "patterns", "reports"];

let _db: Database | null = null;

function nowIso(): string {
	return new Date().toISOString();
}

function database(): Database {
	if (_db) return _db;
	const path = process.env.KLEIO_CRUD_DB ?? DEFAULT_DB;
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
	_db = new Database(path, { create: true });
	_db.exec("PRAGMA journal_mode = WAL;");
	_db.exec(`
		CREATE TABLE IF NOT EXISTS findings (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			source TEXT NOT NULL DEFAULT 'manual',
			pattern_id TEXT NOT NULL,
			severity TEXT NOT NULL DEFAULT 'medium',
			title TEXT NOT NULL,
			snippet TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT 'open',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS findings_session_pattern ON findings(session_file, pattern_id);
		CREATE INDEX IF NOT EXISTS findings_status ON findings(status);

		CREATE TABLE IF NOT EXISTS notes (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			body TEXT NOT NULL,
			author TEXT NOT NULL DEFAULT 'kleio',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS notes_session ON notes(session_file);

		CREATE TABLE IF NOT EXISTS patterns (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL UNIQUE,
			description TEXT NOT NULL DEFAULT '',
			severity TEXT NOT NULL DEFAULT 'medium',
			regex TEXT NOT NULL,
			enabled INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS reports (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			title TEXT NOT NULL,
			body TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
	`);
	return _db;
}

function assertSeverity(v: unknown): Severity {
	const s = String(v ?? "medium");
	if (!SEVERITIES.includes(s as Severity)) throw new Error(`bad severity: ${s}`);
	return s as Severity;
}

function assertStatus(v: unknown): ReviewStatus {
	const s = String(v ?? "open");
	if (!STATUSES.includes(s as ReviewStatus)) throw new Error(`bad status: ${s}`);
	return s as ReviewStatus;
}

function requireString(v: unknown, field: string): string {
	const s = String(v ?? "");
	if (!s.trim()) throw new Error(`${field} must not be empty`);
	return s;
}

// ── list / get ─────────────────────────────────────────────────────────────

export interface ListOptions {
	status?: string;
	session_file?: string;
	enabled?: number;
	limit?: number;
}

export function listRecords(table: CrudTable, opts: ListOptions = {}): CrudRecord[] {
	const db = database();
	const limit = Math.max(1, Math.min(Number(opts.limit ?? 200), 1000));
	if (table === "findings") {
		const where: string[] = [];
		const args: unknown[] = [];
		if (opts.status) { where.push("status = ?"); args.push(opts.status); }
		if (opts.session_file) { where.push("session_file = ?"); args.push(opts.session_file); }
		const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
		return db.query(`SELECT * FROM findings ${w} ORDER BY id DESC LIMIT ?`).all(...args, limit) as Finding[];
	}
	if (table === "notes") {
		const where: string[] = [];
		const args: unknown[] = [];
		if (opts.session_file) { where.push("session_file = ?"); args.push(opts.session_file); }
		const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
		return db.query(`SELECT * FROM notes ${w} ORDER BY id DESC LIMIT ?`).all(...args, limit) as Note[];
	}
	if (table === "patterns") {
		const where: string[] = [];
		const args: unknown[] = [];
		if (opts.enabled !== undefined) { where.push("enabled = ?"); args.push(opts.enabled); }
		const w = where.length ? `WHERE ${where.join(" AND ")}` : "";
		return db.query(`SELECT * FROM patterns ${w} ORDER BY id DESC LIMIT ?`).all(...args, limit) as PatternRule[];
	}
	return db.query("SELECT * FROM reports ORDER BY id DESC LIMIT ?").all(limit) as Report[];
}

export function getRecord(table: CrudTable, id: number): CrudRecord | null {
	const db = database();
	const row = db.query(`SELECT * FROM ${table} WHERE id = ?`).get(id);
	return (row as CrudRecord | undefined) ?? null;
}

// ── create ─────────────────────────────────────────────────────────────────

export interface FindingInput {
	session_file: string;
	pattern_id: string;
	title: string;
	severity?: Severity;
	snippet?: string;
	status?: ReviewStatus;
	source?: string;
}

export interface NoteInput {
	session_file: string;
	body: string;
	author?: string;
}

export interface PatternInput {
	name: string;
	regex: string;
	description?: string;
	severity?: Severity;
	enabled?: number;
}

export interface ReportInput {
	title: string;
	body: string;
}

export function createRecord(table: CrudTable, input: Record<string, unknown>): CrudRecord {
	const db = database();
	const ts = nowIso();
	if (table === "findings") {
		const row: FindingInput = {
			session_file: requireString(input.session_file, "session_file"),
			pattern_id: requireString(input.pattern_id, "pattern_id"),
			title: requireString(input.title, "title"),
			severity: assertSeverity(input.severity ?? "medium"),
			snippet: String(input.snippet ?? ""),
			status: assertStatus(input.status ?? "open"),
			source: String(input.source ?? "manual"),
		};
		const res = db.query(
			`INSERT INTO findings (session_file, source, pattern_id, severity, title, snippet, status, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(row.session_file, row.source, row.pattern_id, row.severity, row.title, row.snippet, row.status, ts, ts);
		return getRecord("findings", Number(res.lastInsertRowid)) as Finding;
	}
	if (table === "notes") {
		const row: NoteInput = {
			session_file: requireString(input.session_file, "session_file"),
			body: requireString(input.body, "body"),
			author: String(input.author ?? "kleio"),
		};
		const res = db.query(
			`INSERT INTO notes (session_file, body, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
		).run(row.session_file, row.body, row.author, ts, ts);
		return getRecord("notes", Number(res.lastInsertRowid)) as Note;
	}
	if (table === "patterns") {
		const row: PatternInput = {
			name: requireString(input.name, "name"),
			regex: requireString(input.regex, "regex"),
			description: String(input.description ?? ""),
			severity: assertSeverity(input.severity ?? "medium"),
			enabled: input.enabled === 0 ? 0 : 1,
		};
		try { new RegExp(row.regex); } catch (e) { throw new Error(`bad regex: ${(e as Error).message}`); }
		const res = db.query(
			`INSERT INTO patterns (name, description, severity, regex, enabled, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(row.name, row.description, row.severity, row.regex, row.enabled, ts, ts);
		return getRecord("patterns", Number(res.lastInsertRowid)) as PatternRule;
	}
	const title = requireString(input.title, "title");
	const body = requireString(input.body, "body");
	const res = db.query("INSERT INTO reports (title, body, created_at, updated_at) VALUES (?, ?, ?, ?)").run(title, body, ts, ts);
	return getRecord("reports", Number(res.lastInsertRowid)) as Report;
}

// ── update / delete ────────────────────────────────────────────────────────

const PATCH_FIELDS: Record<CrudTable, string[]> = {
	findings: ["status", "severity", "title", "snippet"],
	notes: ["body", "author"],
	patterns: ["description", "severity", "regex", "enabled"],
	reports: ["title", "body"],
};

export function updateRecord(table: CrudTable, id: number, patch: Record<string, unknown>): CrudRecord | null {
	const db = database();
	const fields = PATCH_FIELDS[table];
	const sets: string[] = [];
	const args: unknown[] = [];
	for (const f of fields) {
		if (!(f in patch)) continue;
		if (f === "status") patch[f] = assertStatus(patch[f]);
		if (f === "severity") patch[f] = assertSeverity(patch[f]);
		if (f === "enabled") patch[f] = patch[f] ? 1 : 0;
		if (f === "regex") {
			const re = String(patch[f]);
			try { new RegExp(re); } catch (e) { throw new Error(`bad regex: ${(e as Error).message}`); }
			patch[f] = re;
		}
		if (f === "session_file" || f === "body" || f === "title" || f === "name") {
			patch[f] = requireString(patch[f], f);
		}
		sets.push(`${f} = ?`);
		args.push(patch[f]);
	}
	if (!sets.length) return getRecord(table, id);
	sets.push("updated_at = ?");
	args.push(nowIso());
	args.push(id);
	const res = db.query(`UPDATE ${table} SET ${sets.join(", ")} WHERE id = ?`).run(...args);
	if (res.changes === 0) return getRecord(table, id);
	return getRecord(table, id);
}

export function deleteRecord(table: CrudTable, id: number): boolean {
	const db = database();
	const res = db.query(`DELETE FROM ${table} WHERE id = ?`).run(id);
	return res.changes > 0;
}

// ── pattern upsert (by unique name) ────────────────────────────────────────

export function upsertPattern(input: PatternInput): PatternRule {
	const name = requireString(input.name, "name");
	const regex = requireString(input.regex, "regex");
	try { new RegExp(regex); } catch (e) { throw new Error(`bad regex: ${(e as Error).message}`); }
	const db = database();
	const ts = nowIso();
	const existing = db.query("SELECT * FROM patterns WHERE name = ?").get(name) as PatternRule | undefined;
	if (existing) {
		const res = db.query(
			`UPDATE patterns SET description = ?, severity = ?, regex = ?, enabled = ?, updated_at = ? WHERE id = ?`,
		).run(
			String(input.description ?? existing.description),
			assertSeverity(input.severity ?? existing.severity),
			regex,
			input.enabled === 0 ? 0 : 1,
			ts,
			existing.id,
		);
		if (res.changes === 0) return existing;
		return getRecord("patterns", existing.id) as PatternRule;
	}
	const res = db.query(
		`INSERT INTO patterns (name, description, severity, regex, enabled, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
	).run(name, String(input.description ?? ""), assertSeverity(input.severity ?? "medium"), regex,
		input.enabled === 0 ? 0 : 1, ts, ts);
	return getRecord("patterns", Number(res.lastInsertRowid)) as PatternRule;
}

// ── scan ingest ────────────────────────────────────────────────────────────

export interface ScanResult {
	scanned: number;
	created: number;
	duplicates: number;
	errors: string[];
}

export function scanSessions(
	sessions: Array<{ file: string; source?: string; title?: string; intent?: string; model?: string; cwd?: string; completed?: boolean; events?: number; anomalyScore?: number; phantomTodoCount?: number; patterns?: Array<{ name: string; description?: string }>; plan?: unknown }>,
	opts: { minAnomaly?: number; limit?: number } = {},
): ScanResult {
	const db = database();
	const minAnomaly = Number(opts.minAnomaly ?? 0.5);
	const limit = Math.max(1, Math.min(Number(opts.limit ?? 500), 2000));
	const insert = db.query(
		`INSERT INTO findings (session_file, source, pattern_id, severity, title, snippet, status, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)
		 ON CONFLICT(session_file, pattern_id) DO NOTHING`,
	);
	const rules = listRecords("patterns", { enabled: 1, limit: 500 }) as PatternRule[];
	let created = 0;
	let duplicates = 0;
	const errors: string[] = [];
	for (const s of sessions.slice(0, limit)) {
		const text = [s.title, s.intent, ...(s.patterns ?? []).map((p) => `${p.name}: ${p.description ?? ""}`), s.cwd ?? ""]
			.filter(Boolean)
			.join(" \n ");
		const candidates: Array<{ pattern_id: string; severity: Severity; title: string; snippet: string }> = [];
		if ((s.phantomTodoCount ?? 0) > 0) {
			candidates.push({
				pattern_id: "todo-phantom-completion",
				severity: "high",
				title: `Phantom todo completions in ${s.title || s.file}`,
				snippet: `${s.phantomTodoCount} phantom todo(s)`,
			});
		}
		if ((s.anomalyScore ?? 0) >= minAnomaly) {
			candidates.push({
				pattern_id: "anomaly-score",
				severity: "medium",
				title: `Anomaly score ${s.anomalyScore} in ${s.title || s.file}`,
				snippet: `score=${s.anomalyScore}`,
			});
		}
		for (const r of rules) {
			try {
				if (new RegExp(r.regex).test(text)) {
					candidates.push({
						pattern_id: r.name,
						severity: r.severity,
						title: `Custom pattern "${r.name}" in ${s.title || s.file}`,
						snippet: text.slice(0, 300),
					});
				}
			} catch (e) {
				errors.push(`${r.name}: ${(e as Error).message}`);
			}
		}
		const ts = nowIso();
		for (const c of candidates) {
			const res = insert.run(s.file, s.source ?? "manual", c.pattern_id, c.severity, c.title, c.snippet, ts, ts);
			if (res.changes > 0) created++;
			else duplicates++;
		}
	}
	return { scanned: Math.min(sessions.length, limit), created, duplicates, errors };
}

// ── misc ───────────────────────────────────────────────────────────────────

export function crudStats(): Record<string, number> {
	const db = database();
	const out: Record<string, number> = {};
	for (const t of TABLES) out[t] = Number(db.query(`SELECT COUNT(*) n FROM ${t}`).get().n);
	return out;
}

export function resetCrud(): void {
	const db = database();
	for (const t of TABLES) db.query(`DELETE FROM ${t}`).run();
}

export function closeCrud(): void {
	if (_db) {
		_db.close();
		_db = null;
	}
}