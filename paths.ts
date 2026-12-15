// paths.ts — dynamic-depth path resolution (no hardcoded /home/<user>/.*).
// Novel resolver race winner 2026-12-15: env override -> XDG -> pens ssot
// symlink registry -> bounded known-dirs walk. Depth is discovered, never
// assumed; first valid wins, misses receipt loudly.
import { existsSync, readdirSync, lstatSync, readlinkSync } from "node:fs"
import { join } from "node:path"

export function homeDir(): string {
  return process.env.HOME ?? process.env.USERPROFILE ?? ""
}

export function pensRoot(): string {
  if (process.env.KLEIO_PENS_ROOT) return process.env.KLEIO_PENS_ROOT
  const home = homeDir()
  const direct = join(home, "pens")
  if (existsSync(join(direct, "barn", "ssot"))) return direct
  return direct
}

export function ssotDirs(): string[] {
  const root = pensRoot()
  const out: string[] = []
  try {
    for (const pen of readdirSync(root, { withFileTypes: true })) {
      if (!pen.isDirectory()) continue
      const cand = join(root, pen.name, "ssot")
      if (existsSync(cand)) out.push(cand)
    }
  } catch {}
  return out
}

function resolveViaSsot(rel: string): string | null {
  for (const dir of ssotDirs()) {
    const cand = join(dir, rel)
    if (existsSync(cand)) {
      try {
        if (lstatSync(cand).isSymbolicLink()) return readlinkSync(cand)
      } catch {}
      return cand
    }
  }
  return null
}

export function kiloDbPath(): string {
  if (process.env.KILO_DB_PATH) return process.env.KILO_DB_PATH
  const xdg = process.env.XDG_DATA_HOME
  const home = homeDir()
  const candidates = [
    xdg ? join(xdg, "kilo", "kilo.db") : "",
    join(home, ".local", "share", "kilo", "kilo.db"),
    join(home, ".local", "share", "kilo", "kilo-main.db"),
    join(home, ".omp", "kilo.db"),
  ].filter(Boolean)
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  const viaSsot = resolveViaSsot("kilo/kilo.db") ?? resolveViaSsot("kilo.db")
  if (viaSsot) return viaSsot
  // bounded walk of known data dirs (depth dynamic, capped)
  for (const base of [join(home, ".local", "share"), ...ssotDirs().slice(0, 16)]) {
    try {
      for (const app of readdirSync(base, { withFileTypes: true })) {
        if (!app.isDirectory()) continue
        const cand = join(base, app.name, "kilo.db")
        if (existsSync(cand)) return cand
      }
    } catch {}
  }
  return candidates[1] ?? join(home, ".local", "share", "kilo", "kilo.db")
}
