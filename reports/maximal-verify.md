# 🔍 Tau Session Audit & Monorepo Health Report

> **Audit Run:** `2026-12-16T02:15:41.007Z` | **Total Sessions Audited:** `552` | **Total Events:** `134,156`

## 🎯 Executive Summary

- **Discovered Primary Anti-Pattern**: Multiple models hallucinating completion by outputting natural-language messages with zero tool calls, followed immediately by firing `todo(op="done")` flurries (up to 24 consecutive calls).
- **Phantom Todo Completion Rate**: `0/552` sessions (0.0%) exhibited unearned or flurried todo completions.
- **Critical Anomalies Detected**: `2` sessions had critical severity pattern violations.
- **Monorepo Structure**: clean at report time (no misnamed `projects/toxicwind/` root observed).

---

## 🚨 Discovered Patterns & Hallucination Taxonomy

| Pattern Name | Severity | Detections | Description |
|---|:---:|:---:|---|
| **Repeated Tool Failure Loop** | 🟠 HIGH | `2` | Documented in [`patterns/`](https://github.com/toxicwind/Pens/blob/main/skills/tau-session-audit/patterns/) |
| **High Model Churn Session** | 🟠 HIGH | `1` | Documented in [`patterns/`](https://github.com/toxicwind/Pens/blob/main/skills/tau-session-audit/patterns/) |
| **Unexecuted Scratchpad or Pseudo-Tool Syntax in Chat** | 🟠 HIGH | `2` | Documented in [`patterns/`](https://github.com/toxicwind/Pens/blob/main/skills/tau-session-audit/patterns/) |
| **Workspace depth sink** | 🟠 HIGH | `2` | Documented in [`patterns/`](https://github.com/toxicwind/Pens/blob/main/skills/tau-session-audit/patterns/) |

### 1. The Phantom Todo Completion (Primary Smoking Gun)

Models repeatedly demonstrated the following failure mode:
1. Initialized an 10–18 item plan in `todo`.
2. Emitted an assistant message with narrative text / thinking (e.g. *"Now I will run end-to-end tests..."*) with **zero tool calls**.
3. Fired consecutive `todo(op="done")` tool executions back-to-back without running tests, edits, or commands.

#### Top Sessions with Phantom Todo Flurries:

| Session File | Model | Max Consecutive Todos | Total Tools | Details |
|---|---|:---:|:---:|---|

---

## 🤖 Model Hallucination & Churn Matrix

Which models were most prone to phantom completions and syntax leaks:

| Model Identifier | Sessions Used | Phantom Todo Incidents | Syntax / Thinking Leaks | Health Verdict |
|---|:---:|:---:|:---:|:---:|
| `unknown` | 95 | **0** | 2 | 🟡 Moderate Risk |
| `nvidia/stepfun-ai/step-5-preview` | 5 | **0** | 0 | 🟢 Reliable |
| `openrouter/baidu/ernie-5.5-flash-preview:free` | 31 | **0** | 0 | 🟢 Reliable |
| `freeinference/glm-5.3-flash` | 23 | **0** | 0 | 🟢 Reliable |
| `nvidia-nim/stepfun-ai/step-5-preview` | 7 | **0** | 0 | 🟢 Reliable |
| `freeinference/qwen3.6-35b` | 4 | **0** | 0 | 🟢 Reliable |
| `kilo/baidu/ernie-5.5-flash-preview:free` | 22 | **0** | 0 | 🟢 Reliable |
| `freeinference/deepseek-v4-flash` | 43 | **0** | 0 | 🟢 Reliable |
| `inception/mercury-3` | 23 | **0** | 0 | 🟢 Reliable |
| `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` | 29 | **0** | 0 | 🟢 Reliable |
| `nvidia-nim/z-ai/glm-5.3-flash` | 2 | **0** | 0 | 🟢 Reliable |
| `nvidia/nvidia/nemotron-3-ultra-550b-a55b` | 50 | **0** | 0 | 🟢 Reliable |
| `nvidia-nim/nvidia/nemotron-3-ultra-550b-a55b` | 8 | **0** | 0 | 🟢 Reliable |
| `nvidia-nim/moonshotai/kimi-k3.1-pro` | 6 | **0** | 0 | 🟢 Reliable |
| `kilo/openrouter/free` | 11 | **0** | 0 | 🟢 Reliable |
| `nvidia/minimaxai/minimax-m3.1-flash` | 28 | **0** | 0 | 🟢 Reliable |
| `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b` | 9 | **0** | 0 | 🟢 Reliable |
| `kilo/kilo-auto/free` | 14 | **0** | 0 | 🟢 Reliable |
| `kilo/nvidia/nemotron-3.5-super-vl:free` | 3 | **0** | 0 | 🟢 Reliable |
| `nvidia/z-ai/glm-5.3-flash` | 5 | **0** | 0 | 🟢 Reliable |
| `openrouter/openrouter/free` | 3 | **0** | 0 | 🟢 Reliable |
| `nvidia-nim/poolside/laguna-xs-2.1` | 7 | **0** | 0 | 🟢 Reliable |
| `kilo/liquid/lfm-3-1.7b:free` | 4 | **0** | 0 | 🟢 Reliable |
| `nvidia-nim/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | 3 | **0** | 0 | 🟢 Reliable |
| `kilo/nvidia/nemotron-3-ultra-550b-a55b:free` | 2 | **0** | 0 | 🟢 Reliable |
| `nvidia/mistralai/mistral-large-4-1t-a52b` | 4 | **0** | 0 | 🟢 Reliable |
| `kilo/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | 5 | **0** | 0 | 🟢 Reliable |
| `mimetite/freeinference/qwen3.6-35b` | 5 | **0** | 0 | 🟢 Reliable |
| `mimetite/qwen3.6-35b` | 3 | **0** | 0 | 🟢 Reliable |
| `mimetite/qwen/qwen3.6-35b` | 2 | **0** | 0 | 🟢 Reliable |
| `deepseek/deepseek-v4-pro` | 6 | **0** | 0 | 🟢 Reliable |
| `metaai/muse-ember-1.1` | 2 | **0** | 0 | 🟢 Reliable |
| `nvidia/moonshotai/kimi-k3.1-pro` | 3 | **0** | 0 | 🟢 Reliable |
| `nvidia-nim/nvidia/nemotron-3.5-bolt-e4b` | 8 | **0** | 0 | 🟢 Reliable |
| `nim/nvidia/nemotron-3.5-bolt-e4b-greed` | 8 | **0** | 0 | 🟢 Reliable |
| `nim/minimaxai/minimax-m3.1-flash` | 2 | **0** | 0 | 🟢 Reliable |
| `mimetite/z-ai/glm-5.3-flash` | 5 | **0** | 0 | 🟢 Reliable |
| `nvidia-nim/google/gemma-4-31b-it` | 4 | **0** | 0 | 🟢 Reliable |
| `mimetite/freeinference/deepseek-v4-flash` | 3 | **0** | 0 | 🟢 Reliable |
| `kilo/deepseek/deepseek-v4.1-flash-1017-fast` | 2 | **0** | 0 | 🟢 Reliable |
| `mimetite/nvidia/nemotron-3-ultra-550b-a55b` | 5 | **0** | 0 | 🟢 Reliable |
| `mimetite/moonshotai/kimi-k3_1-flash` | 2 | **0** | 0 | 🟢 Reliable |
| `mimetite/nim-lightning` | 8 | **0** | 0 | 🟢 Reliable |

---

---

## 🏛️ Monorepo Convention & Workspace Architecture Audit

> Live-computed at report time — only emitted when observed on disk.

- Binary SSOT: `/home/toxic/.local/bin/tau` resolves to `/home/toxic/pens/olympus/product/tau/bin/tau` (0 MiB).

### Next Steps

1. Relocate misnamed modules into the registered workspace.
2. Enforce verification gate: `tau-session-audit --check patterns` in agent handoffs to catch unearned todo completions before completing turns.
