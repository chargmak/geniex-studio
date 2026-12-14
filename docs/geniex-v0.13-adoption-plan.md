# GenieX CLI v0.13.0 — what changed since v0.9.3 and what Studio does about it

Researched 2026-12-14 from the `qualcomm/GenieX` source (tags `v0.9.3..v0.13.0`, merge commits and PR diffs),
the server Swagger (`cli/server/docs/swagger.yaml`) and the docs at `v0.13.0`. Studio v0.4.0 was last verified
against **v0.9.3** (`docs/geniex-v0.9-adoption-plan.md`). Releases since then: **v0.10.0** (10-27),
**v0.11.0** (11-13), **v0.12.0** (11-24), **v0.12.1** (12-03), **v0.12.2** (12-07), **v0.13.0** (12-11).

This round is a **source-level** check: nothing here was measured on the X1E80100 yet (see §4 for what to measure).
`MIN_GENIEX_VERSION` stays `0.6.0`; every new capability below is gated by version (`GENIEX_FEATURES` in
`src/shared/config.ts`), so older CLIs keep working exactly as before.

## 1. Server / CLI changes that affect Studio, and what Studio now does

| Change | Since | Studio |
|---|---|---|
| **`usage.prompt_tokens` is now the whole prompt**, with the KV-cache reuse in `usage.prompt_tokens_details.cached_tokens` (#1632, breaking). Before, `prompt_tokens` counted only newly prefilled tokens. `timings.prompt_n` is still what was evaluated. QAIRT does not report reuse yet (`cached_tokens: 0`, evaluated-only count) | 0.11.0 | `cached_tokens` is parsed (`usageEvent`), stored as `metrics.cachedPromptTokens` and shown as **`cache NN%`** under each reply. The context tracker now calibrates on every llama.cpp turn whose `cached_tokens > 0` (it proves the count is the full prompt), not only on cold prefills; a `0` is still treated as "no proof" because of QAIRT |
| **Assistant `reasoning_content` in the request reaches the chat template** (#1673, breaking) | 0.11.0 | The agent replays the reasoning of *this step's* assistant turns (everything after the last user message) as `reasoning_content` on llama.cpp models. Qwen3-style templates render those `<think>` blocks, so the model keeps its plan across tool rounds and the request is a real continuation of what it generated. Earlier turns' reasoning is never sent (templates drop it anyway); the replayed text is counted in the context estimate. Studio's own `reasoning` field is still stripped |
| `GET /status` adds **`version`, `uptime_seconds`, `keepalive_seconds`** (#1568); `GET /health` (#1569); Prometheus `/metrics` behind `serve --metrics` (#1570) | 0.10.0 | Parsed. The System page uses the server's own uptime and keep-alive (correct for an *attached* external server, whose flags Studio does not know) and shows the server's version when it differs from the detected CLI. `/health` and `/metrics` are not used (the status probe already covers liveness) |
| **Sampler values are used as given, `0` included** (#1693, breaking): `temperature: 0` now decodes greedily; before, 0 meant "plugin default". Omitted fields use the plugin default | 0.12.0 | Nothing to change in the request (Studio only sends set values); the sampler popover now says that 0 means greedy on 0.12+ |
| **Only `org/repo[:quant]` model names** (#1684, breaking): pasted Hugging Face / ModelScope / Docker Hub URLs are rejected, and ModelScope needs `--model-hub modelscope`. The bare short-name table is gone (#1687) | 0.12.0 | A pasted hub URL in the Models page (or `/api/models/pull`) is turned into `owner/name` and the matching hub (`normalizeRepoInput`), and the tab switches to that hub. Studio already passes `--model-hub` for ModelScope and Docker |
| **`serve --load-mode / --lazy-mode / --no-repack`** for llama.cpp (#1728); mmap is the default on Windows CPU (#1729) | 0.13.0 | New *Settings → GenieX server → GGUF loading* (load mode + lazy per-layer embeddings). Passed to `geniex serve` only when the CLI is ≥ 0.13.0 — an older `serve` exits on unknown flags. Unset = GenieX defaults. `--no-repack` is CPU-only and not exposed |
| Parallel tool calls on by default, `parallel_tool_calls: false` to limit to one (#1603) | 0.10.0 | Nothing: the agent already handles several calls per turn (announces all, one approval batch, runs in order) |
| Streaming chunks carry `id` / `created` / `model` (#1603) | 0.10.0 | Nothing (ignored) |
| `serve` defaults: `--model`, `--spec-type`, `--draft-*` (#1574), `--think` (#1629) | 0.10.0 / 0.11.0 | Nothing: Studio sends `model`, `enable_think` and the speculation fields on every request |
| QAIRT 2.51 bundled (#1698); AI Hub VLMs routed correctly by `infer` (#1715); backend freed when a load throws (#1705) | 0.12.0 / 0.13.0 | Nothing in code. AI Hub load-failure records are stamped with the CLI version and pruned when it changes, so the first 0.13 start forgets the 0.9.3 refusals and lets `qualcomm/*` be tried again (see §4) |
| Docs: Windows troubleshooting for stale NPU/GPU drivers (#1724) | 0.13.0 | Already the advice Studio gives on AI Hub load failures |

## 2. Runtime changes worth knowing (no Studio change)

- **NPU speed**: Hexagon matmul now defaults to **W8A8 INT HMX** (#1713, 0.13.0; INT HMX + FWHT controls in 0.12.1, #1709),
  decode threads are capped on Windows NPU (#1662), warm-up retries at a smaller `n_ubatch` when HTP buffers fail
  to map (#1702, #1712). Expect different tok/s on `compute: npu` — re-run geniex-bench.
- **KV prefix reuse** fixes in the llama_cpp plugin (#1567, #1624) — the `cache NN%` badge makes this visible.
- Tool-call parsers: Ministral3 (#1613), Spark2.5 (#1598), GPT-OSS channels (#1589), Qwen3-Coder without the opening
  tag (#1721); Gemma 4 thought markers after tool responses (#1586, #1672); stop parameters forwarded (#1609); invalid
  chat media is a 4xx (#1611).
- New models: Liquid AI d1 decision models (#1651), Qwen3.5 recurrent state in QAIRT (#1657), Qwen3-8B-Eaglet (#1580),
  MTP drafter fixes (#1639, #1625), UD- quants / sharded GGUF sizes (#1730).
- Gemma 4 per-layer embeddings kept off the HTP host buffer (#1703, #1723).

## 3. Not adopted (yet)

- `/metrics` (needs `serve --metrics`; Studio's own telemetry covers the System page).
- `parallel_tool_calls` toggle — the default (on) is what the agent wants.
- `--no-repack`, INT HMX / FWHT process flags (`--hex-mm-select`, `--hex-mm-fwht`) — benchmarking knobs, not user settings.
- `/v1/decisions` and `geniex decide` (since 0.9.0) — still a roadmap item.

## 4. To verify on the device after `geniex update`

1. Start Studio, open a GGUF chat, send two messages: the second reply should show `cache NN%` and the System page
   should show `server` uptime/keep-alive from `/status`.
2. Agent mode with Qwen3-4B Q4_0, a task needing 2+ tool rounds: the run should keep its reasoning across rounds
   and the follow-up rounds should show a high cache percentage.
3. Try `qualcomm/Qwen3-0.6B` once (QAIRT 2.51 + newer NPU driver may fix the 0.9.3 refusal). If it still fails,
   Studio records it again for 0.13.0.
4. Re-run geniex-bench for Qwen3-0.6B / 4B Q4_0 on `npu` (INT HMX default) and update the README numbers.
5. Settings → GGUF loading = `mmap`, lazy `on` with Gemma-4-E2B: compare working-set memory on the System page.
