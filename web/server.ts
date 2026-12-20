#!/usr/bin/env bun
// kleio web — session historian dashboard (Bun.serve, zero deps).
// Run: bun web/server.ts   (port KLEIO_WEB_PORT, default 25298)
// Data: providers/registry loadAllSessions (tau+kappa+kilo+omp), cached 30s.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { failureLoops } from "../helper/analysis";
import { loadAllSessions } from "../providers/registry";
import { rawTauEvents, SESSIONS_DIRS } from "../providers/tau-jsonl";
import { ompStoreDir } from "../providers/omp";
import {
  embedSections,
  loadRawEvents,
  sectionEvents,
  tagSections,
} from "../helper/microctx";
import type { ResolvedSession } from "../providers/types";
import { dbHealth, hostLag } from "../lag";
import {
	crudStats,
	createRecord,
	deleteRecord,
	getRecord,
	listRecords,
	scanSessions,
	updateRecord,
	type CrudTable,
} from "../helper/crud-store";

const PORT = Number(process.env.KLEIO_WEB_PORT ?? 25298);
const HOME = process.env.HOME || "/home/toxic";
const INDEX = join(import.meta.dir, "index.html");

const CACHE_TTL_MS = 30_000;
let cache: { at: number; sessions: ResolvedSession[] } | null = null;
let inflight: Promise<ResolvedSession[]> | null = null;

function refreshSessions(): Promise<ResolvedSession[]> {
  if (inflight) return inflight;
  inflight = loadAllSessions()
    .then((s) => {
      cache = { at: Date.now(), sessions: s };
      return s;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

async function sessions(refresh = false): Promise<ResolvedSession[]> {
  if (refresh) return refreshSessions();
  if (cache) {
    if (Date.now() - cache.at >= CACHE_TTL_MS) {
      // Stale-while-revalidate: serve live cached data immediately, refresh in background.
      void refreshSessions();
    }
    return cache.sessions;
  }
  return refreshSessions();
}

// Pre-warm on startup so the first /api/overview hit doesn't block for ~7s.
void refreshSessions();

function storeExists(src: string): boolean {
  switch (src) {
    case "tau": return SESSIONS_DIRS.some((d) => existsSync(d));
    case "kappa": return existsSync(`${HOME}/.local/share/kappa/kappa.db`) || existsSync(`${HOME}/.local/share/kappa/kappa-main.db`);
    case "kilo": return existsSync(`${HOME}/.local/share/kilo/kilo.db`);
    case "omp": { const d = ompStoreDir(); return existsSync(`${d}/transcripts.db`) || existsSync(`${d}/sessions`) || existsSync(`${d}/agent.db`); }
    default: return false;
  }
}

function sourceOf(s: ResolvedSession): string {
  return s.source ?? (s.file.startsWith("kappa:") ? "kappa" : s.file.startsWith("kilo:") ? "kilo" : s.file.startsWith("omp:") ? "omp" : "tau");
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

Bun.serve({
  port: PORT,
  // microctx tag runs one completion per section (~5s each); allow long polls.
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(Bun.file(INDEX), { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/api/overview") {
      const all = await sessions(url.searchParams.has("refresh"));
      const bySource: Record<string, { count: number; store: boolean }> = {};
      for (const src of ["tau", "kappa", "kilo", "omp"]) {
        bySource[src] = { count: all.filter((s) => sourceOf(s) === src).length, store: storeExists(src) };
      }
      const patternCounts = new Map<string, number>();
      for (const s of all) for (const p of s.patterns) patternCounts.set(p.name, (patternCounts.get(p.name) ?? 0) + 1);
      return json({
        totalFiles: all.length,
        totalEvents: all.reduce((n, s) => n + s.events, 0),
        completed: all.filter((s) => s.completed).length,
        phantomSessions: all.filter((s) => s.phantomTodoCount > 0).length,
        phantomTodos: all.reduce((n, s) => n + s.phantomTodoCount, 0),
        bySource,
        patterns: [...patternCounts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
        failures: failureLoops(all),
        generatedAt: new Date().toISOString(),
      });
    }
    if (url.pathname === "/api/lag") {
      return json(hostLag());
    }
    if (url.pathname === "/api/dbhealth") {
      return json(dbHealth(url.searchParams.get("full") === "1"));
    }
    if (url.pathname === "/api/sessions") {
      const all = await sessions(url.searchParams.has("refresh"));
      const src = url.searchParams.get("source");
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const comp = url.searchParams.get("completed");
      const rows = all.filter((s) => {
        if (src && sourceOf(s) !== src) return false;
        if (comp === "true" && !s.completed) return false;
        if (comp === "false" && s.completed) return false;
        if (q && !`${s.file} ${s.title} ${s.intent} ${s.model} ${s.cwd}`.toLowerCase().includes(q)) return false;
        return true;
      });
      const sorted = [...rows].sort((a, b) => String(b.ts ?? "").localeCompare(String(a.ts ?? "")));
      return json(sorted.map((s) => ({
        file: s.file, source: sourceOf(s), events: s.events, title: s.title, model: s.model,
        cwd: s.cwd, intent: s.intent, completed: s.completed, anomalyScore: s.anomalyScore,
        phantomTodoCount: s.phantomTodoCount, patterns: s.patterns.map((p) => p.name),
        ts: s.ts ?? s.updatedAt ?? null,
        updatedAt: s.updatedAt ?? s.ts ?? null,
        plan: s.plan ?? null,
      })));
    }
    if (url.pathname === "/api/microctx") {
      const file = url.searchParams.get("file") ?? "";
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 40) || 40, 200);
      const wantEmbed = url.searchParams.has("embed");
      const wantTag = url.searchParams.has("tag");
      try {
        const events = await loadRawEvents(file);
        if (!events) return json({ error: "no raw events for session" }, 404);
        let sections = sectionEvents(events);
        if (limit > 0) sections = sections.slice(0, limit);
        const meta: Record<string, unknown> = { file, sections: sections.length };
        if (wantEmbed) {
          try {
            const r = await embedSections(sections);
            meta.embedDim = r.dim;
            meta.embedModel = r.model;
          } catch (e) {
            meta.embedError = String((e as Error).message).slice(0, 200);
          }
        }
        if (wantTag) await tagSections(sections, limit);
        return json({ ok: true, meta, sections });
      } catch (e) {
        return json({ error: String((e as Error).message).slice(0, 300) }, 500);
      }
    }
    if (url.pathname === "/api/session") {
      const file = url.searchParams.get("file") ?? "";
      const all = await sessions();
      const s = all.find((x) => x.file === file);
      if (!s) return json({ error: "session not found" }, 404);
      let events: unknown[] = [];
      if (file.startsWith("omp:")) {
        events = (await loadRawEvents(file)) ?? [];
      } else if (!file.startsWith("kappa:") && !file.startsWith("kilo:")) {
        events = (await rawTauEvents(file)) ?? [];
      }
      return json({
        file: s.file, source: sourceOf(s), title: s.title, model: s.model, cwd: s.cwd,
        intent: s.intent, completed: s.completed, anomalyScore: s.anomalyScore,
        phantomTodoCount: s.phantomTodoCount, types: Object.fromEntries(s.types),
        patterns: s.patterns, plan: s.plan ?? null,
        events: events.slice(0, 400),
        eventsTruncated: events.length > 400,
      });
    }
    if (url.pathname.startsWith("/api/crud")) {
      try {
        if (req.method === "GET" && url.pathname === "/api/crud/stats") {
          return json({ ok: true, stats: crudStats() });
        }
        const table = url.searchParams.get("table") ?? "";
        const valid = ["findings", "notes", "patterns", "reports"];
        if (!valid.includes(table)) return json({ error: "table must be findings|notes|patterns|reports" }, 400);
        if (req.method === "GET") {
          if (url.pathname === "/api/crud/list") {
            const limit = Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, 1000);
            return json({ ok: true, records: listRecords(table as CrudTable, { status: url.searchParams.get("status") ?? undefined, session_file: url.searchParams.get("session_file") ?? undefined, enabled: url.searchParams.get("enabled") === null ? undefined : Number(url.searchParams.get("enabled")), limit }) });
          }
          if (url.pathname === "/api/crud/get") {
            const id = Number(url.searchParams.get("id"));
            return json({ ok: true, record: getRecord(table as CrudTable, id) });
          }
        }
        if (req.method === "POST") {
          const body = (await req.json()) as Record<string, unknown>;
          if (url.pathname === "/api/crud/create") return json({ ok: true, record: createRecord(table as CrudTable, body) }, 201);
          if (url.pathname === "/api/crud/update") {
            const id = Number(body.id);
            const patch = { ...body };
            delete patch.table;
            delete patch.id;
            return json({ ok: true, record: updateRecord(table as CrudTable, id, patch) });
          }
          if (url.pathname === "/api/crud/delete") return json({ ok: true, deleted: deleteRecord(table as CrudTable, Number(body.id)) });
          if (url.pathname === "/api/crud/scan") {
            const all = await sessions();
            return json({ ok: true, ...scanSessions(all as unknown as Parameters<typeof scanSessions>[0], { minAnomaly: Number(body.minAnomaly ?? 0.5), limit: Number(body.limit ?? 500) }) });
          }
        }
        return json({ error: "crud endpoint not found" }, 404);
      } catch (e) {
        return json({ error: String((e as Error).message).slice(0, 300) }, 500);
      }
    }
    return json({ error: "not found" }, 404);
  },
});

console.log(`kleio web listening on http://0.0.0.0:${PORT}`);
