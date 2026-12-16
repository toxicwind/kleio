// providers/claude.ts — Claude Code sessions (~/.claude/projects/<cwd-slug>/<id>.jsonl).
//
// Claude Code persists one JSONL per session. Rows carry type:
// user | assistant | system | attachment | ai-title | last-prompt | ...
// title = ai-title row (fallback: first user text); cwd/sessionId on user
// rows; model from assistant message.model / requestedModel; completion =
// last conversational row is assistant.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { runAllPatterns } from "../patterns/index";
import type { SessionEvent } from "../patterns/types";
import { expandHome } from "./schema";
import { maxEventTs, type ProviderSpec, Session } from "./types";

const DEFAULT_DIR = "~/.claude/projects";

/** Claude projects dir: KLEIO_CLAUDE_DIR env, else ~/.claude/projects. */
export function claudeStoreDir(): string {
	const envDir = process.env.KLEIO_CLAUDE_DIR;
	if (envDir) return expandHome(envDir) ?? "";
	return expandHome(DEFAULT_DIR) ?? "";
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((b) => {
				if (typeof b === "string") return b;
				if (b && typeof b === "object") {
					const o = b as Record<string, unknown>;
					if (typeof o.text === "string") return o.text;
					if (typeof o.content === "string") return o.content;
				}
				return "";
			})
			.join(" ");
	}
	return "";
}

function eventTs(at: unknown): string | undefined {
	if (typeof at === "number") {
		const ms = at > 1e12 ? at : at * 1000;
		return new Date(ms).toISOString();
	}
	if (typeof at === "string" && at) return at;
	return undefined;
}

// Claude Code JSONL sessions: ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl
async function loadClaudeSessions(): Promise<Session[]> {
	const dir = claudeStoreDir();
	if (!existsSync(dir)) return [];
	const out: Session[] = [];
	for await (const rel of new Bun.Glob("**/*.jsonl").scan({ cwd: dir })) {
		const p = join(dir, rel);
		const roles = new Map<string, number>();
		const events: SessionEvent[] = [];
		let title = "";
		let cwd = "";
		let model = "";
		let firstUser = "";
		let lastRole = "";
		let sawUser = false;
		let sawAssistant = false;
		for (const line of (await Bun.file(p).text()).split("\n")) {
			if (!line.trim()) continue;
			let ev: any;
			try { ev = JSON.parse(line); } catch { continue; }
			const t = typeof ev.type === "string" ? ev.type : "";
			if (t === "ai-title" && typeof ev.aiTitle === "string" && ev.aiTitle) title = ev.aiTitle;
			if (!cwd && typeof ev.cwd === "string") cwd = ev.cwd;
			const role = t === "user" ? "user" : t === "assistant" ? "assistant" : t;
			if (!role) continue;
			roles.set(role, (roles.get(role) || 0) + 1);
			const msg = ev.message as Record<string, unknown> | undefined;
			const text = textOf(msg?.content ?? ev.content ?? "");
			if (role === "user") {
				sawUser = true;
				if (!firstUser) firstUser = text.trim().replace(/\s+/g, " ").slice(0, 80);
				lastRole = "user";
			}
			if (role === "assistant") {
				sawAssistant = true;
				lastRole = "assistant";
				if (!model) model = String(msg?.model ?? ev.requestedModel ?? "");
			}
			// api-request rows carry params.model even when a session has no
			// assistant rows yet (sdk smoke probes on pens, 2026-12-15).
			if (!model && t === "api-request" && typeof ev.params?.model === "string") model = ev.params.model;
			events.push({ type: "message", timestamp: eventTs(ev.timestamp), message: { role, content: text.slice(0, 200) } });
		}
		const sid = rel.split("/").pop()!.replace(/\.jsonl$/, "");
		const patterns = runAllPatterns(events, { file: `claude:${sid}`, model, cwd, title: title || firstUser });
		out.push({
			file: `claude:${sid}`,
			events: events.length,
			updatedAt: maxEventTs(events),
			types: roles,
			title: title || firstUser || sid,
			model,
			cwd,
			intent: title || firstUser,
			completed: lastRole === "assistant",
			anomalyScore: (events.length === 0 ? 10 : 0) + (sawUser && !sawAssistant ? 8 : 0) + (lastRole === "assistant" ? 0 : 4),
			patterns,
			phantomTodoCount: 0,
		} satisfies Session);
	}
	return out;
}

export const claudeProvider: ProviderSpec = {
	name: "claude",
	label: "Claude Code",
	load: () => loadClaudeSessions(),
};
