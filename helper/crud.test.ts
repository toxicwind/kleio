// helper/crud.test.ts — CRUD store tests (findings/notes/patterns/reports + scan ingest).
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createRecord,
	updateRecord,
	deleteRecord,
	listRecords,
	upsertPattern,
	scanSessions,
	crudStats,
	resetCrud,
	closeCrud,
} from "./crud-store";
import type { ResolvedSession } from "../providers/types";

const DIR = mkdtempSync(join(tmpdir(), "kleio-crud-"));
process.env.KLEIO_CRUD_DB = join(DIR, "test.db");

function fakeSession(over: Record<string, unknown> = {}): ResolvedSession {
	return {
		file: "test:s1",
		source: "tau",
		title: "Phantom todo completion in test",
		intent: "",
		model: "test-model",
		cwd: "/tmp",
		completed: false,
		events: 12,
		anomalyScore: 0.8,
		phantomTodoCount: 2,
		patterns: [],
		types: new Map(),
		plan: null,
		...over,
	} as unknown as ResolvedSession;
}

beforeAll(() => resetCrud());
afterAll(() => {
	closeCrud();
	rmSync(DIR, { recursive: true, force: true });
});

describe("findings CRUD", () => {
	test("create/list/update/delete", () => {
		const f = createRecord("findings", { session_file: "test:s1", pattern_id: "p1", title: "first" }) as any;
		expect(f.id).toBeGreaterThan(0);
		expect(f.status).toBe("open");
		expect(listRecords("findings", { session_file: "test:s1" }).length).toBe(1);
		const upd = updateRecord("findings", f.id, { status: "resolved" }) as any;
		expect(upd.status).toBe("resolved");
		expect(upd.updated_at >= upd.created_at).toBe(true);
		expect(deleteRecord("findings", f.id)).toBe(true);
		expect(listRecords("findings", { session_file: "test:s1" }).length).toBe(0);
	});
});

describe("patterns", () => {
	test("upsert by name + invalid regex rejected", () => {
		expect(() => upsertPattern({ name: "bad", regex: "[" })).toThrow();
		const p = upsertPattern({ name: "PHANTOM", regex: "phantom", description: "d", severity: "high" }) as any;
		expect(p.name).toBe("PHANTOM");
		const again = upsertPattern({ name: "PHANTOM", regex: "phantom", enabled: 0 }) as any;
		expect(again.id).toBe(p.id);
		expect(again.enabled).toBe(0);
		expect(listRecords("patterns", { enabled: 0 }).length).toBe(1);
	});
});

describe("scan ingest", () => {
	test("idempotent + custom pattern", () => {
		resetCrud();
		upsertPattern({ name: "PHANTOM", regex: "Phantom", severity: "high" });
		const r1 = scanSessions([fakeSession()]);
		expect(r1.created).toBe(3); // phantom + anomaly + custom
		expect(r1.duplicates).toBe(0);
		const r2 = scanSessions([fakeSession()]);
		expect(r2.created).toBe(0);
		expect(r2.duplicates).toBe(3);
		expect(listRecords("findings", { session_file: "test:s1" }).length).toBe(3);
	});
});

describe("notes/reports/stats", () => {
	test("notes + reports + stats", () => {
		const n = createRecord("notes", { session_file: "test:s1", body: "note" }) as any;
		expect(n.author).toBe("kleio");
		updateRecord("notes", n.id, { author: "Main" });
		createRecord("reports", { title: "R1", body: "b" });
		const stats = crudStats();
		expect(stats.findings).toBe(3);
		expect(stats.notes).toBe(1);
		expect(stats.patterns).toBe(1);
		expect(stats.reports).toBe(1);
		expect(deleteRecord("reports", 1)).toBe(true);
	});
});