// providers/kiloStream.ts — kilo live DB + HTTP stream truth reader.
// Built 2026-12-15 from operator directive (db is lame/slow; trust HTTP
// streaming over chat): reads the SAME kilo.db the historian indexes,
// timed, plus the local :4096 HTTP surface (unauth timing + optional
// authed depth when KILO_SERVER_PASSWORD is present in env). Read-only:
// sqlite readonly open, GET-only HTTP. No writes, no PEB scraping —
// the write/DM path stays in squawk (chat.py dm) + kilo-dm fallback.
//
//   dbProfile()    table row counts + timed aggregate scans (event churn)
//   streamEvents() recent event-type census with per-query timings
//   httpTiming()   GET /global/health + /session timing (auth-aware)

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { expandHome, readProviderSchema } from "./schema";

export interface TimedQuery {
	label: string;
	ms: number;
	rows: number;
	note?: string;
}

function kiloDbPath(): string {
	try {
		const schema = readProviderSchema("kilo");
		return expandHome(schema.source.db) ?? "";
	} catch {
		return expandHome("~/.local/share/kilo/kilo.db") ?? "";
	}
}

export async function dbProfile(dbPath?: string): Promise<{
	db: string;
	exists: boolean;
	sizeBytes: number;
	tables: Array<{ name: string; rows: number }>;
	timed: TimedQuery[];
	eventTypes: Array<{ type: string; rows: number }>;
	largestSessions: Array<{ sessionId: string; messages: number }>;
}> {
	const src = dbPath ?? kiloDbPath();
	const exists = existsSync(src);
	if (!exists) {
		return { db: src, exists, sizeBytes: 0, tables: [], timed: [], eventTypes: [], largestSessions: [] };
	}
	const sizeBytes = Bun.file(src).size;
	const db = new Database(src, { readonly: true });
	const timed: TimedQuery[] = [];
	const timedQuery = (label: string, sql: string): Array<Record<string, unknown>> => {
		const t0 = performance.now();
		const rows = db.query(sql).all() as Array<Record<string, unknown>>;
		timed.push({ label, ms: Math.round((performance.now() - t0) * 10) / 10, rows: rows.length });
		return rows;
	};
	try {
		const tableRows = timedQuery(
			"table-list",
			"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
		);
		const tables: Array<{ name: string; rows: number }> = [];
		for (const r of tableRows) {
			const name = String(r.name);
			if (name.startsWith("sqlite_")) continue;
			const c = timedQuery(`count:${name}`, `SELECT COUNT(*) AS n FROM "${name}"`);
			tables.push({ name, rows: Number(c[0]?.n ?? 0) });
		}
		const et = timedQuery(
			"event-type-census",
			"SELECT type, COUNT(*) AS n FROM event GROUP BY type ORDER BY n DESC LIMIT 10",
		);
		const eventTypes = et.map((r) => ({ type: String(r.type ?? ""), rows: Number(r.n ?? 0) }));
		const ls = timedQuery(
			"largest-sessions",
			"SELECT session_id AS sid, COUNT(*) AS n FROM message GROUP BY session_id ORDER BY n DESC LIMIT 5",
		);
		const largestSessions = ls.map((r) => ({ sessionId: String(r.sid ?? ""), messages: Number(r.n ?? 0) }));
		return { db: src, exists, sizeBytes, tables, timed, eventTypes, largestSessions };
	} finally {
		db.close();
	}
}

export async function httpTiming(
	base = "http://127.0.0.1:4096",
): Promise<{
	base: string;
	authed: boolean;
	probes: Array<{ path: string; http: number; ms: number; note?: string }>;
}> {
	const pw = process.env.KILO_SERVER_PASSWORD ?? "";
	const headers: Record<string, string> = pw ? { Authorization: `Bearer ${pw}` } : {};
	const probes: Array<{ path: string; http: number; ms: number; note?: string }> = [];
	for (const path of ["/global/health", "/session"]) {
		const t0 = performance.now();
		try {
			const r = await fetch(base + path, { headers, signal: AbortSignal.timeout(15000) });
			await r.arrayBuffer();
			probes.push({ path, http: r.status, ms: Math.round((performance.now() - t0) * 10) / 10 });
		} catch (e) {
			probes.push({
				path,
				http: 0,
				ms: Math.round((performance.now() - t0) * 10) / 10,
				note: String(e).slice(0, 120),
			});
		}
	}
	return { base, authed: pw.length > 0, probes };
}

export async function streamVerdict(dbPath?: string): Promise<{
	db: Awaited<ReturnType<typeof dbProfile>>;
	http: Awaited<ReturnType<typeof httpTiming>>;
	verdict: string[];
}> {
	const [db, http] = await Promise.all([dbProfile(dbPath), httpTiming()]);
	const verdict: string[] = [];
	const ev = db.tables.find((t) => t.name === "event");
	const top = db.eventTypes[0];
	const slow = db.timed.filter((t) => t.ms > 1000);
	if (ev && top && top.rows > ev.rows * 0.5) {
		verdict.push(
			`event table dominated by ${top.type} (${top.rows}/${ev.rows}): streaming part-updates are the write churn; reads stay fast, aggregates scan the churn.`,
		);
	}
	if (slow.length) {
		verdict.push(`slow queries: ${slow.map((t) => `${t.label}=${t.ms}ms`).join(", ")}`);
	}
	const health = http.probes.find((p) => p.path === "/global/health");
	if (health) {
		verdict.push(
			http.authed
				? `HTTP /global/health ${health.http} in ${health.ms}ms (authed).`
				: `HTTP unauth timing only (${health.http} ${health.ms}ms); set KILO_SERVER_PASSWORD for authed depth — never scrape PEB from kleio.`,
		);
	}
	if (!verdict.length) verdict.push("no anomalies above thresholds");
	return { db, http, verdict };
}
