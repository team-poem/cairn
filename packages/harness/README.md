<div align="center">
  <img alt="cairn banner" src="https://raw.githubusercontent.com/team-poem/cairn/main/banner.svg">
  <p>Discover a browser flow with AI. Save it as a test. Replay without a model; attempt repair when the UI changes.</p>
</div>

# cairn-engine

Agentic-testing engine and CLI for the browser, written in TypeScript.

[![npm](https://img.shields.io/npm/v/cairn-engine.svg)](https://www.npmjs.com/package/cairn-engine)
[![CI](https://github.com/team-poem/cairn/actions/workflows/ci.yml/badge.svg)](https://github.com/team-poem/cairn/actions/workflows/ci.yml)
[![types](https://img.shields.io/npm/types/cairn-engine.svg)](https://www.npmjs.com/package/cairn-engine)
[![license](https://img.shields.io/npm/l/cairn-engine.svg)](https://github.com/team-poem/cairn/blob/main/LICENSE)

cairn turns a browser task into a reusable JSON test. Use the CLI, or embed `cairn-engine` in your own QA tools with your choice of model and browser driver.

## Where it fits

- **Repeat a browser flow after each change.** Discover a login, form submission or checkout once, save the steps and assertions as `*.skill.json`, then replay them in a regression check.
- **Build your own QA tool.** Embed `cairn-engine` in a CLI, internal agent or browser extension, supplying your own model, driver and application context through public interfaces.

The loop is **discover → freeze → replay → self-heal**. Ordinary replay executes saved steps and mechanical assertions without a model. Healing is opt-in and must pass verification before a repair is saved; an application defect should remain a failure. Review the saved assertions to make sure they check your actual goal, not just arrival at a page. Optional semantic checks require a model and are outside the zero-LLM path.

## See it work

[**Open the order demo →**](https://cairn-order-demo.vercel.app)

Follow one checkout through discovery, zero-call replay, a changed control, verified repair, another zero-call replay, and an order API failure that stays red. Inspect the saved code, browser captures and verdicts, or download the runnable source from the viewer.

The viewer shows **recorded engine executions**, not live model calls. Its interactive shop uses synthetic orders with no payments. The recording uses a preserved 2.9.9 engine build and keeps the original POST 500 in the failure stage's final result; it is not a general repair-success benchmark. [Recording details and reproduction](https://github.com/team-poem/cairn/tree/main/examples/order-demo).

External newcomer testing has not been completed. The setup below can be checked independently; that does not establish how easy it is for a first-time user.

## Try it locally

Start with the standalone submission fixture: no API key, model account or application setup needed.

You need **Git, npm, Google Chrome, and Node 22.12+** (or Node 20.19+ on the 20.x line). Keep `127.0.0.1:4318` free. The first run needs network access to download the browser adapter; it launches its own isolated headless Chrome.

```sh
git clone --depth 1 https://github.com/team-poem/cairn.git
cp -R cairn/examples/quickstart ./cairn-quickstart
cd cairn-quickstart
npm install
npm run discover:scripted
npm run freeze
npm run replay
```

The copy runs outside the monorepo and installs the published engine from npm. Scripted discovery supplies four fixed responses through the public model interface while **real Chrome** fills and submits the form. This checks the integration, not a model's ability to discover an unfamiliar app.

Expected results:

- `discover:scripted` prints `DISCOVERED: scripted calls=4`.
- `freeze` saves `submit.skill.json`, a readable scenario with steps and assertions.
- `replay` runs it twice in fresh browsers; both print `llmCalls=0; attemptedLlmCalls=0`.

Then try `npm run replay:broken`: the form reaches its success page but its API returns 500. The saved request assertion must fail, with exit code 1 and zero model calls. [Full quickstart and troubleshooting](https://github.com/team-poem/cairn/tree/main/examples/quickstart).

### Use a model on your own app

Install locally with your preferred package manager:

```sh
npm install cairn-engine
# or
pnpm add cairn-engine
# or
yarn add cairn-engine
```

Run the local CLI with `npx cairn`, `pnpm exec cairn`, or `yarn exec cairn`. The commands below use a global CLI installed with `npm install -g cairn-engine`. Configure one [supported backend](#llm-backends) first; discovery and healing consume model usage.

```sh
# Replace the URL and intent with a flow on your test app.
cairn discover "open the products page" --url=https://your.app --freeze=products.skill.json
cairn replay products.skill.json
# If the UI changes, explicitly allow a repair attempt:
cairn replay products.skill.json --heal
```

Check the saved steps and assertions before treating them as a regression test. For authenticated flows, use [secret placeholders](https://github.com/team-poem/cairn/blob/main/spec/core/secrets.md), not credentials in the intent. For library usage, install `cairn-engine` locally and follow the [embedding guide](https://github.com/team-poem/cairn/blob/main/docs/guide.md#embed-it). The [quickstart](https://github.com/team-poem/cairn/tree/main/examples/quickstart#discover-with-a-real-model-optional) also supports real-model discovery against its local fixture.

### Add app knowledge and execution limits

Give discovery and repair your app's terminology and workflow rules, separately from the task. With your configured `driver` and `llm`:

```ts
import { discover } from "cairn-engine";

const scenario = await discover("Add two units to the cart", {
  driver,
  llm,
  baseUrl: "https://your.app",
  appContext: "Cart lines distinguish product, option and quantity. Adding to cart is not checkout.",
  budget: { maxModelCalls: 12, timeoutMs: 60_000 },
});
```

[App context](https://github.com/team-poem/cairn/blob/main/docs/guide.md#optional-app-knowledge) supplies reusable app knowledge for discovery, exploration and repair. [`pageGuidance`](https://github.com/team-poem/cairn/blob/main/spec/core/page-guidance.md) supplies advice tied to the current observation during discovery and exploration. Neither replaces observed evidence or success checks.

[Execution budgets](https://github.com/team-poem/cairn/blob/main/docs/guide.md#execution-budgets) limit engine model-call admissions and elapsed time per run, or per suite case across discovery and repair. Separate calls get separate budgets by default; use `runWorkflow()` to share one allowance across engine calls and host work registered through its leases. The deadline is cooperative, not a hard kill or a billing cap. For CLI context and per-run limits, use `--app-context ./app.txt`, `--max-model-calls 12`, `--run-timeout 60000`.

### Verify the resource selected in this run

For a [grid of plain links](https://github.com/team-poem/cairn/blob/main/spec/core/link-selection.md), the host can declare “open the second post.” Discovery saves that rule. On replay, Cairn opens the current second link in DOM order, even if the posts have changed. With destination verification enabled, replay compares that link’s `href` with the URL of the document opened in the same tab. Another tab at the expected URL cannot confirm the click.

In a role-based collection, a test can select [the current first result](https://github.com/team-poem/cairn/blob/main/docs/guide.md#run-relative-collection-positions) or [an item that meets explicit conditions](https://github.com/team-poem/cairn/blob/main/docs/predicate-selection.md). For same-document clicks, [compare explicit `data-*` keys](https://github.com/team-poem/cairn/blob/main/docs/selected-item-evidence.md) to verify the resource. These checks run without a model. Fixed targets never substitute a different resource; opt-in reselection requires proof that the previous click was not dispatched.

## Benchmarks

![Sonnet 5.5, order journey, cumulative provider-reported cost over six runs: discovering every run reaches $0.206, while discovering once and replaying stays at $0.033.](https://raw.githubusercontent.com/team-poem/cairn/main/docs/benchmarks/389-sonnet-5-5-cost.svg)

**One order journey, six runs.** Seven of the eight measured models used 42 calls for repeated discovery and 7 for one discovery and five replays. Haiku 5.5 used 45 and 8. The rename on run 4 needed no healing. Equal call counts do not imply equal cost or quality, or the same results on other journeys.

[Evidence, conditions and reproduction for all eight models](https://github.com/team-poem/cairn/blob/main/docs/benchmarks/389-current-models.md). Measured on 2026-12-09 with engine 2.9.10.

The following cost tables show six runs per journey and approach. These rename-only runs needed no healing; a separate repair measurement follows below.

- **Journey:** The user flow being tested, such as login → cart → order.
- **Discover:** AI performs the task and creates the steps to replay.
- **Replay:** Run the saved steps again without LLM calls.
- **Heal:** AI repairs a step that broke after a UI change, then saves the repair for later runs. See [measured self-heal](#measured-self-heal).

**Claude reported costs**

| Model | Journey | Discover every run | Discover once + replay |
| --- | --- | ---: | ---: |
| Fable 5.2 | Navigation | $0.3222 · 18 calls | $0.0486 · 3 calls |
| Fable 5.2 | Form save | $0.4106 · 24 calls | $0.0553 · 4 calls |
| Fable 5.2 | Login → cart → order | $0.8364 · 42 calls | $0.1307 · 7 calls |
| Opus 5.5 | Navigation | $0.1616 · 18 calls | $0.0244 · 3 calls |
| Opus 5.5 | Form save | $0.2199 · 24 calls | $0.0349 · 4 calls |
| Opus 5.5 | Login → cart → order | $0.4172 · 42 calls | $0.0659 · 7 calls |
| Sonnet 5.5 | Navigation | $0.0811 · 18 calls | $0.0123 · 3 calls |
| Sonnet 5.5 | Form save | $0.1049 · 24 calls | $0.0137 · 4 calls |
| Sonnet 5.5 | Login → cart → order | $0.2056 · 42 calls | $0.0326 · 7 calls |
| Haiku 5.5 | Navigation | $0.0042 · 18 calls | $0.0007 · 3 calls |
| Haiku 5.5 | Form save | $0.0070 · 26 calls | $0.0010 · 4 calls |
| Haiku 5.5 | Login → cart → order | $0.0140 · 45 calls | $0.0024 · 8 calls |

**Codex estimated costs**

Codex costs are estimates from recorded tokens assuming OpenAI Standard short-context API rates; the CLI reported neither dollar costs nor a service tier. The estimates depend on how much input the provider served from cache in each run, so compare the call counts between the two approaches first.

| Model | Journey | Discover every run | Discover once + replay |
| --- | --- | ---: | ---: |
| GPT-6.2 Astra | Navigation | ~$2.1340 · 18 calls | ~$0.0627 · 3 calls |
| GPT-6.2 Astra | Form save | ~$2.3895 · 24 calls | ~$0.3405 · 4 calls |
| GPT-6.2 Astra | Login → cart → order | ~$2.1804 · 42 calls | ~$0.4185 · 7 calls |
| GPT-6.2 Sol | Navigation | ~$0.3970 · 18 calls | ~$0.0830 · 3 calls |
| GPT-6.2 Sol | Form save | ~$0.4195 · 24 calls | ~$0.0526 · 4 calls |
| GPT-6.2 Sol | Login → cart → order | ~$0.6230 · 42 calls | ~$0.0881 · 7 calls |
| GPT-6.1 Terra | Navigation | ~$0.0492 · 18 calls | ~$0.0082 · 3 calls |
| GPT-6.1 Terra | Form save | ~$0.0655 · 24 calls | ~$0.0109 · 4 calls |
| GPT-6.1 Terra | Login → cart → order | ~$0.1256 · 42 calls | ~$0.0209 · 7 calls |
| GPT-6 Luna | Navigation | ~$0.0163 · 18 calls | ~$0.0042 · 3 calls |
| GPT-6 Luna | Form save | ~$0.0170 · 24 calls | ~$0.0038 · 4 calls |
| GPT-6 Luna | Login → cart → order | ~$0.0274 · 42 calls | ~$0.0039 · 7 calls |

The GPT-6.1 Terra rows are from the second run of its schedule. In the first run the provider refused one discovery with a capacity error, so 35 of 36 attempts passed and that run has no estimate. Both runs are in the evidence. Every other model passed 36 of 36.

## Measured self-heal

In a separate six-run order journey, the **Place order button becomes a link on run 4**. The original test fails without healing. Each model repairs the target with one LLM call, saves the repair, and passes runs 5 and 6 with zero LLM calls.

**Claude reported costs**

| Model | Discovery (run 1) | Repair (run 4) | Replays after repair (runs 5–6) |
| --- | ---: | ---: | ---: |
| Fable 5.2 | $0.138248 · 7 calls | $0.022112 · 1 call | 2/2 pass · 0 calls |
| Opus 5.5 | $0.066671 · 7 calls | $0.011040 · 1 call | 2/2 pass · 0 calls |
| Sonnet 5.5 | $0.033051 · 7 calls | $0.005544 · 1 call | 2/2 pass · 0 calls |
| Haiku 5.5 | $0.002502 · 8 calls | $0.000299 · 1 call | 2/2 pass · 0 calls |

**Codex estimated costs**

| Model | Discovery (run 1) | Repair (run 4) | Replays after repair (runs 5–6) |
| --- | ---: | ---: | ---: |
| GPT-6.2 Astra | ~$0.290894 · 7 calls | ~$0.017262 · 1 call | 2/2 pass · 0 calls |
| GPT-6.2 Sol | ~$0.108281 · 7 calls | ~$0.020010 · 1 call | 2/2 pass · 0 calls |
| GPT-6.1 Terra | ~$0.020908 · 7 calls | ~$0.002271 · 1 call | 2/2 pass · 0 calls |
| GPT-6 Luna | ~$0.005399 · 7 calls | ~$0.000285 · 1 call | 2/2 pass · 0 calls |

Claude dollar amounts are provider-reported. Codex amounts are estimates from recorded tokens using OpenAI Standard short-context API rates; the CLI reported neither dollar costs nor a service tier. In this schedule, seven models use **42 calls discovering every run, or 8 discovering once and healing once**. Haiku 5.5 uses 45 and 9. All eight repairs succeed and all sixteen replays after repair use zero calls.

This measures one locator change, with the order verified by the fixture's order count; it does not measure `waitFor` repair or a general repair success rate. [Evidence and reproduction](https://github.com/team-poem/cairn/blob/main/docs/benchmarks/389-current-models.md#repair-schedule).

Earlier measurements with Sonnet 5, Opus 5 and GPT-5.6 Sol, Terra and Luna stay published: [rename schedule](https://github.com/team-poem/cairn/blob/main/docs/benchmarks/228-codex.md), [Claude repairs](https://github.com/team-poem/cairn/blob/main/docs/benchmarks/230-claude.md) and [GPT repairs](https://github.com/team-poem/cairn/blob/main/docs/benchmarks/230-codex.md).

## Features

- Discover a flow from a plain-language intent, with an LLM, once
- Freeze it to a flat, readable, diffable `*.skill.json` file
- Replay it deterministically, with zero LLM calls, and print the proof (`llm: 0 call(s)`)
- Self-heal a broken step from its recorded intent, then re-freeze
- Supply reusable app knowledge to discovery, exploration and repair with `appContext`
- Bound model calls and elapsed time with a shared execution budget per run, suite case or host-composed workflow
- Read evidence at [selected intermediate checkpoints](https://github.com/team-poem/cairn/blob/main/docs/guide.md#intermediate-evidence-checkpoints) before the next action changes the screen
- Fill `{name}` secrets at run time, scoped to your site, never frozen into a skill
- Multi-locator targets (accessible name, role and index, CSS) that survive redesigns
- Three-layer judgment: did it act, what it looked like, what the requests and console said
- Run a whole case list with `cairn suite`, with your own success criteria merged in
- Survey an app for UX problems with `cairn explore`, with nothing frozen
- Stream the whole run as a versioned event trace (`TraceSink`, `JsonlTraceSink`)
- Seven replaceable ports: `ContextProvider`, `Planner`, `Driver`, `SkillStore`, `Critic`, `Reporter`, `TraceSink`
- Multiple LLM backends, including key-less Claude Code and Codex CLI
- A browser and extension entry (`cairn-engine/browser`) for environments without Node

## Documentation

| Doc | What it covers |
| --- | --- |
| [`docs/guide.md`](https://github.com/team-poem/cairn/blob/main/docs/guide.md) | the user guide: CLI, library, suites, explore, skill files, traces, extension points, FAQ |
| [`docs/design.md`](https://github.com/team-poem/cairn/blob/main/docs/design.md) | the full design, end to end |
| [`spec/core/the-loop.md`](https://github.com/team-poem/cairn/blob/main/spec/core/the-loop.md) | why discover, freeze, replay, heal |
| [`spec/core/surgical-heal.md`](https://github.com/team-poem/cairn/blob/main/spec/core/surgical-heal.md) | per-step divergence detection and repair |
| [`spec/core/targeting.md`](https://github.com/team-poem/cairn/blob/main/spec/core/targeting.md) | multi-locator targets that survive redesigns |
| [`spec/core/judgment.md`](https://github.com/team-poem/cairn/blob/main/spec/core/judgment.md) | three-layer evidence and deterministic verdicts |
| [`spec/core/trace.md`](https://github.com/team-poem/cairn/blob/main/spec/core/trace.md) | the versioned trace event contract |
| [`spec/core/app-context.md`](https://github.com/team-poem/cairn/blob/main/spec/core/app-context.md) | optional host app knowledge: input, lifecycle, repair and provenance |
| [`spec/core/secrets.md`](https://github.com/team-poem/cairn/blob/main/spec/core/secrets.md) | `{name}` secrets: filled at run time, scoped to a site, never frozen |

## LLM backends

Set a key and cairn picks the backend. With no key at all, a local Claude Code install (the default fallback) or the OpenAI Codex CLI both work key-less.

| Backend | How it is selected |
| --- | --- |
| Anthropic | `ANTHROPIC_API_KEY` |
| OpenAI | `OPENAI_API_KEY` |
| Gemini | `GEMINI_API_KEY` |
| Claude Code | local install, no key (default fallback) |
| Codex CLI | local install, reuses your ChatGPT login |

Force one with `createLlmClient({ backend: "codex" })` or the `CAIRN_LLM_BACKEND` env var.

If your model is not supported, implement the `LlmClient` port or open an [issue](https://github.com/team-poem/cairn/issues/new/choose).

## Contributing

cairn takes pull requests. See [`CONTRIBUTING.md`](https://github.com/team-poem/cairn/blob/main/CONTRIBUTING.md) for the workflow (Conventional Commits, an issue link per PR, the `spec/architecture.md` invariants).

## License

[MIT](https://github.com/team-poem/cairn/blob/main/LICENSE).
