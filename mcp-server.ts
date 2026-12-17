// kleio MCP server — the session historian as MCP tools.
// stdio JSON-RPC with dual framing (Content-Length or newline-delimited JSON)
// per mcp-dropin-guide R-101..R-103. Every tool is read-only and wraps the
// kleio audit engine (providers + analysis + report).
//
//   kleio_plan       merged plan progress across tau + kappa
//   kleio_failures   repeated failure loops by error snippet
//   kleio_report     full GitHub-flavored markdown report (written to reports/)
//   kleio_search     regex search across session content
//   kleio_health     engine + sources status
//   kleio_microctx   per-prompt micro-sections (embed + tag via fluxling)
//   kleio_kilo_stream  live kilo DB profile + HTTP timing verdict (read-only)
//   kleio_sessions     list/filter/sort sessions (source, completed, model, cwd, minAnomaly)
//   kleio_session      one session by file/id substring, incl. patterns + plan
//   kleio_anomalies    top anomalyScore sessions + pattern-id histogram
//   kleio_models       model census with session counts + completion rate
//   kleio_cwds         cwd census with session counts + completion rate
//   kleio_patterns     pattern-id census across all sessions
//   kleio_stats        fleet totals: sessions/events/patterns/phantoms/completion by source
//   kleio_recent       most recently modified sessions (first N)
//   kleio_export       render the markdown report inline (no write) or to a path
//   kleio_errors       session-error census from recorded session errors

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { failureLoops, planSummary, renderFailures } from "./helper/analysis";
import { generateMarkdownReport } from "./helper/report";
import { loadAllSessions } from "./providers/registry";
import { ompStoreDir } from "./providers/omp";
import { claudeStoreDir } from "./providers/claude";
import { copilotStoreDir } from "./providers/copilot";
import {
	embedSections,
	loadRawEvents,
	sectionEvents,
	tagSections,
} from "./helper/microctx";
import { dbProfile, httpTiming, streamVerdict } from "./providers/kiloStream";
import {
	crudStats,
	createRecord,
	deleteRecord,
	listRecords,
	scanSessions,
	upsertPattern,
	updateRecord,
	type CrudTable,
} from "./helper/crud-store";

const PRODUCT_DIR = join(dirname(fileURLToPath(import.meta.url)));
const REPORTS_DIR = join(PRODUCT_DIR, "reports");

// ── JSON-RPC plumbing ────────────────────────────────────────────────────────

function respond(id: unknown, result: unknown, ok = true): void {
	const body = ok
		? JSON.stringify({ jsonrpc: "2.0", id, result })
		: JSON.stringify({ jsonrpc: "2.0", id, error: result });
	// Content-Length framing (MCP stdio default) + newline fallback.
	const framed = `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}\n`;
	process.stdout.write(framed);
}

function fail(id: unknown, code: number, message: string): void {
	respond(id, { code, message }, false);
}

// ── Tool handlers ────────────────────────────────────────────────────────────

async function sessions(): Promise<ReturnType<typeof loadAllSessions>> {
	const all = await loadAllSessions();
	return all;
}

function toolPlan(sessions: Awaited<ReturnType<typeof loadAllSessions>>) {
	const eventsByFile = new Map<string, never[]>();
	// tau raw events are re-read by the CLI; the MCP surface reports plans only.
	for (const s of sessions) {
		if (s.plan) eventsByFile.set(s.file, []);
	}
	const ps = planSummary(sessions, eventsByFile);
	return {
		trackingSessions: ps.trackingSessions,
		totals: ps.totals,
		top: ps.tracked.slice(0, 15).map((r) => ({ file: r.file, plan: r.plan })),
	};
}

function toolFailures(sessions: Awaited<ReturnType<typeof loadAllSessions>>) {
	const loops = failureLoops(sessions);
	return {
		total: loops.length,
		repeatTotal: loops.reduce((a, l) => a + l.repeatTotal, 0),
		top: loops.slice(0, 15),
		text: renderFailures(loops),
	};
}

function toolReport(
	sessions: Awaited<ReturnType<typeof loadAllSessions>>,
	out?: string,
) {
	const md = generateMarkdownReport(sessions);
	const target =
		out || join(REPORTS_DIR, `${new Date().toISOString().slice(0, 10)}.md`);
	try {
		writeFileSync(target, md, "utf-8");
	} catch (e) {
		return {
			ok: false,
			written: target,
			error: String((e as Error).message).slice(0, 140),
		};
	}
	return { ok: true, written: target, chars: md.length };
}

function toolSearch(
	sessions: Awaited<ReturnType<typeof loadAllSessions>>,
	pattern: string,
	limit = 10,
) {
	let re: RegExp;
	try {
		re = new RegExp(pattern, "i");
	} catch (e) {
		return { ok: false, error: String((e as Error).message).slice(0, 140) };
	}
	const hits = sessions
		.filter(
			(s) =>
				re.test(s.title) ||
				re.test(s.intent) ||
				re.test(s.model) ||
				re.test(s.file),
		)
		.slice(0, limit)
		.map((s) => ({
			file: s.file,
			title: s.title,
			intent: s.intent,
			completed: s.completed,
		}));
	return {
		ok: true,
		total: sessions.filter(
			(s) =>
				re.test(s.title) ||
				re.test(s.intent) ||
				re.test(s.model) ||
				re.test(s.file),
		).length,
		hits,
	};
}

async function toolMicroctx(a: Record<string, unknown>) {
	const file = String(a.file ?? "");
	if (!file) return { ok: false, error: "file required (e.g. omp:<session_id>)" };
	const limit = Math.min(Number(a.limit ?? 40) || 40, 200);
	const events = await loadRawEvents(file);
	if (!events) return { ok: false, error: `no raw events for ${file}` };
	let sections = sectionEvents(events);
	if (limit > 0) sections = sections.slice(0, limit);
	const meta: Record<string, unknown> = { file, sections: sections.length };
	if (a.embed) {
		try {
			const r = await embedSections(sections);
			meta.embedDim = r.dim;
			meta.embedModel = r.model;
		} catch (e) {
			meta.embedError = String((e as Error).message).slice(0, 200);
		}
	}
	if (a.tag) await tagSections(sections, limit);
	return { ok: true, meta, sections };
}

function toolHealth(sessions: Awaited<ReturnType<typeof loadAllSessions>>) {
	const bySource = new Map<string, number>();
	for (const s of sessions)
		bySource.set(s.source, (bySource.get(s.source) || 0) + 1);
	return {
		ok: true,
		engines: [...bySource.entries()].map(([k, v]) => ({
			source: k,
			sessions: v,
		})),
		totalSessions: sessions.length,
		productDir: PRODUCT_DIR,
		reportsDir: REPORTS_DIR,
	};
}

// ── Maximal expansion handlers (2026-12-15, TB-KLEIO-EXPAND) ───────────────

type Sess = Awaited<ReturnType<typeof loadAllSessions>>;

function optNum(a: Record<string, unknown>, k: string): number | undefined {
	const v = Number(a[k]);
	return Number.isFinite(v) && a[k] !== undefined ? v : undefined;
}

function brief(s: Sess[number]) {
	return {
		file: s.file, source: s.source, title: s.title, model: s.model,
		cwd: s.cwd, completed: s.completed, anomalyScore: s.anomalyScore,
		events: s.events, patterns: s.patterns.length,
		phantomTodoCount: s.phantomTodoCount,
		plan: s.plan ? { open: s.plan.open, done: s.plan.done, blocked: s.plan.blocked, pct: s.plan.pct } : undefined,
	};
}

function toolSessions(s: Sess, a: Record<string, unknown>) {
	let rows = [...s];
	if (a.source) rows = rows.filter((x) => x.source === String(a.source));
	if (a.model) rows = rows.filter((x) => x.model.toLowerCase().includes(String(a.model).toLowerCase()));
	if (a.cwd) rows = rows.filter((x) => x.cwd.toLowerCase().includes(String(a.cwd).toLowerCase()));
	if (a.completed !== undefined) rows = rows.filter((x) => x.completed === Boolean(a.completed));
	const minA = optNum(a, "minAnomaly");
	if (minA !== undefined) rows = rows.filter((x) => x.anomalyScore >= minA);
	const sort = String(a.sort ?? "anomaly");
	if (sort === "events") rows.sort((x, y) => y.events - x.events);
	else if (sort === "file") rows.sort((x, y) => x.file.localeCompare(y.file));
	else rows.sort((x, y) => y.anomalyScore - x.anomalyScore);
	const limit = Math.min(optNum(a, "limit") ?? 25, 500);
	return { ok: true, total: rows.length, returned: Math.min(limit, rows.length), sessions: rows.slice(0, limit).map(brief) };
}

function toolSession(s: Sess, a: Record<string, unknown>) {
	const q = String(a.file ?? a.query ?? "").toLowerCase();
	if (!q) return { ok: false, error: "file or query required (substring of session file/id)" };
	const hit = s.find((x) => x.file.toLowerCase().includes(q)) ?? s.find((x) => x.title.toLowerCase().includes(q));
	if (!hit) return { ok: false, error: `no session matching ${q}`, candidates: s.filter((x) => x.file.toLowerCase().includes(q.slice(0, 8))).slice(0, 5).map((x) => x.file) };
	return { ok: true, ...brief(hit), intent: hit.intent, patterns: hit.patterns, types: Object.fromEntries(hit.types) };
}

function toolAnomalies(s: Sess, a: Record<string, unknown>) {
	const limit = Math.min(optNum(a, "limit") ?? 20, 200);
	const byPattern = new Map<string, number>();
	for (const x of s) for (const p of x.patterns) byPattern.set(p.patternId, (byPattern.get(p.patternId) ?? 0) + 1);
	return {
		ok: true,
		top: [...s].sort((x, y) => y.anomalyScore - x.anomalyScore).slice(0, limit).map(brief),
		patternHistogram: [...byPattern.entries()].sort((x, y) => y[1] - x[1]).map(([patternId, count]) => ({ patternId, count })),
	};
}

function census(s: Sess, key: (x: Sess[number]) => string) {
	const m = new Map<string, { sessions: number; completed: number; events: number }>();
	for (const x of s) {
		const k = key(x) || "(empty)";
		const r = m.get(k) ?? { sessions: 0, completed: 0, events: 0 };
		r.sessions++; if (x.completed) r.completed++; r.events += x.events;
		m.set(k, r);
	}
	return [...m.entries()].sort((x, y) => y[1].sessions - x[1].sessions).map(([name, r]) => ({ name, ...r, completionPct: r.sessions ? Math.round((r.completed / r.sessions) * 100) : 0 }));
}

function toolPatterns(s: Sess, a: Record<string, unknown>) {
	const sev = a.severity ? String(a.severity) : undefined;
	const m = new Map<string, { count: number; sessions: Set<string>; severities: Record<string, number> }>();
	for (const x of s) for (const p of x.patterns) {
		if (sev && p.severity !== sev) continue;
		const r = m.get(p.patternId) ?? { count: 0, sessions: new Set(), severities: {} };
		r.count++; r.sessions.add(x.file);
		r.severities[p.severity] = (r.severities[p.severity] ?? 0) + 1;
		m.set(p.patternId, r);
	}
	return { ok: true, patterns: [...m.entries()].sort((x, y) => y[1].count - x[1].count).map(([patternId, r]) => ({ patternId, count: r.count, sessions: r.sessions.size, severities: r.severities })) };
}

function toolStats(s: Sess) {
	const bySource: Record<string, { sessions: number; completed: number; events: number }> = {};
	for (const x of s) {
		const r = (bySource[x.source] ??= { sessions: 0, completed: 0, events: 0 });
		r.sessions++; if (x.completed) r.completed++; r.events += x.events;
	}
	return {
		ok: true,
		totals: {
			sessions: s.length,
			completed: s.filter((x) => x.completed).length,
			events: s.reduce((n, x) => n + x.events, 0),
			patterns: s.reduce((n, x) => n + x.patterns.length, 0),
			phantomTodos: s.reduce((n, x) => n + x.phantomTodoCount, 0),
			withPlan: s.filter((x) => x.plan).length,
			anomalous: s.filter((x) => x.anomalyScore > 0).length,
		},
		bySource,
	};
}

async function toolRecent(_s: Sess, a: Record<string, unknown>) {
	const { stat } = await import("node:fs/promises");
	const limit = Math.min(optNum(a, "limit") ?? 20, 200);
	// Pseudo-paths (omp:/claude:/copilot:/kilo:<id>) are not literal files:
	// resolve against each provider store by basename before stat, else
	// mtime stays null (2026-12-15 defect: omp rows always null).
	const globCache = new Map<string, Promise<string[]>>();
	const globStore = (root: string, pattern: string) => {
		const key = root + "|" + pattern;
		if (!globCache.has(key)) globCache.set(key, (async () => { const out: string[] = []; for await (const rel of new Bun.Glob(pattern).scan({ cwd: root })) out.push(rel); return out; })());
		return globCache.get(key)!;
	};
	const resolvePath = async (x: Sess[number]): Promise<string> => {
		const f = x.file;
		const colon = f.indexOf(":");
		if (colon > 0 && !f.startsWith("/") && !/^[A-Za-z]:\\/.test(f)) {
			const [src, id] = [f.slice(0, colon), f.slice(colon + 1)];
			const base = id.split("/").pop() ?? id;
			try {
				if (src === "omp") { for (const storeRoot of [ompStoreDir(), join(ompStoreDir().replace(/\/agent$/, ""), "agent-snapshot")]) { const root = join(storeRoot, "sessions"); try { const hits = await globStore(root, "**/*.jsonl"); const h = hits.find((r) => r.includes(base)); if (h) return join(root, h); } catch { /* try next store */ } } }
				else if (src === "claude") { const root = claudeStoreDir(); const hits = await globStore(root, "**/*.jsonl"); const h = hits.find((r) => r.includes(base)); if (h) return join(root, h); }
				else if (src === "copilot") { const root = copilotStoreDir(); return join(root, id, "events.jsonl"); }
			} catch { /* fall through to literal path */ }
		}
		return f;
	};
	const rows = await Promise.all(_s.map(async (x) => {
		try { const st = await stat(await resolvePath(x)); return { file: x.file, source: x.source, title: x.title, mtime: st.mtime.toISOString(), size: st.size }; }
		catch { return { file: x.file, source: x.source, title: x.title, mtime: null, size: null }; }
	}));
	rows.sort((x, y) => String(y.mtime ?? "").localeCompare(String(x.mtime ?? "")));
	return { ok: true, total: rows.length, recent: rows.slice(0, limit) };
}

function toolExport(s: Sess, a: Record<string, unknown>) {
	const md = generateMarkdownReport(s);
	if (a.out) {
		try { writeFileSync(String(a.out), md, "utf-8"); return { ok: true, written: String(a.out), chars: md.length }; }
		catch (e) { return { ok: false, error: String((e as Error).message).slice(0, 160) }; }
	}
	return { ok: true, chars: md.length, markdown: md };
}

function toolErrors(s: Sess, a: Record<string, unknown>) {
	const q = a.pattern ? new RegExp(String(a.pattern), "i") : null;
	const limit = Math.min(optNum(a, "limit") ?? 30, 200);
	const rows: Array<{ file: string; source: string; title: string; patternId: string; severity: string; snippet: string }> = [];
	let total = 0;
	for (const x of s) for (const p of x.patterns) {
		const snip = String((p.details as Record<string, unknown>)?.errorSnippet ?? p.description ?? "").slice(0, 160);
		if (q && !q.test(snip) && !q.test(p.patternId)) continue;
		total++;
		if (rows.length < limit) rows.push({ file: x.file, source: x.source, title: x.title, patternId: p.patternId, severity: p.severity, snippet: snip });
	}
	return { ok: true, total, returned: rows.length, errors: rows };
}

// ── CRUD handlers (findings/notes/patterns/reports) ────────────────────────

const CRUD_TABLES = ["findings", "notes", "patterns", "reports"] as const;

function crudTable(a: Record<string, unknown>): CrudTable | null {
	const t = String(a.table ?? "");
	return (CRUD_TABLES as readonly string[]).includes(t) ? (t as CrudTable) : null;
}

function toolCrudList(a: Record<string, unknown>) {
	const table = crudTable(a);
	if (!table) return { ok: false, error: "table must be findings|notes|patterns|reports" };
	const limit = Math.min(optNum(a, "limit") ?? 100, 1000);
	const records = listRecords(table, {
		status: a.status ? String(a.status) : undefined,
		session_file: a.session_file ? String(a.session_file) : undefined,
		enabled: a.enabled === undefined ? undefined : Number(a.enabled),
		limit,
	});
	return { ok: true, table, total: records.length, records };
}

function toolCrudCreate(a: Record<string, unknown>) {
	const table = crudTable(a);
	if (!table) return { ok: false, error: "table must be findings|notes|patterns|reports" };
	return { ok: true, record: createRecord(table, a) };
}

function toolCrudUpdate(a: Record<string, unknown>) {
	const table = crudTable(a);
	if (!table) return { ok: false, error: "table must be findings|notes|patterns|reports" };
	const id = Number(a.id);
	if (!Number.isFinite(id)) return { ok: false, error: "id must be a number" };
	const patch = { ...a };
	delete patch.table;
	delete patch.id;
	return { ok: true, record: updateRecord(table, id, patch) };
}

function toolCrudDelete(a: Record<string, unknown>) {
	const table = crudTable(a);
	if (!table) return { ok: false, error: "table must be findings|notes|patterns|reports" };
	const id = Number(a.id);
	if (!Number.isFinite(id)) return { ok: false, error: "id must be a number" };
	return { ok: true, deleted: deleteRecord(table, id) };
}

function toolCrudUpsert(a: Record<string, unknown>) {
	return { ok: true, record: upsertPattern(a as unknown as Parameters<typeof upsertPattern>[0]) };
}

async function toolCrudScan(a: Record<string, unknown>, s: Sess) {
	return scanSessions(s as unknown as Parameters<typeof scanSessions>[0], { minAnomaly: optNum(a, "minAnomaly"), limit: optNum(a, "limit") });
}

const TOOLS: Array<{
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	run: (
		a: Record<string, unknown>,
		sess: Awaited<ReturnType<typeof loadAllSessions>>,
	) => unknown | Promise<unknown>;
	noSessions?: boolean;
}> = [
	{
		name: "kleio_plan",
		description:
			"Merged session plan progress across tau + kappa (done/open/blocked per tracking session). Read-only.",
		inputSchema: { type: "object", properties: {}, required: [] },
		run: (_, s) => toolPlan(s),
	},
	{
		name: "kleio_failures",
		description:
			"Repeated failure loops across all sessions, grouped by error snippet. Read-only.",
		inputSchema: { type: "object", properties: {}, required: [] },
		run: (_, s) => toolFailures(s),
	},
	{
		name: "kleio_report",
		description:
			"Generate + save the full session-audit GitHub markdown report to kleio/reports/. Read-only.",
		inputSchema: {
			type: "object",
			properties: {
				out: { type: "string", description: "Optional explicit output path." },
			},
			required: [],
		},
		run: (a, s) => toolReport(s, a.out as string | undefined),
	},
	{
		name: "kleio_search",
		description:
			"Regex search across session titles/intents/models/files. Read-only.",
		inputSchema: {
			type: "object",
			properties: {
				pattern: { type: "string", description: "Regex (case-insensitive)." },
				limit: { type: "number", description: "Max hits (default 10)." },
			},
			required: ["pattern"],
		},
		run: (a, s) => toolSearch(s, String(a.pattern), Number(a.limit ?? 10)),
	},
	{
		name: "kleio_health",
		description:
			"Engine + source status: sessions per provider, product/reports dirs. Read-only.",
		inputSchema: { type: "object", properties: {}, required: [] },
		run: (_, s) => toolHealth(s),
	},
	{
		name: "kleio_microctx",
		description:
			"Per-prompt micro-sections for one session: operator prompt + agent actions between prompts, with timestamps. Optional embed (fluxling embed, 2048-dim) and tag (fluxling ask 'what is this section?'). On-demand, may take minutes with tag on.",
		inputSchema: {
			type: "object",
			properties: {
				file: { type: "string", description: "Session file (omp:<id>, tau relpath)." },
				embed: { type: "boolean", description: "Embed sections via fluxling." },
				tag: { type: "boolean", description: "Tag sections via fluxling ask." },
				limit: { type: "number", description: "Max sections (default 40, cap 200)." },
			},
			required: ["file"],
		},
		run: (a) => toolMicroctx(a),
	},
	{
		name: "kleio_sessions",
		description: "List sessions with filters (source/completed/model/cwd/minAnomaly) and sort (anomaly|events|file). Read-only.",
		inputSchema: { type: "object", properties: { source: { type: "string" }, completed: { type: "boolean" }, model: { type: "string" }, cwd: { type: "string" }, minAnomaly: { type: "number" }, sort: { type: "string", enum: ["anomaly", "events", "file"] }, limit: { type: "number" } }, required: [] },
		run: (a, s) => toolSessions(s, a),
	},
	{
		name: "kleio_session",
		description: "One session by file/id substring (or title): full detail incl. patterns + event types + plan. Read-only.",
		inputSchema: { type: "object", properties: { file: { type: "string", description: "Substring of session file/id." }, query: { type: "string", description: "Alias for file." } }, required: [] },
		run: (a, s) => toolSession(s, a),
	},
	{
		name: "kleio_anomalies",
		description: "Top anomalous sessions + pattern-id histogram across the fleet. Read-only.",
		inputSchema: { type: "object", properties: { limit: { type: "number" } }, required: [] },
		run: (a, s) => toolAnomalies(s, a),
	},
	{
		name: "kleio_models",
		description: "Model census: sessions + completion per model. Read-only.",
		inputSchema: { type: "object", properties: {}, required: [] },
		run: (_, s) => ({ ok: true, models: census(s, (x) => x.model) }),
	},
	{
		name: "kleio_cwds",
		description: "Working-directory census: sessions + completion per cwd. Read-only.",
		inputSchema: { type: "object", properties: {}, required: [] },
		run: (_, s) => ({ ok: true, cwds: census(s, (x) => x.cwd) }),
	},
	{
		name: "kleio_patterns",
		description: "Pattern-id census (count, sessions affected, severities); optional severity filter. Read-only.",
		inputSchema: { type: "object", properties: { severity: { type: "string" } }, required: [] },
		run: (a, s) => toolPatterns(s, a),
	},
	{
		name: "kleio_stats",
		description: "Fleet totals + per-source rollup (sessions/events/patterns/phantoms/plan/anomalous). Read-only.",
		inputSchema: { type: "object", properties: {}, required: [] },
		run: (_, s) => toolStats(s),
	},
	{
		name: "kleio_recent",
		description: "Most recently modified sessions by file mtime. Read-only.",
		inputSchema: { type: "object", properties: { limit: { type: "number" } }, required: [] },
		run: (a, s) => toolRecent(s, a),
	},
	{
		name: "kleio_export",
		description: "Render the full markdown audit report inline (no write) or to an explicit out path. Read-only unless out given.",
		inputSchema: { type: "object", properties: { out: { type: "string", description: "Optional write path; omit to get markdown inline." } }, required: [] },
		run: (a, s) => toolExport(s, a),
	},
	{
		name: "kleio_errors",
		description: "Session-error census from recorded patterns (error snippets); optional regex filter. Read-only.",
		inputSchema: { type: "object", properties: { pattern: { type: "string" }, limit: { type: "number" } }, required: [] },
		run: (a, s) => toolErrors(s, a),
	},
	{
		name: "kleio_kilo_stream",
		description: "Live kilo truth (read-only): sqlite table counts + timed scans (event churn census) and :4096 HTTP timing; verdict lines name the slow seams. Write/DM stays in squawk — kleio observes.",
		inputSchema: { type: "object", properties: { mode: { type: "string", description: "db | http | verdict (default verdict)." } }, required: [] },
		run: async (a) => {
			const mode = String(a.mode ?? "verdict");
			if (mode === "db") return dbProfile();
			if (mode === "http") return httpTiming();
			return streamVerdict();
		},
	},
	{
		name: "kleio_crud_list",
		description: "List CRUD records (findings|notes|patterns|reports) with filters (status/session_file/enabled/limit). Read-only.",
		inputSchema: { type: "object", properties: { table: { type: "string", enum: ["findings", "notes", "patterns", "reports"] }, status: { type: "string" }, session_file: { type: "string" }, enabled: { type: "number" }, limit: { type: "number" } }, required: ["table"] },
		run: (a) => toolCrudList(a),
	},
	{
		name: "kleio_crud_create",
		description: "Create a CRUD record (findings|notes|patterns|reports). Write.",
		inputSchema: { type: "object", properties: { table: { type: "string", enum: ["findings", "notes", "patterns", "reports"] }, session_file: { type: "string" }, pattern_id: { type: "string" }, title: { type: "string" }, body: { type: "string" }, name: { type: "string" }, regex: { type: "string" }, severity: { type: "string" }, snippet: { type: "string" }, status: { type: "string" }, enabled: { type: "number" }, description: { type: "string" }, author: { type: "string" }, source: { type: "string" } }, required: ["table"] },
		run: (a) => toolCrudCreate(a),
	},
	{
		name: "kleio_crud_update",
		description: "Patch a CRUD record by id (table + id + fields). Write.",
		inputSchema: { type: "object", properties: { table: { type: "string", enum: ["findings", "notes", "patterns", "reports"] }, id: { type: "number" }, status: { type: "string" }, severity: { type: "string" }, title: { type: "string" }, body: { type: "string" }, snippet: { type: "string" }, author: { type: "string" }, description: { type: "string" }, regex: { type: "string" }, enabled: { type: "number" } }, required: ["table", "id"] },
		run: (a) => toolCrudUpdate(a),
	},
	{
		name: "kleio_crud_delete",
		description: "Delete a CRUD record by id. Write.",
		inputSchema: { type: "object", properties: { table: { type: "string", enum: ["findings", "notes", "patterns", "reports"] }, id: { type: "number" } }, required: ["table", "id"] },
		run: (a) => toolCrudDelete(a),
	},
	{
		name: "kleio_crud_upsert_pattern",
		description: "Upsert a custom regex detector by unique name. Write.",
		inputSchema: { type: "object", properties: { name: { type: "string" }, regex: { type: "string" }, description: { type: "string" }, severity: { type: "string" }, enabled: { type: "number" } }, required: ["name", "regex"] },
		run: (a) => toolCrudUpsert(a),
	},
	{
		name: "kleio_crud_scan",
		description: "Ingest sessions into findings: phantom todos, anomaly score >= minAnomaly, custom regex matches. Idempotent on (session_file, pattern_id). Write.",
		inputSchema: { type: "object", properties: { minAnomaly: { type: "number" }, limit: { type: "number" } }, required: [] },
		run: (a, s) => toolCrudScan(a, s),
	},
	{
		name: "kleio_crud_stats",
		description: "CRUD record counts per table. Read-only.",
		inputSchema: { type: "object", properties: {}, required: [] },
		run: () => ({ ok: true, stats: crudStats() }),
	},
];

	// ── Request loop (Content-Length or newline-delimited JSON) ─────────────────

	function handleRequest(line: string): void {
		let req: Record<string, unknown>;
		try {
			req = JSON.parse(line);
		} catch {
			return;
		}
		const id = req.id as unknown;
		const method = typeof req.method === "string" ? req.method : "";

		if (method === "initialize") {
			respond(id, {
				protocolVersion:
					(req.params &&
						typeof req.params === "object" &&
						(req.params as { protocolVersion?: string }).protocolVersion) ||
					"2024-11-05",
				capabilities: { tools: { listChanged: false } },
				serverInfo: {
					name: "kleio",
					title: "Kleio — session historian",
					version: "0.1.0",
				},
			});
			return;
		}
		if (method === "notifications/initialized" || method === "initialized") {
			return;
		}
		if (method === "ping") {
			respond(id, {});
			return;
		}
		if (method === "tools/list") {
			respond(id, {
				tools: TOOLS.map((t) => ({
					name: t.name,
					description: t.description,
					inputSchema: t.inputSchema,
				})),
			});
			return;
		}

		if (method === "tools/call") {
			const params = (req.params ?? {}) as {
				name?: string;
				arguments?: Record<string, unknown>;
			};
			const tool = TOOLS.find((t) => t.name === params.name);
			if (!tool) {
				fail(id, -32602, `unknown tool: ${params.name}`);
				return;
			}
			const p = sessions().then((s) => tool.run(params.arguments ?? {}, s));
			p.then((result) =>
				respond(id, {
					content: [{ type: "text", text: JSON.stringify(result, null, 1) }],
				}),
			).catch((e) =>
				fail(id, -32603, String((e as Error).message).slice(0, 200)),
			);
			return;
		}

		fail(id, -32601, `method not found: ${method}`);
	}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	buf += chunk;
	// newline-delimited frames
	let idx: number;
	for (;;) {
		idx = buf.indexOf("\n");
		if (idx < 0) break;
		const line = buf.slice(0, idx).trim();
		buf = buf.slice(idx + 1);
		if (line.startsWith("{")) handleRequest(line);
	}
	// Content-Length frames
	const m = buf.match(/^Content-Length: (\d+)\r?\n\r?\n/);
	if (m) {
		const len = Number(m[1]);
		if (buf.length >= m[0].length + len) {
			const body = buf.slice(m[0].length, m[0].length + len);
			buf = "";
			handleRequest(body);
		}
	}
});
process.stdin.on("end", () => process.exit(0));
