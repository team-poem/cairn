# Trace — unified lifecycle event contract

> Status: **implemented** (#143) — the engine emits this stream through the `TraceSink` port,
> and ships the stored serialization as the `JsonlTraceSink` adapter (#160). Header version **1.21**.
> Field names bind.

## One line

Everything a run does becomes **one flat, ordered, versioned sequence of events** — the live
stream and the stored trace are two serializations of the same model — so a consumer can watch
it live, store it, replay it in a viewer, and *audit* what a green actually proved.

## Model (agreed in #125)

- Lifecycle: **run → case → phase** (`discover` · `explore` · `replay` · `heal`).
- Events are **flat**. Correlation is by reference (`caseRef`, `stepRef`), never containment —
  heal events are not children of replay steps; presentation builds trees, the contract doesn't.
- Attach where it belongs: **usage** at run/case end · **verdict** at case end · **evidence**
  per step.
- A bare `runScenario` (no suite) is a run with **one implicit case** (`caseRef` = scenario
  name) — so every consumer reads one shape.

## Envelope — ordering + correlation + typing, nothing else

```jsonc
{ "seq": 12, "ts": 1789300000000, "phase": "replay", "kind": "step",
  "caseRef": "login", "stepRef": 3, "payload": { /* per-kind */ } }
```

| field | role | notes |
|---|---|---|
| `seq` | total order | monotonic per trace |
| `ts` | wall clock | epoch ms |
| `phase?` | phase scoping | `discover · explore · replay · heal` — **absent on lifecycle events** (trace/run/case start·end) |
| `kind` | event typing | dispatch key; unknown kinds are skippable (compat rule below) |
| `caseRef?` | correlation | `SuiteCase.id`; absent on run-level events |
| `stepRef?` | correlation | step index in the (frozen) scenario |
| `payload` | the data | per-kind shape, evolves under the header version |

Deliberately **not** in the envelope: `version` (rides in the header event — once per trace,
below) and `level` (severity is derivable from `kind`; a viewer that wants a red/yellow/green
lane maps kinds, the contract doesn't pre-chew presentation — same stance as #125).

## Header — version once, first event

`kind: "trace"` is always `seq: 0`:

```jsonc
{ "seq": 0, "ts": ..., "kind": "trace",
  "payload": { "version": "1.21", "runId": "…", "engine": { "name": "cairn", "version": "2.5.0" } } }
```

- **Stored trace**: a file is read from the top → the header is naturally first.
- **Live stream**: mid-stream attach is a *transport* problem, not a contract problem — a
  subscribe API re-delivers the header (and current `case-start`) to a late joiner, the way a
  broadcast channel greets you with "you're on episode N". The contract stays
  serialization-agnostic; per-event `version` would be pure duplication.

## Kinds (per level / phase)

| level·phase | kind | payload carries | source of truth today |
|---|---|---|---|
| lifecycle | `trace` | `version`, `runId`, `engine` | — (new) |
| lifecycle | `run-end` | `passed`, `usage` | `SuiteResult` |
| lifecycle | `case-start` | `id`, `intent`, `skillRef`, `cached` (hit vs. discover) | `SuiteCase` + cache check |
| lifecycle | `case-end` | `verdict`, `usage`, `discovered`, `heals`, `truncated?` | `SuiteVerdict` |
| lifecycle | `budget-exhausted` | `limit`, `configured`, `modelCalls`, `elapsedMs`, `phase`, `operation?` | [run budget](run-budget.md); precedes owned `case-end` with `failure: "budget"` |
| discover / explore / heal | `selection` | prepared decision ID, observation ID, purpose, fixed-size selection counts | actual decision input; **not** model admission or dispatch evidence (#302) |
| discover | `action` | proposed `step`, its `intent` (the reason), `ok`/`error` | discover loop |
| discover | `gate` | `gate: policy \| ambiguity \| grounding \| parse-retry \| unproven-action \| idle-scroll`, what was blocked/dropped/nudged/left unproven, why | `ActionPolicy` vet (#77) · nth refusal (#127) · grounding drop (#99) · malformed-reply nudge · an action no check can express (#184) · a scroll the freeze dropped, `stepRef` = its original index (#177) |
| discover / explore / heal | `gate` | `gate: action-eligibility`, the verb and `reason: measured-disallowed` only | an action a Driver or host measured as disallowed on its observed target, rejected before dispatch (#352) |
| discover / explore / heal | `gate` | `gate: action-no-progress`, a reason and an optional terminal code | a repeat click was blocked, the loop stopped after repeated clicks, or the driver could not confirm an input (#353) |
| discover / explore / heal | `gate` | `gate: perception-binding \| reference-binding`, fixed contract diagnostic without rejected model/page fields | rejected observation construction or reference binding |
| discover | `gate` | `gate: declared-selection`: a decision named an unknown or already used selection, a non-click action, or extra locator fields | [declared selections](discovery-selection.md); fixed reason only |
| discover / explore | `gate` | `gate: page-guidance`: provider failed, timed out, invalid or oversized output, expired guided observation (including before the model call), discarded guided `done` assertions, or repeated expiration | [page guidance](page-guidance.md); never guidance text, hashes or URLs |
| discover | `freeze` | `ref`, `caseHash`, assertion counts by origin, `truncated?`, `unprovenAction?` (`METHOD url`, #184), `observedBeforeLastMutation?` (`string[]` destinations, #203), `unattributedCriteria?` (`string[]` host criterion ids with no attributed request check, #355) | `SkillStore.freeze` |
| replay | `step` | `ok`, `skipped?`, `error?`, `attachment?` (screenshot ref) | `StepProgress` |
| replay | `assertion` | the assertion, `passed`, `detail?`, `origin`, `checkedBy` | `AssertionResult` |
| heal | `heal` | `layer: locator \| step`, `broke` → `became`, `judgedBy: original` | locator `Heal` (`onHeal`) · `StepHeal` |

**Replay environments describe the executed copy.** When `replayEnvironment` is set,
`step` URLs and page-assertion destinations (including root destinations) use the target
origin. Request expectation strings remain canonical, while observed URLs and evidence
come from the actual execution environment. The original assertions used to judge a heal
are the original goal assertions after this runtime page-URL transformation; the stored
skill is unchanged. Suite `skillRef` and `caseHash` still identify the canonical freeze.
A cache miss or invalid entry ends the case without step events; `cached` on `case-start`
records cache presence, not whether replay happened. No trace schema change is required.

**Heal is three layers, one phase.** Locator heal (a target substitution) and surgical step heal
(a corrective step) each emit a `heal` event — `broke → became` is a target pair or a step pair,
told apart by `layer`. **Outcome-heal** (the full re-discovery in `run.ts`) is not one event: it
re-runs discovery, so it emits *the discover kinds* (`action` · `gate` · `freeze`) **under
`phase: heal`** — the phase says *why* it ran, the kinds say *what* ran. Implementable today:
outcome-heal calls `discover()` directly. Its verdict is still judged by the **original**
assertions (surgical-heal P2), which is what keeps the phase auditable.

**Gate firings are first-class events, not silence** — a policy block, an ambiguity refusal, or
a grounding drop each changed what the engine did; a trace that omits them shows a cleaner run
than the one that happened.

## Trust — what each criterion demands of the payloads

| criterion | contract answer |
|---|---|
| *what green means* | every `assertion` event carries `origin: user \| derived \| unknown` (user = merged from `SuiteCase.expect`/`assertions` at freeze; derived = `deriveAssertions` grounding; unknown = a skill frozen before provenance existed — see below) and `checkedBy: code \| model` (mechanical kinds = code; `expect` criterion = `LlmCritic`). A report can then say "12/20 cases verified against *user* criteria" instead of pretending all greens are equal. |
| *visibility into what ran* | `step` events with per-step screenshots (attachment refs) + `action` events carrying discover's `intent` — the trace shows both what was done and *why the model chose it*. |
| *auditable heals* | every heal layer leaves marks: locator/step heals as `heal` events recording `broke → became` with `judgedBy: original`; outcome-heal as a full `phase: heal` discover sequence. The original step stays in the trace as the earlier `step` event (flat model: nothing is overwritten), and the verdict is still judged by the **original** assertions (surgical-heal P2 stance). Audit = diff two events. |
| *operational record* | "200 runs, 2 heals, 1 real regression" is a *fold over stored traces* — countable from `case-end` + `heal` events with no extra bookkeeping. The contract adds nothing; it just refuses to lose the inputs. |

## Freeze-format implication — assertion provenance

`origin` cannot be reconstructed at replay: the suite merges user criteria into the frozen
assertion array (`suite.ts`) and `Assertion` carries no provenance marker, so "user vs. derived"
is lost the moment the freeze is written. The contract therefore requires an **additive skill-format
change**: freeze records `origin: "user" | "derived"` on each assertion. A skill frozen before
this shipped has no marker — readers surface those as `origin: "unknown"`, never guess (same
fail-closed stance as the missing-`caseHash` rule). Undeclared fields already ride through
`Scenario` unchanged, so old files stay loadable.

## Attachments — refs in the payload, bytes in the serialization

The payload never carries binary — a `step` event says
`attachment: "<id>"`. Each **serialization** decides where bytes live: the live stream MAY
inline a data URL for immediacy; the stored artifact keeps sidecar files keyed by id (a trace
you can `less`, attachments you can `open`). Same model, two serializations — applied to bytes.

**The id is the event's `seq`** (decided in #160). `seq` is unique and totally ordered by
construction, which is exactly what `(caseRef, stepRef)` is not: a heal re-runs a step, so the
same `stepRef` legitimately produces two frames — correlation by reference keeps one and loses
the other, which is fine for a viewer and wrong for an audit. Grammar: `<seq>`, or `<seq>-<k>`
if an event ever carries more than one attachment (suffix *within* the event — never a second
counter). The **Tracer stamps it**, since `seq` is the envelope's to assign; call sites hand the
emitter bytes and never an id.

**Sidecars resolve by naming convention alone** — no manifest, ever. A run that ends mid-write is
normal, so anything written at close is the wrong place for an index: the stored serialization
writes `<trace-file-without-extension>/<id>.<ext>` as each attachment arrives (with the
conventional path, that reads `<runId>/<seq>.png` next to `<runId>.jsonl`). A reader resolves an
id by looking for `<id>.*` there; the directory listing *is* the index, so every attachment a
truncated run already wrote stays readable.

**A sink that stores no bytes gets no refs.** `TraceSink.attach` is optional; when it is absent
the engine never captures a screenshot for the trace at all (same zero-cost stance as an absent
sink) and the field stays off the payload — a ref nothing can resolve is worse than no ref.

## Contract identity (#196, version 1.9)

Optional `contract` and `provenance` fields are added to freeze payloads and verdicts in `case-end`.
The freeze describes authoring; the verdict describes the current declared judgment inputs.
Missing/legacy identity remains unknown. See [contract-identity.md](contract-identity.md) for
canonicalization, opaque judges and context hashes. No raw app description is included and no
existing event envelope changes.

## Binding diagnostics (#221, version 1.6)

Each rejected observation construction emits `gate: perception-binding`. A valid JSON decision
whose observation reference cannot bind emits `gate: reference-binding`, not `parse-retry`.
These events have no `stepRef`: a rejected attempt did not produce a frozen step. They do not
fabricate an `action`, invoke `onStep`, or become an explore page finding. Messages are fixed
engine-owned descriptions, with no rejected ref, value, description, or model reason echoed.
A sequence of rejected captures remains observable even if it exhausts the loop before any
model decision. Fresh-capture recovery and original snapshot/callback error propagation remain
unchanged, and the existing Tracer isolates sink failures.

Discover preserves its supplied phase, including `heal` during outcome re-discovery. Standalone
explore accepts optional `trace: TraceScope` using the public `startTrace(...).scope(...)` API;
it emits these binding diagnostics under `phase: explore`, including an invalid final outcome
capture. This is limited diagnostic coverage, not a full explore lifecycle event stream. Hosts
own the scope and trace lifecycle as they do for standalone discovery. The 1.6 addition extends
two gate values and one phase value; the envelope is unchanged.

## Versioning — header `major.minor`

Version 1.21 adds `collection-append` for each pending declaration when the next input
closes a growth interval. A `waitFor` does not close it or take credit for late renders. The payload contains only the one-based loading action number
(`action`, counting entry navigation) and the appended member count (`count`).

Version 1.20 adds `gate: declared-selection` for a discovery decision that cannot consume a declared
selection (#343), and the `selection-unbound`, `selection-failed` and `selection-unproven` truncation
reasons. The gate
carries a fixed reason only. After a consumed selection, a `grounding` gate carries only the
assertion kind and a fixed reason, `unprovenAction` names only a request sent before the
selection, and no `action` event from the selection on carries the model's `intent`. See
[declared selections in discovery](discovery-selection.md).

Version 1.19 adds the optional `freeze.payload.unattributedCriteria` (#355): the host criterion ids
no surviving request check was proposed for. Advisory; present only when criteria were supplied and
some are unattributed. The envelope is unchanged.

Version 1.18 adds the `action-no-progress` gate for the opt-in [click repetition policy](action-outcomes.md).
Each refused repeat emits a gate without recording an executed step; a later decision can still recover.
Its terminal code is `action-no-progress` for repeated clicks. If an input may have been sent
without confirmation, the code is `click-dispatch-uncertain` for a click and
`action-dispatch-uncertain` for another input. Neither receipts nor compared page data enter the trace.

Version 1.17 adds `gate: action-eligibility` (#352). It fires when a Driver or host measured the
chosen action as disallowed on the exact observed target and the engine rejected it before
dispatch. The payload is `action` (the verb only) and `reason: "measured-disallowed"`; it carries
no element name, ref, value or URL. See [targeting](perception.md#measured-action-eligibility-352).

Version 1.16 adds optional diagnostics to `page-guidance` gates for a discarded scoped click
(#356). `scopeStatus` is `scope-changed`, `target-ambiguous`, or `scope-unverifiable`.
`targetUnambiguous` reports whether exactly one target matched when known. When the two
captures can be compared, `addedInside`, `removedInside`, and `changedInside` count nodes in
the declared scope; a change to state or position counts once per surviving node. The
corresponding `addedOutside`, `removedOutside`, and `changedOutside` counts are optional:
both captures must provide comparable outside measurements. Omission means unknown, not
zero. An outside change alone does not emit a gate. No IDs, locators, values, URLs, or
guidance text are included in these fields. If a scoped click may have been submitted but its
outcome was not confirmed, a terminal `page-guidance` gate carries code
`click-dispatch-uncertain`. The incomplete result uses the same truncation reason. This is
not a scope expiration; the gate includes neither scope counts nor the Driver's error text.

Version 1.15 adds the `page-guidance-expired` truncation reason (#340) to Scenario, ExploreReport
and `case-end`, and a terminal `page-guidance` gate with that `code`, `expirations` and `limit`.
The fixed diagnostic is emitted only when finalization returns incomplete for repeated guidance
expiration; cancellation/budget failure keeps its own result. It is separate from scroll
`no-progress`, carries no page data and does not identify an application defect.

Version 1.13 adds `gate: page-guidance` with fixed reasons. See [page guidance](page-guidance.md#trace).

Version 1.14 adds optional `required: true` to assertion payloads. An inconclusive required check
prevents green; optional inconclusive checks retain their existing semantics. Intermediate capture
records and bytes are not automatically emitted to this stream; see [evidence capture](evidence-capture.md).

Version 1.11 adds `selection`, a content-free prepared decision-input summary. See below.

Version 1.12 adds the optional `no-progress` gate for incomplete discovery/exploration (#309).
Its payload contains `reason: "no-progress"`, `code: "no-progress"`, `repeatedTransitions` and
`recoveryTurns`, and optional `lastDirection`. A scroll rejected by that policy uses the existing `policy` gate with the same
optional counters and an actionable reason. No page text, URL, region identity, state signature
or reusable fingerprint is included in these new diagnostics. This is an authoring safeguard,
not proof that the app is defective; ordinary action/evidence events remain unchanged.
`case-end.payload.truncationReason?: "no-progress"` carries the same stable reason through suite
and outcome-heal completion, including budget-wrapped runs. It does not replace `truncated`.

Version 1.8 adds `assertion.payload.reason: inconclusive` for missing custom evidence.
Its `passed: false` does not mean an app failure; render it as inconclusive. Case verdicts
may carry `failClosed: all-inconclusive` when no check could be judged.

Version 1.10 adds `budget-exhausted` and `verdict.budget`, with `failure: "budget"`.
This is an execution stop, not an app regression. See [run budgets](run-budget.md).

- **minor** = additive: a new `kind`, a new optional payload field, a new value of an existing
  enumerated field (a `gate` reason). Viewer rule: skip unknown kinds/fields *but count them*
  ("3 events this viewer doesn't render"), render an unknown enum value generically — never
  silently drop.
- **major** = envelope or semantics change. Viewer rule: refuse with a clear message, don't
  guess.

## Decided in review (#173)

- **`Verdict.failure`** (`flow` · `script` · `environment`) rides wherever a `Verdict` already does:
  `case-end.payload.verdict` on the bare run and the suite. No header bump — the payload is the
  verdict object itself, a viewer renders it generically, and the next bump folds the field into
  the contract text. `run-end` stays `passed` + `usage`; a run-level class is `suiteExitCode`'s
  business, not the trace's.

## Decided in review (#212)

- **`step.payload.errorKind`** and **`assertion.payload.statuses` / `reason`** carry the typed
  signals `classifyFailure` reads (`Verdict.failure`, #173), so a viewer can reproduce the class
  from the trace without parsing `detail`. `case-end.payload.verdict` already carried
  `results[].statuses`/`reason` and `failClosed` by virtue of being the verdict object; the live
  events now say the same. Header goes to **1.5**: optional payload fields, minor rule.

## Decided in review (#197)

- **`Verdict.proof`** rides wherever a `Verdict` already does (`case-end.payload.verdict`, the JSON
  reporter, `SuiteVerdict`), the way `Verdict.failure` does since #173. No header bump: the payload
  is the verdict object itself. `run-end` stays `passed` + `usage`.

## Out of contract (separate tracks)

- **Ratification / review UX** — runner-side concern.
- **Flake detection** — the red-side trust axis ("is this red real?"); needs accumulated real
  cases before a mechanism is worth designing.

## Decided in review (#140)

- **Per-assertion live events stay** — the `case-end` rollup needs them anyway.
- **Explore phase was deferred until requested.** Version 1.6 (#221) adds `explore` for the
  requested binding-rejection diagnostics described above. Full explore lifecycle tracing
  remains outside this change (vocabulary is earned, not added speculatively).

## Decided in implementation (#143)

- **The outcome-heal re-judgment emits `assertion` events under `phase: heal`** — the kinds
  table binds `assertion` to replay, but the outcome-heal rule ("the phase says *why* it ran,
  the kinds say *what* ran") extends to the verdict: the re-judged results are assertion events
  that ran *because* of a heal, and stamping them `replay` would hide that.
- **The model's `done` decision is an `action` event** — `{ done: true, ok: true, intent? }`,
  no `step`. Without it, a discovery that stopped on the model's own judgment is
  indistinguishable in the trace from one a `policy.stop` ended — "why discovery ended" is
  audit information, not silence.
- **A bare run's `case-start` says `cached: true`, read as "the scenario pre-existed"** — a bare
  `runScenario` was handed a scenario, so nothing was discovered this run; `cached` means
  "no discovery happened", not "a store served a hit" (a bare run has no store at all).
- **`case-end.heals` counts locator + step heals only** (mirror of `SuiteVerdict.heals`) — an
  outcome-heal is not in the count; it is visible as the `phase: heal` discover sequence itself,
  so counting it too would double-report the same repair.

## Decided in implementation (#160)

- **The stored serialization ships with the engine** (`JsonlTraceSink`) — the spec's "two
  serializations of one model" only holds if the engine carries both; otherwise every embedder
  re-implements persistence slightly differently and "a stored trace" stops being one format.
- **Attachment id = `seq`, sidecars by naming convention** (§Attachments) — closing the last
  open item. Header goes to **1.1**: `step.payload.attachment` is an additive optional field,
  so a 1.0 reader skips it under the minor rule.

## Decided in implementation (#190)

- **`freeze.payload.unprovenAction`** carries the #184 advisory (`METHOD url`) next to
  `truncated`, so a suite trace names the unproven action at the freeze, not only in the `gate`
  event — and `SuiteVerdict` carries the same field for the reporter line. Header goes to
  **1.2**: an additive optional field, minor rule.

## Decided in review (#203)

- **`freeze.payload.observedBeforeLastMutation`** summarizes destinations whose frozen `navigated`
  assertions carry the same-named provenance marker. The optional `string[]` is absent when no
  destination is marked. Both fresh discovery and outcome-heal re-freeze emit it; a heal summarizes
  the original goal assertions it preserves, not the re-discovery's discarded proposals.
- **`SuiteVerdict.observedBeforeLastMutation`** carries the same summary on fresh and cached runs,
  including `onCase` and suite CLI/report output. Individual assertion events/results retain the
  assertion marker. It is advisory: **do not use the marker alone as a failure gate without
  additional evidence**, because legitimate on-page saves match it too.
- Header goes to **1.3**: additive optional freeze payload and assertion metadata fields under the
  minor rule. No duplicate scenario-level field or new failure/gate event is introduced.

## Open

- *(none — the attachment id scheme was the last one, closed in #160.)*

## Prepared selection diagnostics (#302, version 1.11)

Supplying the existing trace scope enables `selection` events for discovery, exploration,
ordinary locator repair and surgical step repair. `runScenario` forwards its case scope to both
healers; standalone browser consumers pass `trace` in the healer options. Outcome re-discovery
uses `purpose: discover` with `phase: heal`. Hosts own standalone trace lifecycles as before.

The event is emitted after building the decision prompt, immediately before calling the wrapped
model port. `stage: prepared` means **prepared**, not admitted, sent, completed or executed.
A budget wrapper can still refuse this call, and a custom model client may never make a wire
request. Model admission/transport outcomes are not tracked by this event. Never count these
events as usage; use the existing usage/budget records. No new admission hook or budget change
is introduced. A policy stop before prompt construction, an invalid observation, a guided URL
mismatch detected before the model call (#344), a healer that
has reached its attempt limit, and explore's final observation-only capture emit no selection
event. Existing binding diagnostics still describe rejected observations.

`observationId` is the engine's temporary observation ID, never a Driver ref. `decisionId` adds
an observation-local attempt suffix. Correlate within the trace/run, not across runs or by
`stepRef`: invalid JSON or a rejected action can consume a decision without producing a step.
Selection events deliberately have no `stepRef`. These IDs are not persisted in frozen tests.

The payload contains:

- `raw`, `perceived`, `eligible`, `selected`: each has `count` and fixed role buckets
  `button`, `link`, `input`, `choice`, `text`, `other`. Unknown/custom roles map to `other`;
  raw role strings never become keys. Counts are nonnegative integers bounded by their input
  arrays; payload size does not grow with the number or content of candidates.
- `excluded.occluded`: post-perceive rows removed by positive occlusion.
- `excluded.clickableRegionOrQuota`: remaining rows removed by clickable-region de-nesting
  or the promotion quota. Rows retained for intent evidence are **not** exclusions.
- `capOmitted`: eligible rows not in the final selection, after evidence-slot replacements.
- `purpose`: `discover`, `explore`, `locator-heal` or `step-heal`.

`perceived.count = excluded.occluded + excluded.clickableRegionOrQuota + eligible.count`;
`eligible.count = selected.count + capOmitted`. Role buckets sum to their stage's count.
The selector supplies these summaries from its actual candidate arrays and final result; tracing
never reranks. `raw` describes the Driver snapshot, not every DOM node. `perceived` describes
the input after the host transform and existing value redaction. The difference between raw
and perceived counts is **not** a removal reason or identity diff: hosts can add, duplicate,
reorder or transform rows, including with unchanged counts. Counts cannot identify a specific
missing control or establish which rendered row the model chose. No detailed candidate audit
is introduced by this issue.

No raw names, values, URLs, HTML, prompts, role strings, region identifiers, Driver refs or
content hashes enter this new payload. This does **not** sanitize older action/assertion events.
No additional capture, model call or network request is made. Without tracing, role summaries
are not computed; throwing sinks remain isolated from dispatch and proof.

The finite-choice locator pilot continues to use its separate `target-choice` audit. It does
not emit `selection`: its candidate validation/admission is not the ordinary prompt path.
Injected `LlmClient` implementations used by these built-in paths receive the same diagnostics.
Model calls outside these paths, custom healer internals, assertion proposals and semantic
judgment are outside this event's coverage. Healthy mechanical replay emits no selection event
or model call.

Reproduce the synthetic real-browser check with `npm run build && npm run test:selection`.
It uses local HTML, real Chrome/MCP and scripted model replies, comparing tracing off/on/throwing
and then replaying the same frozen scenario without a model. It is not a live-model evaluation
or evidence of performance improvement.

## Decided in review (#177)

- **`gate: idle-scroll`** — a scroll step discover took while wandering, dropped at freeze because
  its request tail was empty and the step after it (or nothing, for a trailing scroll) did not need
  the position. The event's `stepRef` is the step's index as the `action` events emitted it, so a
  viewer can reconcile the frozen file's shorter step list with the actions it saw (subtract the
  `idle-scroll` gates before an `action`'s `stepRef` to find its frozen index). Header goes to
  **1.4**: a new value in an existing enumerated field, minor rule — a 1.3 viewer renders the gate
  generically, a typed consumer with an exhaustive switch on `gate` sees a compile-time break, not
  a runtime one.

## Target-choice pilot (version 1.7)

The opt-in locator-only pilot emits `kind: target-choice`, `phase: heal` with the original
`stepRef`. Its payload records provider, requested/resolved model, question version, observation
ID, candidate-set SHA-256 and engine candidate keys, selected key/full distribution/confidence,
explicit threshold (null means hold), fail-only fallback outcome, latency, request-attempt flag
and available token usage. No credential, input value, raw driver ref, response body or page text
is stored in this event. No model call means no decision event; the existing failed step describes
missing evidence/candidate overflow.

A selected decision is not a successful heal. The same step's `step` event verifies dispatch and
the original post-condition; `heal` is emitted only after that check. Original `assertion` events
and `case-end` contain final verification. Correlate all by caseRef/stepRef, not numeric confidence.
The existing RunUsage counters include actual Jev requests as model calls; a healthy replay
remains at zero. Provider usage is measured only when present. This additive event changes no
proof grade, verdict rule, or assertion. Old viewers skip/count the unknown kind.
