// kleio lag collector — host metrics (pens local) + kilo DB health.
// Modularized 2026-12-15: one owner for lag surface; mcp-server tools call here.
import { Database } from "bun:sqlite"
import { readFileSync } from "node:fs"
import { kiloDbPath } from "./paths";

const KILO_DB = kiloDbPath();

export function hostLag(): Record<string, unknown> {
  const load = readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/).slice(0, 3).join(" ")
  const mem = readFileSync("/proc/meminfo", "utf8")
  const totalKb = Number(/MemTotal:\s+(\d+)/.exec(mem)?.[1] ?? 0)
  const availKb = Number(/MemAvailable:\s+(\d+)/.exec(mem)?.[1] ?? 0)
  let gpu = "n/a"
  try {
    const r = Bun.spawnSync(["nvidia-smi", "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader"])
    gpu = new TextDecoder().decode(r.stdout).trim().split("\n")[0] ?? "n/a"
  } catch {}
  return {
    host: "pens",
    ts: new Date().toISOString(),
    loadavg: load,
    ram_gb: `${((totalKb - availKb) / 1048576).toFixed(1)}/${(totalKb / 1048576).toFixed(1)}`,
    gpu,
    users: Bun.spawnSync(["bash", "-lc", "who | wc -l"]).stdout.toString().trim(),
  }
}

export function dbHealth(full = false): Record<string, unknown> {
  const t0 = Date.now()
  const db = new Database(KILO_DB, { readonly: true })
  const sizeResp = db.query("PRAGMA page_count").get() as { page_count: number }
  const pageSize = db.query("PRAGMA page_size").get() as { page_size: number }
  const journal = db.query("PRAGMA journal_mode").get() as { journal_mode: string }
  const counts = db.query(
    "SELECT (SELECT count(*) FROM session) AS sessions, (SELECT count(*) FROM message) AS messages, (SELECT count(*) FROM part) AS parts, (SELECT count(*) FROM event) AS events",
  ).get() as Record<string, unknown>
  const hist = full
    ? (db.query(
        "SELECT type, count(*) AS c, round(sum(length(data))/1048576.0) AS mb FROM event GROUP BY type ORDER BY mb DESC LIMIT 6",
      ).all() as Array<Record<string, unknown>>)
    : []
  db.close()
  const dbGb = ((sizeResp.page_count * pageSize.page_size) / 1073741824).toFixed(2)
  const topType = hist[0] ? `${String(hist[0].type)} (${String(hist[0].mb)} MB)` : null
  return {
    host: "pens",
    ts: new Date().toISOString(),
    db_gb: dbGb,
    journal_mode: journal.journal_mode,
    counts,
    top_event_types: hist,
    histogram_scanned: full,
    histogram_ms: Date.now() - t0,
    diagnosis: topType
      ? `largest event type: ${topType}`
      : `fast summary (${dbGb} GB, ${journal.journal_mode}); pass ?full=1 to scan event payload histogram`,
  }
}
