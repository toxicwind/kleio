// providers/registry.ts — table-driven session-source registry.
// Every session engine registers here; the audit CLI loads through this
// single surface. Add a provider by dropping a module + one registry row.

import { claudeProvider } from "./claude";
import { copilotProvider } from "./copilot";
import { opencodeProvider } from "./opencode";
import { kappaProvider } from "./kappa";
import { ompProvider } from "./omp";
import { pktmonProvider } from "./pktmon";
import { kiloProvider } from "./kilo";
import { tauProvider } from "./tau-jsonl";
import type {
	ProviderSpec,
	ResolvedSession,
	Session,
	SessionSource,
} from "./types";

export const SESSION_PROVIDERS: Record<SessionSource, ProviderSpec> = {
	tau: tauProvider,
	kappa: kappaProvider,
	kilo: kiloProvider,
	omp: ompProvider,
	pktmon: pktmonProvider,
	claude: claudeProvider,
	copilot: copilotProvider,
	opencode: opencodeProvider,
};

export const PROVIDERS: ProviderSpec[] = Object.values(SESSION_PROVIDERS);

/** Load every session from every provider, tagged with its source.
 *  Providers race concurrently (orchid per-branch budgets: one slow
 *  source must not gate the others); failures digest loudly to stderr
 *  and yield zero sessions for that source — never silent-empty. */
export async function loadAllSessions(): Promise<ResolvedSession[]> {
	const settled = await Promise.allSettled(PROVIDERS.map((p) => p.load()));
	const all: ResolvedSession[] = [];
	settled.forEach((r, i) => {
		const provider = PROVIDERS[i];
		if (r.status === "fulfilled") {
			for (const s of r.value) all.push({ ...s, source: provider.name });
		} else {
			console.error(
				`[session-audit] provider ${provider.name} failed: ${String(r.reason).slice(0, 200)}`,
			);
		}
	});
	return all.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || b.events - a.events);
}

/** Load sessions from a specific source (empty filters = all). */
export async function loadSessionsFrom(
	sources: SessionSource[] = ["tau", "kappa", "kilo", "omp", "pktmon", "claude", "copilot"],
): Promise<ResolvedSession[]> {
	const wanted = new Set(sources);
	return (await loadAllSessions()).filter((s) => wanted.has(s.source));
}

/** Re-export contracts so CLI + docs import from one place. */
export type { ProviderSpec, ResolvedSession, Session, SessionSource };
