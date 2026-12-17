#!/usr/bin/env bun
// mcp-crud.ts — stdio MCP server for the kleio write surface + streaming truth.
// The read-only historian (mcp-server.ts, thresher :25127) keeps its 18 tools;
// this server adds the CRUD verbs and /stream-truth as MCP tools so any MCP
// client can write findings and verify HTTP streaming calls. Additive file.
// osint-meta recon lane, 2026-12-17.
import { join } from "node:path";
import { openCrud, noteCreate, noteGet, noteList, noteUpdate, noteDelete, streamTruth } from "./web/crud-store";

const db = openCrud();
const DEFAULT_OPENCODE_DB =
	process.env.KLEIO_OPENCODE_DB ??
	join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".local", "share", "opencode", "opencode.db");

const TOOLS = [
	{
		name: "kleio_crud_create",
		description: "Create a session note/finding/annotation in the kleio-crud store. Full CRUD create verb.",
		inputSchema: {
			type: "object",
			properties: {
				session: { type: "string", description: "session id or substring to attach to" },
				kind: { type: "string", description: "note | finding | annotation | verdict (default note)" },
				body: { type: "string" },
				tags: { type: "string", description: "comma-separated tags" },
			},
			required: ["body"],
		},
		run: (a: Record<string, unknown>) => ({
			ok: true,
			note: noteCreate(db, { session: String(a.session ?? ""), kind: String(a.kind ?? "note"), body: String(a.body ?? ""), tags: String(a.tags ?? "") }),
		}),
	},
	{
		name: "kleio_crud_read",
		description: "Read one note by id, or list notes filtered by session/kind/q. Full CRUD read verb.",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string" },
				session: { type: "string" },
				kind: { type: "string" },
				q: { type: "string" },
				limit: { type: "number" },
			},
			required: [],
		},
		run: (a: Record<string, unknown>) => {
			if (a.id) {
				const n = noteGet(db, String(a.id));
				return n ? { ok: true, note: n } : { ok: false, error: "not found" };
			}
			return { ok: true, notes: noteList(db, { session: a.session as string | undefined, kind: a.kind as string | undefined, q: a.q as string | undefined, limit: Number(a.limit ?? 100) }) };
		},
	},
	{
		name: "kleio_crud_update",
		description: "Update a note's session/kind/body/tags. Full CRUD update verb.",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string" }, session: { type: "string" }, kind: { type: "string" }, body: { type: "string" }, tags: { type: "string" } },
			required: ["id"],
		},
		run: (a: Record<string, unknown>) => {
			const n = noteUpdate(db, String(a.id ?? ""), {
				session: a.session as string | undefined,
				kind: a.kind as string | undefined,
				body: a.body as string | undefined,
				tags: a.tags as string | undefined,
			});
			return n ? { ok: true, note: n } : { ok: false, error: "not found" };
		},
	},
	{
		name: "kleio_crud_delete",
		description: "Delete a note by id. Full CRUD delete verb.",
		inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
		run: (a: Record<string, unknown>) => ({ ok: noteDelete(db, String(a.id ?? "")), deleted: String(a.id ?? "") }),
	},
	{
		name: "kleio_stream_truth",
		description:
			"Verify actual HTTP streaming calls for a session from opencode.db (read-only): per-assistant-row ttft/stream/total deltas + model census. The DB is the only surface that can prove streaming.",
		inputSchema: {
			type: "object",
			properties: { session: { type: "string" }, db: { type: "string" } },
			required: ["session"],
		},
		run: (a: Record<string, unknown>) => {
			try {
				return { ok: true, ...streamTruth(String(a.db ?? DEFAULT_OPENCODE_DB), String(a.session ?? "")) };
			} catch (e) {
				return { ok: false, error: String((e as Error).message).slice(0, 300) };
			}
		},
	},
];

function reply(id: unknown, result: unknown) {
	return JSON.stringify({ jsonrpc: "2.0", id, result });
}
function replyErr(id: unknown, code: number, message: string) {
	return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

const buf: string[] = [];
let pending = "";
process.stdin.on("data", (chunk) => {
	pending += chunk.toString();
	let nl: number;
	while ((nl = pending.indexOf("\n")) >= 0) {
		const line = pending.slice(0, nl).trim();
		pending = pending.slice(nl + 1);
		if (!line) continue;
		let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
		try {
			msg = JSON.parse(line);
		} catch {
			continue;
		}
		const id = msg.id;
		if (msg.method === "initialize") {
			process.stdout.write(reply(id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "kleio-crud", version: "0.1.0" } }) + "\n");
		} else if (msg.method === "tools/list") {
			process.stdout.write(reply(id, { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) }) + "\n");
		} else if (msg.method === "tools/call") {
			const name = String(msg.params?.name ?? "");
			const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
			const t = TOOLS.find((x) => x.name === name);
			if (!t) {
				process.stdout.write(replyErr(id, -32601, `unknown tool ${name}`) + "\n");
				continue;
			}
			try {
				const out = t.run(args);
				process.stdout.write(reply(id, { content: [{ type: "text", text: JSON.stringify(out) }] }) + "\n");
			} catch (e) {
				process.stdout.write(replyErr(id, -32603, String((e as Error).message)) + "\n");
			}
		} else if (msg.method === "notifications/initialized" || msg.method === "ping") {
			// no response needed for notifications; ping gets an empty result
			if (msg.method === "ping" && id !== undefined) process.stdout.write(reply(id, {}) + "\n");
		} else if (id !== undefined) {
			process.stdout.write(replyErr(id, -32601, `method not found: ${msg.method}`) + "\n");
		}
	}
});
process.stdin.on("end", () => {
	void buf;
	process.exit(0);
});
console.error("kleio-crud mcp stdio server ready");