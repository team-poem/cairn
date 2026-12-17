# #389: current Claude and Codex models on the published schedules

This measurement repeats the two published schedules with eight current models. The rename
schedule is the one from [#228](228-codex.md). The repair schedule is the one from
[#230](230-claude.md). Journeys, arms, fixture versions, latency and the step limit are unchanged.
Only the model, the CLI versions and the engine version differ. It compares discovering on every
run against discovering once and replaying, within one model. It does not rank models by quality
and it does not estimate the cost of a real service.

## Results in short

- Rename schedule: 287 of 288 attempts passed in the eight first runs. All 120 replays made 0 LLM
  calls and no run needed a repair. The one failure is a GPT-6.1 Terra discovery that the provider
  refused with `Selected model is at capacity`. A second Terra run of the same schedule passed 36 of 36.
- Repair schedule: 96 of 96 attempts passed. Each of the eight models repaired the changed control
  with one call and re-froze it. All 16 replays after the repair passed with 0 calls.
- With the model forbidden, each model's freeze passes on v1 and fails on v3, so the v3 change
  still defeats the locator fallback on engine 2.9.10.
- On the order journey seven models used 42 calls when they discovered every run and 7 when they
  discovered once. Haiku 5.5 used 45 and 8.

## Conditions

- Models: `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` through
  Claude Code CLI `2.1.332`, and `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna`
  through Codex CLI `0.173.0-alpha.4.1` with `medium` reasoning.
- Source: `49d995c9a1e5325d630068b5356966164c27841a`, a clean checkout (`dirty: false` in every
  report). Engine 2.9.10, build SHA-256
  `4602c9d6edbe00e245cd32d5a1e406efcce6866d52b6e1ae2afdc5f58201a8f0`. Node `v22.23.5`,
  Chrome `158.0.8127.108`, Chrome DevTools MCP `1.8.0` (`--isolated --headless`), macOS arm64.
- Rename schedule: `bench/local/cost.<model>.json`. Three journeys, two arms, six runs each,
  versions `v1, v1, v1, v2, v2, v2`. 36 attempts per model.
- Repair schedule: `bench/local/heal.<model>.json`. The order journey only, two arms, six runs
  each, versions `v1, v1, v1, v3, v3, v3`. 12 attempts per model. v3 turns the cart's
  `Place order` button into a link with the same name.
- Both schedules use document latency `[0, 20]` ms, API latency `[0, 40]` ms and `maxSteps: 20`.
- Limits: 400 calls for each Claude model, with a spending threshold of $20 for Fable, $12 for
  Opus and $6 for Sonnet and Haiku. 160 calls for each Codex model. No run reached a limit.
- Up to four invocations ran at the same time, two per provider. Each attempt has its own server,
  Chrome profile and state. Do not use elapsed time to compare model speed.
- Pilots: `heal.pilot.claude-haiku-5-5.json` and `heal.pilot.gpt-6-luna.json` ran first, cairn arm
  only, versions `v1, v3, v3`. Both repaired with one call and replayed the repair with 0 calls.
  They are in the evidence under their own labels and are not added to the totals above.
- No run was discarded and there was no automatic retry. The Terra second run is a full repeat of
  the schedule, published beside the first run.

## Rename schedule

Amounts and calls are totals over the six runs of one arm.

### Claude, provider-reported cost

| Model | Journey | Discover every run | Discover once + replay | Tokens (every run → once) | Passed | Repairs |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Fable 5.2 | Navigation | $0.3222 · 18 calls | $0.0486 · 3 calls | 35,715 → 5,952 | 12/12 | 0 |
| Fable 5.2 | Form save | $0.4106 · 24 calls | $0.0553 · 4 calls | 47,935 → 7,981 | 12/12 | 0 |
| Fable 5.2 | Login → cart → order | $0.8364 · 42 calls | $0.1307 · 7 calls | 97,009 → 16,144 | 12/12 | 0 |
| Opus 5.5 | Navigation | $0.1616 · 18 calls | $0.0244 · 3 calls | 35,653 → 5,944 | 12/12 | 0 |
| Opus 5.5 | Form save | $0.2199 · 24 calls | $0.0349 · 4 calls | 47,804 → 7,964 | 12/12 | 0 |
| Opus 5.5 | Login → cart → order | $0.4172 · 42 calls | $0.0659 · 7 calls | 96,854 → 16,132 | 12/12 | 0 |
| Sonnet 5.5 | Navigation | $0.0811 · 18 calls | $0.0123 · 3 calls | 35,732 → 5,958 | 12/12 | 0 |
| Sonnet 5.5 | Form save | $0.1049 · 24 calls | $0.0137 · 4 calls | 47,685 → 7,949 | 12/12 | 0 |
| Sonnet 5.5 | Login → cart → order | $0.2056 · 42 calls | $0.0326 · 7 calls | 96,665 → 16,087 | 12/12 | 0 |
| Haiku 5.5 | Navigation | $0.0042 · 18 calls | $0.0007 · 3 calls | 36,590 → 6,100 | 12/12 | 0 |
| Haiku 5.5 | Form save | $0.0070 · 26 calls | $0.0010 · 4 calls | 55,496 → 8,176 | 12/12 | 0 |
| Haiku 5.5 | Login → cart → order | $0.0140 · 45 calls | $0.0024 · 8 calls | 110,737 → 19,719 | 12/12 | 0 |

The CLI priced every call at API list rates (`costBasis: list`), and each run billed only the
model under test. The earlier Claude measurements also billed a helper model, so do not subtract
these amounts from the #228 amounts. These runs went through a subscription. The amounts are what
an API caller would have paid for the same tokens, not an extra charge.

### Codex, estimated cost

| Model | Journey | Discover every run | Discover once + replay | Tokens (every run → once) | Passed | Repairs |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| GPT-6.2 Astra | Navigation | ~$2.1340 · 18 calls | ~$0.0627 · 3 calls | 334,064 → 55,681 | 12/12 | 0 |
| GPT-6.2 Astra | Form save | ~$2.3895 · 24 calls | ~$0.3405 · 4 calls | 445,647 → 74,261 | 12/12 | 0 |
| GPT-6.2 Astra | Login → cart → order | ~$2.1804 · 42 calls | ~$0.4185 · 7 calls | 789,623 → 131,566 | 12/12 | 0 |
| GPT-6.2 Sol | Navigation | ~$0.3970 · 18 calls | ~$0.0830 · 3 calls | 368,142 → 61,358 | 12/12 | 0 |
| GPT-6.2 Sol | Form save | ~$0.4195 · 24 calls | ~$0.0526 · 4 calls | 491,066 → 81,843 | 12/12 | 0 |
| GPT-6.2 Sol | Login → cart → order | ~$0.6230 · 42 calls | ~$0.0881 · 7 calls | 862,258 → 144,834 | 12/12 | 0 |
| GPT-6.1 Terra (first run) | Navigation | not estimated · 18 calls | not estimated · 3 calls | 342,726 → 57,115 | 12/12 | 0 |
| GPT-6.1 Terra (first run) | Form save | not estimated · 24 calls | not estimated · 4 calls | 457,095 → 76,181 | 12/12 | 0 |
| GPT-6.1 Terra (first run) | Login → cart → order | not estimated · 38 calls | not estimated · 7 calls | 712,940 → 134,903 | 11/12 | 0 |
| GPT-6.1 Terra (second run) | Navigation | ~$0.0492 · 18 calls | ~$0.0082 · 3 calls | 342,741 → 57,125 | 12/12 | 0 |
| GPT-6.1 Terra (second run) | Form save | ~$0.0655 · 24 calls | ~$0.0109 · 4 calls | 457,100 → 76,177 | 12/12 | 0 |
| GPT-6.1 Terra (second run) | Login → cart → order | ~$0.1256 · 42 calls | ~$0.0209 · 7 calls | 809,423 → 134,896 | 12/12 | 0 |
| GPT-6 Luna | Navigation | ~$0.0163 · 18 calls | ~$0.0042 · 3 calls | 298,288 → 49,712 | 12/12 | 0 |
| GPT-6 Luna | Form save | ~$0.0170 · 24 calls | ~$0.0038 · 4 calls | 397,990 → 66,323 | 12/12 | 0 |
| GPT-6 Luna | Login → cart → order | ~$0.0274 · 42 calls | ~$0.0039 · 7 calls | 706,235 → 117,700 | 12/12 | 0 |

The Codex CLI reported tokens and no dollar cost. The amounts are estimates from the recorded
tokens at the Standard short-context rates below. `not estimated` marks the first Terra run,
because its failed attempt reported incomplete usage and the estimate script does not price
incomplete usage. Its token and call columns are lower bounds for the same reason.

In these runs the uncached input share decides most of each Codex estimate, and that share moved
between runs of the same work. GPT-6.2 Astra's navigation row is about 34 times cheaper for
discover-once while its token count is 6 times smaller. Read the token and call columns for the
ratio between the arms. The dollar columns show the size of the bill at these rates and this
cache state.

## Repair schedule

### Claude, provider-reported cost

| Model | Discovery (run 1) | Repair (run 4) | Replays after repair (runs 5–6) | cairn, 6 runs | agent, 6 runs | Passed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Fable 5.2 | $0.138248 · 7 calls | $0.022112 · 1 call · 1/1 re-frozen | 2/2 pass · 0 calls | $0.160360 · 8 calls | $0.821542 · 42 calls | 12/12 |
| Opus 5.5 | $0.066671 · 7 calls | $0.011040 · 1 call · 1/1 re-frozen | 2/2 pass · 0 calls | $0.077711 · 8 calls | $0.412124 · 42 calls | 12/12 |
| Sonnet 5.5 | $0.033051 · 7 calls | $0.005544 · 1 call · 1/1 re-frozen | 2/2 pass · 0 calls | $0.038595 · 8 calls | $0.204308 · 42 calls | 12/12 |
| Haiku 5.5 | $0.002502 · 8 calls | $0.000299 · 1 call · 1/1 re-frozen | 2/2 pass · 0 calls | $0.002801 · 9 calls | $0.013826 · 45 calls | 12/12 |

### Codex, estimated cost

| Model | Discovery (run 1) | Repair (run 4) | Replays after repair (runs 5–6) | cairn, 6 runs | agent, 6 runs | Passed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| GPT-6.2 Astra | ~$0.290894 · 7 calls | ~$0.017262 · 1 call · 1/1 re-frozen | 2/2 pass · 0 calls | ~$0.308157 · 8 calls | ~$1.792266 · 42 calls | 12/12 |
| GPT-6.2 Sol | ~$0.108281 · 7 calls | ~$0.020010 · 1 call · 1/1 re-frozen | 2/2 pass · 0 calls | ~$0.128292 · 8 calls | ~$0.517922 · 42 calls | 12/12 |
| GPT-6.1 Terra | ~$0.020908 · 7 calls | ~$0.002271 · 1 call · 1/1 re-frozen | 2/2 pass · 0 calls | ~$0.023179 · 8 calls | ~$0.125597 · 42 calls | 12/12 |
| GPT-6 Luna | ~$0.005399 · 7 calls | ~$0.000285 · 1 call · 1/1 re-frozen | 2/2 pass · 0 calls | ~$0.005684 · 8 calls | ~$0.017325 · 42 calls | 12/12 |

The repair on run 4 re-froze `Place order` from role `button` to role `link` for every model.
Runs 5 and 6 each opened a new server, browser and application state and replayed the saved
repair. Haiku 5.5 froze seven steps and used eight discovery calls. The other seven models froze six
steps and used seven calls.

This measures one locator change in one fixture. It is not a general repair success rate.

### Replay controls with the model forbidden

Each row replays the freeze of one repair-schedule run once. The v3 rows are meant to fail.

| Model | Fixture | Frozen capture | Engine / observed calls | Result | Detail |
| --- | --- | --- | --- | --- | --- |
| fable-replay-v1 | v1 | `049e0fa367e1` | 0 / 0 | pass |  |
| fable-replay-v3 | v3 | `049e0fa367e1` | 0 / 0 | fail | step 6/6 blocked: no element matching {"text":"Place order","role":"button","index":0} |
| opus-replay-v1 | v1 | `845f284c6635` | 0 / 0 | pass |  |
| opus-replay-v3 | v3 | `845f284c6635` | 0 / 0 | fail | step 6/6 blocked: no element matching {"text":"Place order","role":"button","index":0} |
| sonnet-replay-v1 | v1 | `3c7a89c02bca` | 0 / 0 | pass |  |
| sonnet-replay-v3 | v3 | `3c7a89c02bca` | 0 / 0 | fail | step 6/6 blocked: no element matching {"text":"Place order","role":"button","index":0} |
| haiku-replay-v1 | v1 | `a8140deee656` | 0 / 0 | pass |  |
| haiku-replay-v3 | v3 | `a8140deee656` | 0 / 0 | fail | step 7/7 blocked: no element matching {"text":"Place order","role":"button","index":0} |



| Model | Fixture | Frozen capture | Engine / observed calls | Result | Detail |
| --- | --- | --- | --- | --- | --- |
| astra-replay-v1 | v1 | `b719ae38b87a` | 0 / 0 | pass |  |
| astra-replay-v3 | v3 | `b719ae38b87a` | 0 / 0 | fail | step 6/6 blocked: no element matching {"text":"Place order","role":"button","index":0} |
| sol-replay-v1 | v1 | `de3f63e4afad` | 0 / 0 | pass |  |
| sol-replay-v3 | v3 | `de3f63e4afad` | 0 / 0 | fail | step 6/6 blocked: no element matching {"text":"Place order","role":"button","index":0} |
| terra-replay-v1 | v1 | `58408b0fab26` | 0 / 0 | pass |  |
| terra-replay-v3 | v3 | `58408b0fab26` | 0 / 0 | fail | step 6/6 blocked: no element matching {"text":"Place order","role":"button","index":0} |
| luna-replay-v1 | v1 | `5cd391266221` | 0 / 0 | pass |  |
| luna-replay-v3 | v3 | `5cd391266221` | 0 / 0 | fail | step 6/6 blocked: no element matching {"text":"Place order","role":"button","index":0} |

## Codex rates

Standard short-context rates from the [OpenAI price list](https://developers.openai.com/api/docs/pricing),
read on 2026-12-09, in USD per million tokens. Standard is an assumption. The CLI did not report a
service tier.

| Model | Input | Cache read | Cache write (30 min) | Output |
| --- | ---: | ---: | ---: | ---: |
| GPT-6.2 Astra | $8.00 | $0.40 | $10.00 | $40.00 |
| GPT-6.2 Sol | $2.00 | $0.10 | $2.50 | $10.00 |
| GPT-6.1 Terra | $1.00 | $0.05 | $1.25 | $5.00 |
| GPT-6 Luna | $0.10 | $0.01 | $0.125 | $0.50 |

`estimated USD = (input × input rate + cache read × read rate + cache write × write rate + output × output rate) / 1,000,000`

The four token counts do not overlap. Cache writes were 0 in every Codex run, so the cache-write
rate did not affect any estimate. The largest input total of any single run is under 145,000
tokens, below the 272,000-token short-context limit. Batch, Flex, Fast, regional uplift, tax and
negotiated prices are not applied. The [rate snapshot](389-openai-prices.json) records the sources.

## Runs

| Run | Schedule | Model | Source commit | CLI | Started (UTC) | Finished (UTC) | Attempted | Incomplete |
| --- | --- | --- | --- | --- | --- | --- | ---: | --- |
| fable | v1 v1 v1 v2 v2 v2 | `claude-fable-5-2` | `49d995c9a1e5` | 2.1.332 (Claude Code) | 2026-12-09T10:27:28.139Z | 2026-12-09T10:37:01.571Z | 36/36 | no |
| opus | v1 v1 v1 v2 v2 v2 | `claude-opus-5-5` | `49d995c9a1e5` | 2.1.332 (Claude Code) | 2026-12-09T10:27:28.139Z | 2026-12-09T10:36:46.818Z | 36/36 | no |
| sonnet | v1 v1 v1 v2 v2 v2 | `claude-sonnet-5-5` | `49d995c9a1e5` | 2.1.332 (Claude Code) | 2026-12-09T10:41:49.182Z | 2026-12-09T10:51:09.714Z | 36/36 | no |
| haiku | v1 v1 v1 v2 v2 v2 | `claude-haiku-5-5` | `49d995c9a1e5` | 2.1.332 (Claude Code) | 2026-12-09T10:41:25.200Z | 2026-12-09T10:51:34.733Z | 36/36 | no |
| haiku-pilot | v1 v3 v3 | `claude-haiku-5-5` | `49d995c9a1e5` | 2.1.332 (Claude Code) | 2026-12-09T10:24:44.509Z | 2026-12-09T10:25:42.696Z | 3/3 | no |
| fable | v1 v1 v1 v3 v3 v3 | `claude-fable-5-2` | `49d995c9a1e5` | 2.1.332 (Claude Code) | 2026-12-09T10:37:01.894Z | 2026-12-09T10:41:37.752Z | 12/12 | no |
| opus | v1 v1 v1 v3 v3 v3 | `claude-opus-5-5` | `49d995c9a1e5` | 2.1.332 (Claude Code) | 2026-12-09T10:36:47.191Z | 2026-12-09T10:41:13.618Z | 12/12 | no |
| sonnet | v1 v1 v1 v3 v3 v3 | `claude-sonnet-5-5` | `49d995c9a1e5` | 2.1.332 (Claude Code) | 2026-12-09T10:51:10.116Z | 2026-12-09T10:55:40.129Z | 12/12 | no |
| haiku | v1 v1 v1 v3 v3 v3 | `claude-haiku-5-5` | `49d995c9a1e5` | 2.1.332 (Claude Code) | 2026-12-09T10:51:35.049Z | 2026-12-09T10:56:37.469Z | 12/12 | no |
| astra | v1 v1 v1 v2 v2 v2 | `gpt-6.2-astra` | `49d995c9a1e5` | codex-cli 0.173.0-alpha.4.1 | 2026-12-09T10:27:28.122Z | 2026-12-09T10:43:51.986Z | 36/36 | no |
| sol | v1 v1 v1 v2 v2 v2 | `gpt-6.2-sol` | `49d995c9a1e5` | codex-cli 0.173.0-alpha.4.1 | 2026-12-09T10:27:28.121Z | 2026-12-09T10:42:32.040Z | 36/36 | no |
| terra | v1 v1 v1 v2 v2 v2 | `gpt-6.1-terra` | `49d995c9a1e5` | codex-cli 0.173.0-alpha.4.1 | 2026-12-09T10:52:12.907Z | 2026-12-09T11:08:31.990Z | 36/36 | no |
| luna | v1 v1 v1 v2 v2 v2 | `gpt-6-luna` | `49d995c9a1e5` | codex-cli 0.173.0-alpha.4.1 | 2026-12-09T10:50:13.005Z | 2026-12-09T11:05:05.935Z | 36/36 | no |
| terra-rerun | v1 v1 v1 v2 v2 v2 | `gpt-6.1-terra` | `49d995c9a1e5` | codex-cli 0.173.0-alpha.4.1 | 2026-12-09T11:16:35.282Z | 2026-12-09T11:31:41.897Z | 36/36 | no |
| luna-pilot | v1 v3 v3 | `gpt-6-luna` | `49d995c9a1e5` | codex-cli 0.173.0-alpha.4.1 | 2026-12-09T10:25:48.962Z | 2026-12-09T10:27:06.582Z | 3/3 | no |
| astra | v1 v1 v1 v3 v3 v3 | `gpt-6.2-astra` | `49d995c9a1e5` | codex-cli 0.173.0-alpha.4.1 | 2026-12-09T10:43:52.347Z | 2026-12-09T10:52:01.670Z | 12/12 | no |
| sol | v1 v1 v1 v3 v3 v3 | `gpt-6.2-sol` | `49d995c9a1e5` | codex-cli 0.173.0-alpha.4.1 | 2026-12-09T10:42:32.377Z | 2026-12-09T10:50:01.703Z | 12/12 | no |
| terra | v1 v1 v1 v3 v3 v3 | `gpt-6.1-terra` | `49d995c9a1e5` | codex-cli 0.173.0-alpha.4.1 | 2026-12-09T11:08:32.335Z | 2026-12-09T11:16:01.424Z | 12/12 | no |
| luna | v1 v1 v1 v3 v3 v3 | `gpt-6-luna` | `49d995c9a1e5` | codex-cli 0.173.0-alpha.4.1 | 2026-12-09T11:05:06.277Z | 2026-12-09T11:12:52.429Z | 12/12 | no |

## Evidence

- [`389-claude-cost.json`](389-claude-cost.json), [`389-claude-heal.json`](389-claude-heal.json),
  [`389-codex-cost.json`](389-codex-cost.json) and [`389-codex-heal.json`](389-codex-heal.json) are
  subsets of the original `results.json` files, made with `230-evidence.mjs distill`. They keep the
  per-attempt records, summaries, capture hashes and steps, and the SHA-256 of each original file.
  The generator writes a description that names #230 into each file. The data is from this measurement.
- [`389-codex-usd.json`](389-codex-usd.json) holds the estimates before rounding.
  [`389-estimate-usd.mjs`](389-estimate-usd.mjs) regenerates it in integer nanodollars.
- [`389-tables.mjs`](389-tables.mjs) prints every table on this page from those files.
- [`389-sonnet-5-5-cost.svg`](389-sonnet-5-5-cost.svg) is the chart the runner wrote for the
  Sonnet 5.5 order journey on the rename schedule.

```sh
node docs/benchmarks/389-estimate-usd.mjs
node docs/benchmarks/389-tables.mjs
```

Neither command calls a model.

## Run it again

From the repository root, on a clean checkout. Each output directory must be new.

```sh
ENGINE_COMMIT=$(git rev-parse HEAD)
npm run bench:local -- cost --config bench/local/cost.claude-sonnet-5-5.json --runs 6 \
  --engine-commit "$ENGINE_COMMIT" --out bench/results/cost-sonnet-new
npm run bench:local -- cost --config bench/local/heal.claude-sonnet-5-5.json --runs 6 \
  --engine-commit "$ENGINE_COMMIT" --out bench/results/heal-sonnet-new
npm run bench:local -- replay --config bench/local/heal-replay.v1.json --runs 1 \
  --engine-commit "$ENGINE_COMMIT" --captures bench/results/heal-sonnet-new/captures \
  --out bench/results/heal-sonnet-new-replay-v1
npm run bench:local -- replay --config bench/local/heal-replay.v3.json --runs 1 \
  --engine-commit "$ENGINE_COMMIT" --captures bench/results/heal-sonnet-new/captures \
  --out bench/results/heal-sonnet-new-replay-v3
```

For another model, change the config file and the output names. The last command is meant to
fail and exits with code 1. These commands make real model calls. A call limit is not a spending limit.
