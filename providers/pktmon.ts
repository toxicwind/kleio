// providers/pktmon.ts — pktmon network-capture session provider.
// Kleio treats the live pktmon capture (laptop Windows, via network) as a
// session source: each .etl/.pcapng capture on the far host becomes a
// "session" with packet-event counts. Transport-agnostic: local dir scan,
// SMB (P:), or HTTP shim on the far host — first valid wins (paths.ts race).

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ProviderSpec, Session } from "./types";

export interface PktmonConfig {
  /** Capture dirs to scan (local, SMB, or ssot-resolved). */
  dirs: string[];
  /** Optional HTTP shim base on the capture host, e.g. http://HOST:PORT/captures */
  httpBase?: string;
}

export function pktmonDirs(cfg?: Partial<PktmonConfig>): string[] {
  const dirs: string[] = [];
  const env = process.env.KLEIO_PKTMON_DIRS;
  if (env) dirs.push(...env.split(";").map((s) => s.trim()).filter(Boolean));
  if (process.env.KLEIO_PKTMON_HTTP) cfg = { ...(cfg ?? {}), httpBase: process.env.KLEIO_PKTMON_HTTP };
  dirs.push(
    "C:\\dev\\control-plane\\captures",
    "C:\\dev\\control-plane",
    join(process.env.USERPROFILE ?? "", ".kleio", "captures"),
  );
  const seen = new Set<string>();
  return dirs.filter((d) => d && !seen.has(d) && seen.add(d));
}

function sessionFromFile(file: string, size: number, mtime: Date): Session {
  const name = file.split(/[\\/]/).pop() ?? file;
  return {
    file,
    events: Math.max(0, Math.floor(size / 1024)),
    title: `pktmon ${name}`,
    model: "pktmon",
    cwd: file.slice(0, file.lastIndexOf("\\")),
    intent: "network capture",
    completed: false,
    anomalyScore: size > 512 * 1024 * 1024 ? 0.5 : 0,
    patterns: [],
    phantomTodoCount: 0,
    types: new Map([["capture", 1]]),
  };
}

export const pktmonProvider: ProviderSpec = {
  name: "pktmon" as never,
  label: "Pktmon (Windows capture)",
  async load(): Promise<Session[]> {
    const out: Session[] = [];
    for (const dir of pktmonDirs()) {
      try {
        if (!existsSync(dir)) continue;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          if (!/\.(etl|pcapng|pcap)$/i.test(entry.name)) continue;
          const full = join(dir, entry.name);
          const st = statSync(full);
          out.push(sessionFromFile(full, st.size, st.mtime));
        }
      } catch (e) {
        console.error(`[kleio:pktmon] scan ${dir} failed: ${String(e).slice(0, 160)}`);
      }
    }
    const httpBase = process.env.KLEIO_PKTMON_HTTP;
    if (httpBase) {
      try {
        const res = await fetch(httpBase.replace(/\/$/, "") + "/list");
        if (res.ok) {
          const list = (await res.json()) as Array<{ file: string; size?: number }>;
          for (const c of list) out.push(sessionFromFile(c.file, c.size ?? 0, new Date()));
        }
      } catch (e) {
        console.error(`[kleio:pktmon] http ${httpBase} failed: ${String(e).slice(0, 160)}`);
      }
    }
    return out;
  },
};
