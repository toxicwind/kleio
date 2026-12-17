#!/usr/bin/env bun
// web/crud.ts — kleio-crud: the write surface + streaming truth for the
// session historian. Additive service (own port, own store); no existing
// kleio file is modified. osint-meta recon lane, 2026-12-17.
//
//   GET    /health
//   POST   /notes            {session,kind,body,tags}
//   GET    /notes?session=&kind=&q=&limit=
//   GET    /notes/:id
//   PUT    /notes/:id        {session?,kind?,body?,tags?}
//   DELETE /notes/:id
//   GET    /stream-truth?session=<substr>&db=<path>
//
// /stream-truth is the DB-verifies-streaming piece: per-assistant-row HTTP
// streaming deltas (ttft/stream/total) computed read-only from opencode.db
// session_message. Default db: KLEIO_OPENCODE_DB or ~/.local/share/opencode/opencode.db.
import { join } from "node:path";
import { openCrud, noteCreate, noteGet, noteList, noteUpdate, noteDelete, streamTruth } from "./crud-store";

const PORT = Number(process.env.KLEIO_CRUD_PORT ?? 25299);
const db = openCrud();

const DEFAULT_OPENCODE_DB =
	process.env.KLEIO_OPENCODE_DB ??
	join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".local", "share", "opencode", "opencode.db");

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body, null, 1), {
		status,
		headers: { "content-type": "application/json" },
	});
}

Bun.serve({
	port: PORT,
	hostname: "127.0.0.1",
	async fetch(req) {
		const url = new URL(req.url);
		const p = url.pathname;
		if (req.method === "GET" && p === "/health") {
			return json({ ok: true, service: "kleio-crud", port: PORT, store: process.env.KLEIO_CRUD_DB ?? "default" });
		}
		if (p === "/notes") {
			if (req.method === "POST") {
				let b: Record<string, unknown>;
				try {
					b = (await req.json()) as Record<string, unknown>;
				} catch {
					return json({ ok: false, error: "json body required" }, 400);
				}
				const body = String(b.body ?? "");
				if (!body.trim()) return json({ ok: false, error: "body required" }, 400);
				return json({ ok: true, note: noteCreate(db, { session: String(b.session ?? ""), kind: String(b.kind ?? "note"), body, tags: String(b.tags ?? "") }) }, 201);
			}
			if (req.method === "GET") {
				return json({
					ok: true,
					notes: noteList(db, {
						session: url.searchParams.get("session") ?? undefined,
						kind: url.searchParams.get("kind") ?? undefined,
						q: url.searchParams.get("q") ?? undefined,
						limit: Number(url.searchParams.get("limit") ?? 100),
					}),
				});
			}
			return json({ ok: false, error: "method not allowed" }, 405);
		}
		const m = p.match(/^\/notes\/([^/]+)$/);
		if (m) {
			const id = decodeURIComponent(m[1]!);
			if (req.method === "GET") {
				const n = noteGet(db, id);
				return n ? json({ ok: true, note: n }) : json({ ok: false, error: "not found" }, 404);
			}
			if (req.method === "PUT") {
				let b: Record<string, unknown>;
				try {
					b = (await req.json()) as Record<string, unknown>;
				} catch {
					return json({ ok: false, error: "json body required" }, 400);
				}
				const n = noteUpdate(db, id, {
					session: b.session === undefined ? undefined : String(b.session),
					kind: b.kind === undefined ? undefined : String(b.kind),
					body: b.body === undefined ? undefined : String(b.body),
					tags: b.tags === undefined ? undefined : String(b.tags),
				});
				return n ? json({ ok: true, note: n }) : json({ ok: false, error: "not found" }, 404);
			}
			if (req.method === "DELETE") {
				const ok = noteDelete(db, id);
				return ok ? json({ ok: true, deleted: id }) : json({ ok: false, error: "not found" }, 404);
			}
			return json({ ok: false, error: "method not allowed" }, 405);
		}
		if (req.method === "GET" && p === "/stream-truth") {
			const substr = url.searchParams.get("session") ?? "";
			const dbPath = url.searchParams.get("db") ?? DEFAULT_OPENCODE_DB;
			if (!substr) return json({ ok: false, error: "session= required" }, 400);
			try {
				return json({ ok: true, ...streamTruth(dbPath, substr) });
			} catch (e) {
				return json({ ok: false, error: String((e as Error).message).slice(0, 300), db: dbPath }, 500);
			}
		}
		return json({ error: "not found" }, 404);
	},
});

console.log(`kleio-crud listening on 127.0.0.1:${PORT} store=${process.env.KLEIO_CRUD_DB ?? "default"}`);