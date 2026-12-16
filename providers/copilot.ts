// providers/copilot.ts — VS Code Copilot sessions (~/.copilot/session-state/<uuid>/).
//
// Copilot (agent-host) persists one dir per chat: events.jsonl (the full
// event stream: user.message / assistant.message / tool.* / subagent.* /
// session.*) + session.db (sqlite) + workspace.yaml (cwd/title/branch).
// We index events.jsonl: user_prompts -> intent/title fallback, assistant
// rows -> model/completion, session.error rows -> error patterns.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runAllPatterns } from "../patterns/index";
import type { SessionEvent } from "../patterns/types";
import { expandHome } from "./schema";
import { maxEventTs, type ProviderSpec, Session } from "./types";

const DEFAULT_DIR = "~/.copilot/session-state";

/** Copilot session-state dir: KLEIO_COPILOT_DIR env, else ~/.copilot/session-state. */
export function copilotStoreDir(): string {
	const envDir = process.env.KLEIO_COPILOT_DIR;
	if (envDir) return expandHome(envDir) ?? "";
	return expandHome(DEFAULT_DIR) ?? "";
}

/** All store roots: env override wins alone; else linux store + the
 *  Windows-synced mirror (~/.copilot/session-state-win, scp-synced
 *  2026-12-15: 26 local chats Kleio was blind to). Deduped by chat id. */
export function copilotStoreDirs(): string[] {
	if (process.env.KLEIO_COPILOT_DIR) return [copilotStoreDir()];
	const win = join(copilotStoreDir(), "..", "session-state-win");
	return [copilotStoreDir(), win];
}

function textOf(v: unknown): string {
	if (typeof v === "string") return v.replace(/\s+/g, " ").trim();
	if (v && typeof v === "object") {
		const o = v as Record<string, unknown>;
		for (const k of ["content", "text", "message"]) {
			if (typeof o[k] === "string") return (o[k] as string).replace(/\s+/g, " ").trim();
		}
	}
	return "";
}

function yamlField(yaml: string, key: string): string {
	const m = yaml.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
	return m ? m[1].trim() : "";
}

async function loadCopilotSessions(): Promise<Session[]> {
	const out: Session[] = [];
	const seen = new Set<string>();
	for (const dir of copilotStoreDirs()) {
	if (!existsSync(dir)) continue;
	for await (const rel of new Bun.Glob("*/events.jsonl").scan({ cwd: dir })) {
		const chatId = rel.split("/")[0];
		if (seen.has(chatId)) continue;
		seen.add(chatId);
		const evPath = join(dir, rel);
		const chatDir = join(dir, rel.split("/")[0]);
		const roles = new Map<string, number>();
		const events: SessionEvent[] = [];
		let title = "";
		let cwd = "";
		let model = "";
		let firstUser = "";
		let lastRole = "";
		let sawUser = false;
		let sawAssistant = false;
		let errors = 0;
		try {
			const y = readFileSync(join(chatDir, "workspace.yaml"), "utf8");
			cwd = yamlField(y, "cwd");
			const nm = y.match(/^name:\s*\|\-\s*\n((?:\s+.*\n?)+)/m);
			if (nm) title = nm[1].split("\n").map((l) => l.trim()).join(" ").slice(0, 120);
			else title = yamlField(y, "name").slice(0, 120);
		} catch { /* workspace.yaml optional */ }
		for (const line of (await Bun.file(evPath).text()).split("\n")) {
			if (!line.trim()) continue;
			let e: any;
			try { e = JSON.parse(line); } catch { continue; }
			const t = typeof e.type === "string" ? e.type : "";
			const data = (e.data ?? {}) as Record<string, unknown>;
			if (t === "user.message") {
				sawUser = true;
				roles.set("user", (roles.get("user") ?? 0) + 1);
				if (!firstUser) firstUser = textOf(data.content ?? data.text ?? data).slice(0, 80);
				lastRole = "user";
				events.push({ type: "message", timestamp: typeof e.timestamp === "string" ? e.timestamp : undefined, message: { role: "user", content: textOf(data.content ?? data.text ?? data).slice(0, 200) } });
			} else if (t === "assistant.message") {
				sawAssistant = true;
				roles.set("assistant", (roles.get("assistant") ?? 0) + 1);
				if (!model && typeof data.model === "string") model = data.model;
				lastRole = "assistant";
				events.push({ type: "message", timestamp: typeof e.timestamp === "string" ? e.timestamp : undefined, message: { role: "assistant", content: textOf(data.content ?? data.text ?? data).slice(0, 200) } });
			} else if (t === "session.error") {
				errors++;
				roles.set("error", (roles.get("error") ?? 0) + 1);
				events.push({ type: "message", timestamp: typeof e.timestamp === "string" ? e.timestamp : undefined, message: { role: "toolResult", content: ("session.error: " + textOf(data.message ?? data)).slice(0, 200) } });
			} else if (t.startsWith("tool.execution_")) {
				roles.set("tool", (roles.get("tool") ?? 0) + 1);
			} else if (t.startsWith("subagent.")) {
				roles.set(t, (roles.get(t) ?? 0) + 1);
			}
		}
		const sid = rel.split("/")[0];
		const patterns = runAllPatterns(events, { file: `copilot:${sid}`, model, cwd, title: title || firstUser });
		out.push({
			file: `copilot:${sid}`,
			events: events.length,
			updatedAt: maxEventTs(events),
			types: roles,
			title: title || firstUser || sid,
			model,
			cwd,
			intent: firstUser || title,
			completed: lastRole === "assistant" && errors === 0,
			anomalyScore: (events.length === 0 ? 10 : 0) + (sawUser && !sawAssistant ? 8 : 0) + errors * 2 + (lastRole === "assistant" ? 0 : 4),
			patterns,
			phantomTodoCount: 0,
		});
	}
	}
	return out;
}

export const copilotProvider: ProviderSpec = {
	name: "copilot",
	label: "VS Code Copilot",
	load: () => loadCopilotSessions(),
};
