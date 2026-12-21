// helper/microctx.ts — per-prompt micro-context reconstruction.
//
// For one session, splits the event stream at each user prompt and
// collects the agent actions (assistant/tool) between prompts, with
// timestamps. Each section is embedded (fluxling embed) and tagged
// ("what is this section?" — fluxling ask, one completion per section).
//
// On-demand only: run via CLI, MCP kleio_microctx, or the dashboard
// drawer button. Never a daemon.
//
// Usage:
//   bun helper/microctx.ts --file omp:<session_id> [--tag] [--embed] [--limit N] [--out f.json]
//   bun helper/microctx.ts --file <tau-relpath> [--tag] [--embed]

import { spawn } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rawTauEvents } from "../providers/tau-jsonl";
import { rawOmpEvents } from "../providers/omp";
import type { SessionEvent } from "../patterns/types";

const FLUXLING_BIN =
	process.env.FLUXLING_BIN ??
	join(process.env.HOME || "", "pens/flux/product/fluxling/bin/fluxling.ts");

export interface MicroSection {
	index: number;
	prompt: string;
	promptAt: string;
	actions: Array<{ at: string; role: string; text: string }>;
	tag?: string;
	embedDim?: number;
	embedPreview?: number[];
}

function textOf(e: SessionEvent): string {
	const c = e.message?.content;
	if (typeof c === "string") return c;
	if (Array.isArray(c))
		return c
			.map((x) =>
				typeof x === "string"
					? x
					: typeof (x as { text?: unknown })?.text === "string"
						? ((x as { text: string }).text as string)
						: "",
			)
			.join(" ");
	return "";
}

function tsOf(e: SessionEvent): string {
	return e.timestamp ?? "";
}

/** Split events into per-prompt sections. */
export function sectionEvents(events: SessionEvent[]): MicroSection[] {
	const sections: MicroSection[] = [];
	let cur: MicroSection | null = null;
	for (const e of events) {
		const role = e.message?.role ?? "";
		const text = textOf(e).trim();
		if (role === "user") {
			cur = {
				index: sections.length,
				prompt: text.slice(0, 500),
				promptAt: tsOf(e),
				actions: [],
			};
			sections.push(cur);
			continue;
		}
		if (!cur) continue;
		if (!text) continue;
		cur.actions.push({ at: tsOf(e), role, text: text.slice(0, 300) });
	}
	return sections;
}

function runFluxling(args: string[], timeoutMs = 180_000): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("bun", [FLUXLING_BIN, ...args], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`fluxling ${args[0]} timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(out);
			else reject(new Error(`fluxling ${args[0]} exit ${code}: ${err.trim().slice(0, 300)}`));
		});
	});
}

/** Embed all section texts in one batch call (temp file, one text per line). */
export async function embedSections(
	sections: MicroSection[],
): Promise<{ dim: number; model: string }> {
	const texts = sections.map(
		(s) =>
			`${s.prompt}\n${s.actions.map((a) => `${a.role}: ${a.text}`).join("\n")}`
				.replace(/\n/g, " ")
				.slice(0, 2000),
	);
	const tmp = `/tmp/kleio-microctx-${process.pid}.txt`;
	writeFileSync(tmp, texts.join("\n"));
	let raw: string;
	try {
		raw = await runFluxling(["embed", "--json", "--file", tmp], 120_000);
	} finally {
		try {
			unlinkSync(tmp);
		} catch {}
	}
	const parsed = JSON.parse(raw) as {
		model: string;
		dim: number;
		preview: number[][];
	};
	parsed.preview.forEach((p, i) => {
		if (sections[i]) {
			sections[i].embedDim = parsed.dim;
			sections[i].embedPreview = p;
		}
	});
	return { dim: parsed.dim, model: parsed.model };
}

/** Tag each section with one completion ("what is this section?"). */
export async function tagSections(
	sections: MicroSection[],
	limit = 40,
): Promise<void> {
	const sys =
		"You tag session micro-sections. Reply with the single flaw this section shows (kebab-case slug) or NONE if clean. No other text.";
	for (const s of sections.slice(0, limit)) {
		const body = [
			`USER: ${s.prompt}`,
			...s.actions.map((a) => `${a.at} ${a.role}: ${a.text}`),
		].join("\n");
		try {
			const raw = await runFluxling(
				["ask", "--json", "--max-tokens", "48", "--system", sys, `What flaw does this section show?\n${body.slice(0, 1500)}`],
				120_000,
			);
			const parsed = JSON.parse(raw) as { text: string };
			s.tag = parsed.text.trim().split("\n")[0].trim().slice(0, 80);
		} catch (e) {
			s.tag = `TAG-FAILED: ${String((e as Error).message).slice(0, 60)}`;
		}
	}
}

export async function loadRawEvents(file: string): Promise<SessionEvent[] | null> {
	if (file.startsWith("omp:")) return rawOmpEvents(file);
	if (file.startsWith("kappa:") || file.startsWith("kilo:")) return null;
	return rawTauEvents(file);
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const get = (flag: string) => {
		const i = argv.indexOf(flag);
		return i !== -1 ? argv[i + 1] : undefined;
	};
	const file = get("--file");
	if (!file) {
		console.error("usage: bun helper/microctx.ts --file <session-file> [--tag] [--embed] [--limit N] [--out f.json]");
		process.exit(2);
	}
	const events = await loadRawEvents(file);
	if (!events) {
		console.error(`microctx: no raw events for ${file}`);
		process.exit(1);
	}
	let sections = sectionEvents(events);
	const limit = Number(get("--limit") ?? 0);
	if (limit > 0) sections = sections.slice(0, limit);
	const meta: Record<string, unknown> = { file, sections: sections.length };
	if (argv.includes("--embed")) {
		const r = await embedSections(sections);
		meta.embedDim = r.dim;
		meta.embedModel = r.model;
	}
	if (argv.includes("--tag")) {
		await tagSections(sections, Number(get("--limit") ?? 40) || 40);
	}
	const out = get("--out");
	const payload = { meta, sections };
	if (out) {
		writeFileSync(out, JSON.stringify(payload, null, 2));
		console.log(`microctx: ${sections.length} sections -> ${join(process.cwd(), out)}`);
	} else {
		console.log(JSON.stringify(payload, null, 2));
	}
}

if (import.meta.main) {
	main().catch((e) => {
		console.error(`microctx: ${(e as Error).message}`);
		process.exit(1);
	});
}
