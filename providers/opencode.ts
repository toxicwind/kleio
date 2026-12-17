// providers/opencode.ts — opencode desktop sessions (SQLite), the missing
// provider for THIS engine (2026-12-17, recon 12172026-opencode).
//
// Reads ~/.local/share/opencode/opencode.db: session_v2 (record: title/slug/
// directory/cost/tokens) + session_part (content histogram: tool/reasoning/
// text). kleio was blind to desktop sessions — a 16M-token session invisible
// to the historian. This provider closes that gap: any seat running opencode
// desktop (snackyslaptop or pens) is auditable wherever the DB is present.
//
// Model truth: per-message modelIDs live in the desktop sync layer (local
// message/part tables are empty); this provider reports the engine id and
// the part histogram — the model census for desktop sessions comes from the
// seat's own log (see verbs/gateway-tally.ts in the recon folder).

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { expandHome } from "./schema";
import type { ProviderSpec, Session } from "./types";

const DB = expandHome(process.env.KLEIO_OPENCODE_DB ?? "~/.local/share/opencode/opencode.db");

async function load(): Promise<Session[]> {
	if (!existsSync(DB)) return [];
	const db = new Database(DB, { readonly: true });
	try {
		const rows = db
			.query(
				`SELECT id, slug, title, directory, cost, tokens_input, tokens_output,
				        datetime(time_created/1000,'unixepoch') AS created,
				        datetime(time_updated/1000,'unixepoch') AS updated
				 FROM session_v2 ORDER BY time_updated DESC LIMIT 500`,
			)
			.all() as Array<Record<string, unknown>>;
		const partQ = db.query(
			`SELECT type, count(*) AS n FROM session_part WHERE session_id = ? GROUP BY type`,
		);
		return rows.map((r) => {
			const parts = partQ.all(String(r.id)) as Array<{ type: string; n: number }>;
			const types = new Map(parts.map((p) => [p.type, p.n] as [string, number]));
			return {
				file: `opencode:${r.id}`,
				events: parts.reduce((n, p) => n + p.n, 0),
				title: String(r.title ?? r.slug ?? r.id),
				model: "opencode-desktop",
				cwd: String(r.directory ?? ""),
				intent: "",
				completed: true,
				anomalyScore: 0,
				patterns: [],
				phantomTodoCount: 0,
				types,
				ts: String(r.updated ?? r.created ?? ""),
			};
		});
	} finally {
		db.close();
	}
}

export const opencodeProvider: ProviderSpec = {
	name: "opencode",
	label: "opencode desktop SQLite",
	load,
};
