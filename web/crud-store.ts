// web/crud-store.ts — kleio-crud store: SQLite over session notes/findings/
// annotations, plus the streaming-truth reader over opencode.db.
// osint-meta recon lane (ses_d7adef3f6ffe6n8g0cyhT5jO2q), 2026-12-17.
// Additive: no existing kleio file imports this.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

export const CRUD_DB =
	process.env.KLEIO_CRUD_DB ??
	join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".local", "share", "kleio-crud", "crud.db");

export interface Note {
	id: string;
	session: string;
	kind: string;
	body: string;
	tags: string;
	created_at: string;
	updated_at: string;
}

export function openCrud(dbPath: string = CRUD_DB): Database {
	const dir = dirname(dbPath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const db = new Database(dbPath);
	db.run(
		`CREATE TABLE IF NOT EXISTS notes (
			id TEXT PRIMARY KEY,
			session TEXT NOT NULL DEFAULT '',
			kind TEXT NOT NULL DEFAULT 'note',
			body TEXT NOT NULL DEFAULT '',
			tags TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		)`,
	);
	db.run(`CREATE INDEX IF NOT EXISTS notes_session ON notes(session)`);
	return db;
}

export function noteCreate(
	db: Database,
	n: { session?: string; kind?: string; body: string; tags?: string },
): Note {
	const id = `note_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO notes (id, session, kind, body, tags, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
		[id, n.session ?? "", n.kind ?? "note", n.body, n.tags ?? "", now, now],
	);
	return noteGet(db, id)!;
}

export function noteGet(db: Database, id: string): Note | null {
	const row = db.query(`SELECT * FROM notes WHERE id = ?`).get(id) as Note | undefined;
	return row ?? null;
}

export function noteList(
	db: Database,
	f: { session?: string; kind?: string; q?: string; limit?: number } = {},
): Note[] {
	const where: string[] = [];
	const args: unknown[] = [];
	if (f.session) {
		where.push(`session LIKE ?`);
		args.push(`%${f.session}%`);
	}
	if (f.kind) {
		where.push(`kind = ?`);
		args.push(f.kind);
	}
	if (f.q) {
		where.push(`body LIKE ?`);
		args.push(`%${f.q}%`);
	}
	const lim = Math.min(f.limit ?? 100, 500);
	const sql = `SELECT * FROM notes ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at DESC LIMIT ${lim}`;
	return db.query(sql).all(...(args as never[])) as Note[];
}

export function noteUpdate(
	db: Database,
	id: string,
	patch: { session?: string; kind?: string; body?: string; tags?: string },
): Note | null {
	const cur = noteGet(db, id);
	if (!cur) return null;
	const next = {
		session: patch.session ?? cur.session,
		kind: patch.kind ?? cur.kind,
		body: patch.body ?? cur.body,
		tags: patch.tags ?? cur.tags,
	};
	db.run(
		`UPDATE notes SET session = ?, kind = ?, body = ?, tags = ?, updated_at = ? WHERE id = ?`,
		[next.session, next.kind, next.body, next.tags, new Date().toISOString(), id],
	);
	return noteGet(db, id);
}

export function noteDelete(db: Database, id: string): boolean {
	const r = db.run(`DELETE FROM notes WHERE id = ?`, [id]);
	return Number(r.changes) > 0;
}

// ---------------------------------------------------------------------------
// Streaming truth over an opencode.db: per-assistant-row HTTP streaming deltas.
// The DB is the only surface that can verify actual streaming calls; this
// reader is read-only and never writes to the source db.
// ---------------------------------------------------------------------------

export interface StreamRow {
	seq: number;
	model: string;
	created: number;
	firstToken: number;
	streamed: number;
	completed: number;
	ttft_ms: number;
	stream_ms: number;
	total_ms: number;
}

export interface StreamTruth {
	db: string;
	session: string;
	models: Record<string, number>;
	rows: StreamRow[];
	agg: {
		n: number;
		ttft_mean_ms: number;
		ttft_max_ms: number;
		stream_mean_ms: number;
		total_mean_ms: number;
	};
}

export function streamTruth(dbPath: string, substr: string): StreamTruth {
	const db = new Database(dbPath, { readonly: true });
	try {
		const sess = db
			.query(`SELECT id FROM session_v2 WHERE id LIKE '%' || ? || '%' LIMIT 1`)
			.get(substr) as { id: string } | undefined;
		if (!sess) return { db: dbPath, session: substr, models: {}, rows: [], agg: { n: 0, ttft_mean_ms: 0, ttft_max_ms: 0, stream_mean_ms: 0, total_mean_ms: 0 } };
		const rows = db
			.query(`SELECT seq, data FROM session_message WHERE session_id = ? ORDER BY seq`)
			.all(sess.id) as Array<{ seq: number; data: string }>;
		const models: Record<string, number> = {};
		const out: StreamRow[] = [];
		for (const r of rows) {
			let d: Record<string, unknown>;
			try {
				d = JSON.parse(r.data);
			} catch {
				continue;
			}
			if (d.type !== "assistant" && (d as { type?: string }).type !== undefined) {
				// session_message.type column is authoritative; data.type may differ.
			}
			const t = (d.time ?? {}) as Record<string, number>;
			const m = (d.model ?? {}) as Record<string, unknown>;
			const model = typeof m.id === "string" ? m.id : "?";
			models[model] = (models[model] ?? 0) + 1;
			const created = Number(t.created ?? 0);
			const firstToken = Number(t.firstToken ?? created);
			const streamed = Number(t.streamed ?? firstToken);
			const completed = Number(t.completed ?? streamed);
			out.push({
				seq: r.seq,
				model,
				created,
				firstToken,
				streamed,
				completed,
				ttft_ms: firstToken - created,
				stream_ms: streamed - firstToken,
				total_ms: completed - created,
			});
		}
		const streaming = out.filter((r) => r.total_ms > 0);
		const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);
		return {
			db: dbPath,
			session: sess.id,
			models,
			rows: out,
			agg: {
				n: streaming.length,
				ttft_mean_ms: mean(streaming.map((r) => r.ttft_ms)),
				ttft_max_ms: streaming.reduce((a, r) => Math.max(a, r.ttft_ms), 0),
				stream_mean_ms: mean(streaming.map((r) => r.stream_ms)),
				total_mean_ms: mean(streaming.map((r) => r.total_ms)),
			},
		};
	} finally {
		db.close();
	}
}