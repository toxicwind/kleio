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
import type { ProviderSpec, Session } from "./types";

const DEFAULT_DIR = "~/.omp/agent";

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
				events.push({ type: "message", message: { role: role === "tool" ? "toolResult" : role, content: text.slice(0, 200) } });
			}
			const sid = rel.split("/").pop()!.replace(/\.jsonl$/, "");
			const patterns = runAllPatterns(events, { file: `omp:${sid}`, model: "", cwd, title: title || firstUser });
			out.push({
				file: `omp:${sid}`,
				events: events.length,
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
	const dir = expandHome(dbDir ?? DEFAULT_DIR) ?? "";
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
				.query("SELECT role, text FROM messages WHERE file = ? ORDER BY id")
				.all(f.id) as Array<{ role: string; text: string }>;
			const roles = new Map<string, number>();
			const events: SessionEvent[] = [];
			let firstUser = "";
			for (const m of msgs) {
				roles.set(m.role, (roles.get(m.role) || 0) + 1);
				if (m.role === "user" && !firstUser) firstUser = (m.text || "").trim().slice(0, 80);
				events.push({
					type: "message",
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

export const ompProvider: ProviderSpec = {
	name: "omp",
	label: "omp transcripts.db",
	load: () => loadOmpSessions(),
};
