// providers/omp.ts — omp sessions (transcripts.db + history.db titles).
//
// omp persists transcripts in ~/.omp/agent/transcripts.db:
//   files(id, path, session_id, cwd, indexed, messages)
//   messages(id, file -> files.id, role, at, text)
// Titles live in history.db `session_titles`. No per-message model is
// stored, so `model` stays empty; completion = last message is assistant.

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runAllPatterns } from "../patterns/index";
import type { SessionEvent } from "../patterns/types";
import { expandHome } from "./schema";
import { maxEventTs, type ProviderSpec, type Session } from "./types";

const DEFAULT_DIR = "~/.omp/agent";

/** Omp store dir resolution, in order:
 *  1. KLEIO_OMP_DIR env (explicit override)
 *  2. ~/.omp/agent when it holds a transcripts.db or sessions/
 *  3. ~/.omp/agent-snapshot (workstation snapshot synced by
 *     helper/omp-sync.ts) when it holds a transcripts.db
 *  4. ~/.omp/agent (default; provider yields [] loudly via registry)
 *  Never silently empty when a store exists on disk. */
export function ompStoreDir(): string {
	const envDir = process.env.KLEIO_OMP_DIR;
	if (envDir) return expandHome(envDir) ?? "";
	const home = expandHome(DEFAULT_DIR) ?? "";
	if (existsSync(join(home, "transcripts.db")) || existsSync(join(home, "sessions"))) {
		return home;
	}
	const snap = join(expandHome("~/.omp") ?? "", "agent-snapshot");
	if (existsSync(join(snap, "transcripts.db"))) return snap;
	return home;
}

function eventTs(at: unknown): string | undefined {
	if (typeof at === "number") {
		const ms = at > 1e12 ? at : at * 1000;
		return new Date(ms).toISOString();
	}
	if (typeof at === "string" && at) return at;
	return undefined;
}

// JSONL fallback (wtf kleio-window-blindness): pens has no
// transcripts.db; omp sessions live as JSONL under
// ~/.omp/agent/sessions (recursive .jsonl scan). Best-effort extraction.
async function loadOmpJsonlSessions(dir: string): Promise<Session[]> {
	const root = join(dir, "sessions");
	if (!existsSync(root)) return [];
	const out: Session[] = [];
	for await (const rel of new Bun.Glob("**/*.jsonl").scan({ cwd: root })) {
			const p = join(root, rel);
			const roles = new Map<string, number>();
			const events: SessionEvent[] = [];
			let title = "";
			let cwd = "";
			let firstUser = "";
			let lastRole = "";
			for (const line of (await Bun.file(p).text()).split("\n")) {
				if (!line.trim()) continue;
				let ev: any;
				try { ev = JSON.parse(line); } catch { continue; }
				if (ev.type === "session") {
					if (!title && typeof ev.title === "string") title = ev.title;
					if (!cwd && typeof ev.cwd === "string") cwd = ev.cwd;
				}
				const msg = ev.message ?? ev;
				const role = typeof msg?.role === "string" ? msg.role : (typeof ev.type === "string" ? ev.type : "unknown");
				const text = typeof msg?.content === "string" ? msg.content : (typeof msg?.text === "string" ? msg.text : "");
				roles.set(role, (roles.get(role) || 0) + 1);
				if (role === "user" && !firstUser) firstUser = text.trim().slice(0, 80);
				lastRole = role;
				events.push({ type: "message", timestamp: eventTs(ev.timestamp ?? ev.at), message: { role: role === "tool" ? "toolResult" : role, content: text.slice(0, 200) } });
			}
			const sid = rel.split("/").pop()!.replace(/\.jsonl$/, "");
			const patterns = runAllPatterns(events, { file: `omp:${sid}`, model: "", cwd, title: title || firstUser });
			out.push({
				file: `omp:${sid}`,
				events: events.length,
				updatedAt: maxEventTs(events),
				types: roles,
				title: title || firstUser || sid,
				model: "",
				cwd,
				intent: inferOmpIntent(title || firstUser),
				completed: lastRole === "assistant",
				anomalyScore: (events.length === 0 ? 10 : 0) + (lastRole === "assistant" ? 0 : 8),
				patterns,
				phantomTodoCount: 0,
			} satisfies Session);
	}
	return out;
}

export async function loadOmpSessions(dbDir?: string): Promise<Session[]> {
	const dir = dbDir ? (expandHome(dbDir) ?? "") : ompStoreDir();
	const transcriptsPath = join(dir, "transcripts.db");
	if (!existsSync(transcriptsPath)) return loadOmpJsonlSessions(dir);
	let db: Database;
	try {
		db = new Database(transcriptsPath, { readonly: true });
	} catch {
		return [];
	}
	try {
		const titles = new Map<string, string>();
		const historyPath = join(dir, "history.db");
		if (existsSync(historyPath)) {
			try {
				const hdb = new Database(historyPath, { readonly: true });
				try {
					for (const r of hdb
						.query("SELECT session_id, title FROM session_titles")
						.all() as Array<{ session_id: string; title: string }>) {
						titles.set(r.session_id, r.title);
					}
				} finally {
					hdb.close();
				}
			} catch {
				/* titles are optional */
			}
		}
		const files = db
			.query("SELECT id, path, session_id, cwd FROM files ORDER BY id")
			.all() as Array<{ id: number; path: string; session_id: string; cwd: string }>;
		return files.map((f) => {
					const msgs = db
			.query("SELECT role, text, at FROM messages WHERE file = ? ORDER BY id")
			.all(f.id) as Array<{ role: string; text: string; at: number }>;
			const roles = new Map<string, number>();
			const events: SessionEvent[] = [];
			let firstUser = "";
			for (const m of msgs) {
				roles.set(m.role, (roles.get(m.role) || 0) + 1);
				if (m.role === "user" && !firstUser) firstUser = (m.text || "").trim().slice(0, 80);
				events.push({
					type: "message",
					timestamp: eventTs(m.at),
					message: {
						role: m.role === "tool" ? "toolResult" : m.role,
						content: (m.text || "").slice(0, 200),
					},
				});
			}
			const title = titles.get(f.session_id) || firstUser || f.path;
			const lastRole = msgs.length ? msgs[msgs.length - 1].role : "";
			const completed = lastRole === "assistant";
			const patterns = runAllPatterns(events, {
				file: `omp:${f.session_id}`,
				model: "",
				cwd: f.cwd ?? "",
				title,
			});
			let phantomTodoCount = 0;
			for (const p of patterns) {
				if (
					p.patternId === "CONSECUTIVE_TODO_FLURRY" &&
					typeof p.details.consecutiveCount === "number"
				)
					phantomTodoCount += p.details.consecutiveCount;
				else if (p.patternId === "MESSAGE_NO_TOOLS_THEN_TODO_DONE")
					phantomTodoCount += 1;
			}
			return {
				file: `omp:${f.session_id}`,
				events: msgs.length,
				updatedAt: maxEventTs(events),
				types: roles,
				title,
				model: "",
				cwd: f.cwd ?? "",
				intent: inferOmpIntent(title),
				completed,
				anomalyScore: (msgs.length === 0 ? 10 : 0) + (completed ? 0 : 8),
				patterns,
				phantomTodoCount,
			} satisfies Session;
		});
	} finally {
		db.close();
	}
}

export function inferOmpIntent(title: string): string {
	const t = title.toLowerCase();
	if (t.includes("audit")) return "Audit / verification";
	if (t.includes("config")) return "Omp config work";
	if (t.includes("model")) return "Omp model setup";
	return "General omp work";
}

/** Raw full-text events for one omp session (microctx re-analysis).
 *  file form: "omp:<session_id>" (transcripts.db) or "omp:<relpath>"
 *  (JSONL fallback). Returns null when the session is not found. */
export async function rawOmpEvents(file: string): Promise<SessionEvent[] | null> {
	if (!file.startsWith("omp:")) return null;
	const key = file.slice(4);
	const dir = ompStoreDir();
	const transcriptsPath = join(dir, "transcripts.db");
	if (existsSync(transcriptsPath)) {
		let db: Database;
		try {
			db = new Database(transcriptsPath, { readonly: true });
		} catch {
			return null;
		}
		try {
			const row = db
				.query("SELECT id FROM files WHERE session_id = ? OR path = ? LIMIT 1")
				.get(key, key) as { id: number } | null;
			if (!row) return null;
			const msgs = db
				.query("SELECT role, text, at FROM messages WHERE file = ? ORDER BY id")
				.all(row.id) as Array<{ role: string; text: string; at: number }>;
			return msgs.map((m) => ({
				type: "message",
				timestamp: eventTs(m.at),
				message: {
					role: m.role === "tool" ? "toolResult" : m.role,
					content: m.text || "",
				},
			}));
		} finally {
			db.close();
		}
	}
	const root = join(dir, "sessions");
	const candidates = [join(root, key), join(root, `${key}.jsonl`)];
	const full = candidates.find((p) => existsSync(p));
	if (!full) {
		// key may be a bare session id; find by basename
		for await (const rel of new Bun.Glob("**/*.jsonl").scan({ cwd: root })) {
			if (rel.includes(key)) {
				const text = await Bun.file(join(root, rel)).text();
				return text
					.split("\n")
					.filter((l) => l.trim())
					.map((l): SessionEvent | null => {
						try {
							const ev = JSON.parse(l) as Record<string, unknown>;
							const msg = (ev.message ?? ev) as Record<string, unknown>;
							const role = typeof msg.role === "string" ? msg.role : "unknown";
							const content =
								typeof msg.content === "string"
									? msg.content
									: typeof msg.text === "string"
										? msg.text
										: "";
							return {
								type: "message",
								timestamp: eventTs(ev.timestamp ?? ev.at),
								message: { role: role === "tool" ? "toolResult" : role, content },
							};
						} catch {
							return null;
						}
					})
					.filter((e): e is SessionEvent => e !== null);
			}
		}
		return null;
	}
	const text = await Bun.file(full).text();
	return text
		.split("\n")
		.filter((l) => l.trim())
		.map((l): SessionEvent | null => {
			try {
				const ev = JSON.parse(l) as Record<string, unknown>;
				const msg = (ev.message ?? ev) as Record<string, unknown>;
				const role = typeof msg.role === "string" ? msg.role : "unknown";
				const content =
					typeof msg.content === "string"
						? msg.content
						: typeof msg.text === "string"
							? msg.text
							: "";
				return {
					type: "message",
					timestamp: eventTs(ev.timestamp ?? ev.at),
					message: { role: role === "tool" ? "toolResult" : role, content },
				};
			} catch {
				return null;
			}
		})
		.filter((e): e is SessionEvent => e !== null);
}

export const ompProvider: ProviderSpec = {
	name: "omp",
	label: "omp transcripts.db",
	load: () => loadOmpSessions(),
	rawEvents: rawOmpEvents,
};
