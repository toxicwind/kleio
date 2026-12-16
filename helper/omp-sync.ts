// helper/omp-sync.ts — refresh the pens-side omp store snapshot.
//
// Omp sessions live on the workstation (~/.omp/agent). Kleio runs on
// pens, so this helper rsyncs a snapshot (transcripts.db, history.db,
// sessions/) to ~/.omp/agent-snapshot/ on pens, where the omp provider
// reads it via KLEIO_OMP_DIR. On-demand only — run manually or before
// an audit; never a daemon.
//
// Usage (workstation):
//   bun helper/omp-sync.ts [--host pens] [--dest ~/.omp/agent-snapshot]

import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const get = (flag: string, dflt: string) => {
	const i = argv.indexOf(flag);
	return i !== -1 && argv[i + 1] ? argv[i + 1] : dflt;
};

const host = get("--host", "pens");
const dest = get("--dest", "~/.omp/agent-snapshot");
const src = join(homedir(), ".omp", "agent");

console.log(`omp-sync: ${src} -> ${host}:${dest}`);
// mkdir dest on pens first (scp/rsync need it to exist)
spawnSync("ssh", [host, `mkdir -p ${dest}/sessions`], { stdio: "inherit", timeout: 60_000 });
// DBs via scp (Windows rsync misreads C:\ paths as remote).
for (const db of ["transcripts.db", "history.db"]) {
	const r = spawnSync("scp", [join(src, db), `${host}:${dest}/${db}`], {
		stdio: "inherit",
		timeout: 300_000,
	});
	if (r.status !== 0) {
		console.error(`omp-sync: scp ${db} failed (exit ${r.status})`);
		process.exit(1);
	}
}
// sessions/ JSONL is the provider's fallback only; transcripts.db is
// primary. Sync just the top-level .jsonl files (skip blob stores).
const jsonl = spawnSync(
	"ssh",
	[host, `mkdir -p ${dest}/sessions`],
	{ stdio: "inherit", timeout: 60_000 },
);
void jsonl;
const files: string[] = [];
for await (const rel of new Bun.Glob("**/*.jsonl").scan({ cwd: join(src, "sessions") })) {
	files.push(join(src, "sessions", rel));
}
console.log(`omp-sync: ${files.length} session jsonl files`);
for (const f of files) {
	const rel = f.slice(src.length + 1).replace(/\\/g, "/");
	const dir = rel.slice(0, rel.lastIndexOf("/"));
	spawnSync("ssh", [host, `mkdir -p ${dest}/${dir}`], { stdio: "ignore", timeout: 60_000 });
	const r = spawnSync("scp", [f, `${host}:${dest}/${rel}`], {
		stdio: "inherit",
		timeout: 120_000,
	});
	if (r.status !== 0) {
		console.error(`omp-sync: scp ${rel} failed (exit ${r.status})`);
		process.exit(1);
	}
}
console.log("omp-sync: done — restart kleio-web (pitchfork) to pick up the snapshot.");
