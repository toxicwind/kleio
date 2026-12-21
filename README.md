<p align="center">
  <img src="assets/banner.png" alt="Kleio — The session historian" width="100%" />
</p>

# Kleio

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-f472b6.svg)](package.json)
[![Providers: 8](https://img.shields.io/badge/providers-8%20engines-58a6ff.svg)](providers/registry.ts)
[![Tests](https://img.shields.io/badge/bun%20test-54%20passed-brightgreen.svg)](helper/audit.test.ts)

**The session historian — one provider-driven audit, shared failure-pattern detector library, SQLite CRUD store, dark-mode Web UI, and MCP surface across 8 coding-agent engines.**

Kleio (Κλειώ) — the Greek muse of history — unifies session archaeology across JSONL, SQLite, and network-capture stores so intent tracking, plan progress, repeated-failure loops, and anomaly detectors run consistently across every agent engine.

## Architecture

```mermaid
flowchart TB
    subgraph SOURCES["8 Session Providers (providers/registry.ts)"]
        P1["tau (JSONL)"]
        P2["kappa (SQLite)"]
        P3["kilo (SQLite/stream)"]
        P4["omp · opencode"]
        P5["claude · copilot"]
        P6["pktmon (capture)"]
    end

    REG["<b>Table-Driven Registry</b><br/>providers/registry.ts + providers/schemas/*.toml<br/>loadAllSessions() via Promise.allSettled"]
    PAT["<b>Shared Pattern Detectors</b><br/>patterns/index.ts<br/>phantom-todo · repeated-loop · model-churn<br/>thinking-leak · eval-loop · depth-sink · ui-poke · ghost-path"]

    CLI["<b>Audit CLI</b><br/>helper/audit.ts<br/>plan · failures · patterns · report"]
    MCP["<b>MCP Server</b><br/>mcp-server.ts + mcp-crud.ts<br/>29 tools (read + CRUD)"]
    CRUD["<b>SQLite CRUD Store</b><br/>helper/crud-store.ts"]
    WEB["<b>Dark-Mode Web UI</b><br/>web/server.ts + web/index.html"]

    P1 & P2 & P3 & P4 & P5 & P6 --> REG
    REG --> PAT
    PAT --> CLI
    PAT --> MCP
    PAT --> WEB
    CRUD <--> MCP
    CRUD <--> WEB
```

## Providers

Every session engine plugs into [`providers/registry.ts`](providers/registry.ts) behind a single `ProviderSpec` contract. Declarative schema TOMLs in [`providers/schemas/`](providers/schemas/) document backing stores and field extraction rules.

| Source | Module | Schema TOML |
| --- | --- | --- |
| `tau` | [`providers/tau-jsonl.ts`](providers/tau-jsonl.ts) | [`providers/schemas/tau.toml`](providers/schemas/tau.toml) |
| `kappa` | [`providers/kappa.ts`](providers/kappa.ts) | [`providers/schemas/kappa.toml`](providers/schemas/kappa.toml) |
| `kilo` | [`providers/kilo.ts`](providers/kilo.ts) · [`providers/kiloStream.ts`](providers/kiloStream.ts) | [`providers/schemas/kilo.toml`](providers/schemas/kilo.toml) |
| `omp` | [`providers/omp.ts`](providers/omp.ts) | [`providers/schemas/omp.toml`](providers/schemas/omp.toml) |
| `opencode` | [`providers/opencode.ts`](providers/opencode.ts) | [`providers/schemas/opencode.toml`](providers/schemas/opencode.toml) |
| `claude` | [`providers/claude.ts`](providers/claude.ts) | — |
| `copilot` | [`providers/copilot.ts`](providers/copilot.ts) | — |
| `pktmon` | [`providers/pktmon.ts`](providers/pktmon.ts) | — |

Providers race concurrently with `Promise.allSettled`: one slow or unavailable store logs loudly to stderr and yields zero rows for that source rather than blocking the rest.

## Quickstart

Requires **Bun**.

```bash
git clone https://github.com/toxicwind/kleio.git
cd kleio
bun install

# Run the verified test suite
bun test

# Run session audits
bun run helper/audit.ts --all
bun run helper/audit.ts --check plan
bun run helper/audit.ts --check failures
bun run helper/audit.ts --check patterns
bun run helper/audit.ts --report --out=reports/today.md

# Start the dark-mode web UI
bun run web/server.ts
```

## Capabilities & Key Modules

- **Shared pattern library** ([`patterns/index.ts`](patterns/index.ts)) — Detects phantom todo completions ([`todo-phantom-completion.ts`](patterns/todo-phantom-completion.ts)), repeated failure loops ([`repeated-loop.ts`](patterns/repeated-loop.ts)), model churn ([`model-churn.ts`](patterns/model-churn.ts)), thinking leaks ([`thinking-leak.ts`](patterns/thinking-leak.ts)), eval loops ([`eval-loop.ts`](patterns/eval-loop.ts)), deep-path sinks ([`depth-sink.ts`](patterns/depth-sink.ts)), stream collapses ([`adhd-stream-collapse.ts`](patterns/adhd-stream-collapse.ts)), UI probes ([`ui-poke.ts`](patterns/ui-poke.ts)), and ghost paths ([`ghost-path.ts`](patterns/ghost-path.ts)).
- **MCP server** ([`mcp-server.ts`](mcp-server.ts) & [`mcp-crud.ts`](mcp-crud.ts)) — Exposes query/audit tools (`kleio_plan`, `kleio_failures`, `kleio_report`, `kleio_search`, `kleio_health`, `kleio_microctx`, `kleio_sessions`, `kleio_session`, `kleio_anomalies`, `kleio_models`, `kleio_cwds`, `kleio_patterns`, `kleio_stats`, `kleio_recent`, `kleio_export`, `kleio_errors`, `kleio_kilo_stream`, `kleio_stream_truth`) and SQLite CRUD tools (`kleio_crud_*`).
- **Analysis & utilities** — [`helper/analysis.ts`](helper/analysis.ts), [`helper/deep-audit.ts`](helper/deep-audit.ts), [`helper/tokentrim.ts`](helper/tokentrim.ts), [`helper/microctx.ts`](helper/microctx.ts), [`helper/report.ts`](helper/report.ts), and [`helper/crud-store.ts`](helper/crud-store.ts).
- **Web dashboard** — [`web/server.ts`](web/server.ts) serving [`web/index.html`](web/index.html) with non-blocking SWR caching and inflight deduplication for `/api/overview`.

## Verification

Measured with `bun test` across 5 test files:

- **`54 passed, 0 failed`** (`93` `expect()` calls) in `17 ms` (`95.31%` function coverage, `83.50%` line coverage across tested modules) covering `helper/audit.test.ts`, `helper/crud.test.ts`, `patterns/depth-sink.test.ts`, `patterns/fleet-failures.test.ts`, and `todo-board.test.ts`.

## License

MIT — see [LICENSE](LICENSE).
