/**
 * The execution body: Context → Plan → Execute → Judge → Report. Every variable behavior
 * is injected (invariant #2); with a fixed-scenario Planner + deterministic Critic, no LLM
 * runs (invariant #4).
 */
import type { CustomAction, Driver, Harness, StepHandler, StepHealer } from "./ports.js";
import { withBudget, withWorkflowEntry, budgetScope, BudgetExceededError, budgetResult, rethrowBudget, type BudgetOptions, type BudgetScope } from "./budget.js";
import type { AssertionResult, Evidence, ExecutedAction, Result, RunUsage, Step, StepProgress, Verdict, FailureClass, Scenario, VerdictProof, Assertion } from "./types.js";
import { errorKindOf, stepError } from "./errors.js";
import { validateSecrets, type Secrets } from "./secrets.js";
import { Appends } from "./append.js";
import { isCollectionStep, validateCollectionTarget } from "./collection.js";
import { conditionMet, defaultStepHandlers, DEFAULT_LOCALE_PREFIXES, pollCondition } from "./steps.js";
import type { RequestMatchOptions } from "./requests.js";
import type { ConditionMatchOptions } from "./steps.js";
import { assertionPayload } from "./trace.js";
import type { TraceScope } from "./trace.js";
import { compareContracts, scenarioContract, copyProvenance } from "./contract.js";
import type { JudgmentOptions } from "./contract.js";
import { EvidenceCaptureSession, type EvidenceCaptureOptions } from "./evidence-capture.js";
import { SelectedItemEvidenceSession, type SelectedItemEvidenceOptions } from "./selected-item-evidence.js";
import { applyReplayCleanup, type ReplayCleanupOptions, type ReplayCleanupDecision } from "./replay-cleanup.js";

/** Default per-step post-condition readiness window: after a step runs, its `expect` is *waited for*
 * (polled) up to this long before it counts as diverged — so an async effect (a submit's request
 * landing, a deferred redirect/re-render) is caught instead of raced. Deterministic; no LLM
 * (invariant #4). Tunable via `RunHarnessOptions.expectTimeoutMs`. */
const DEFAULT_EXPECT_TIMEOUT_MS = 2_000;

/**
 * Seams a host (CLI, desktop app, CI) plugs into — the engine emits/accepts, the host
 * decides what to do. `onStep` for a live timeline, `captureScreenshots` for visual
 * replay, `signal` for a Stop button, `actions` for product-defined interactions. None of
 * these put UI in the engine.
 */
export interface RunHarnessOptions extends BudgetOptions {
  /** Declared judge configuration. A generic Critic is opaque by default: supply a
   * judgmentKey or explicitly describe built-in semantics with opaque: false. */
  judgment?: JudgmentOptions;
  signal?: AbortSignal;
  onStep?: (progress: StepProgress) => void;
  captureScreenshots?: boolean;
  evidenceCapture?: EvidenceCaptureOptions;
  selectedItemEvidence?: SelectedItemEvidenceOptions;
  /** Use an approved replay plan only under the host's current removal contract. */
  replayCleanup?: ReplayCleanupOptions;
  /** Product-defined interactions for `{ kind: "custom", name }` steps, registered by name. */
  actions?: Record<string, CustomAction>;
  /** Replace the Execute-stage dispatch chain entirely (advanced); defaults to built-ins + `actions`.
   * A custom chain fills `{name}` secrets only if it includes `new BuiltinStepHandler(secrets)` — `secrets` below is not applied to it. */
  stepHandlers?: StepHandler[];
  /** Repair a step whose `expect` fails (surgical self-heal); absent → a diverged step just fails. */
  stepHealer?: StepHealer;
  /** How long a step's `expect` is polled (readiness) before it counts as diverged. Default 2000ms. */
  expectTimeoutMs?: number;
  /** Snapshot of the run's LLM usage, taken after Judge and attached as `result.usage` — so every
   * report carries its own cost proof (a clean replay shows `llmCalls: 0`). */
  usage?: () => RunUsage;
  /** First-path-segment prefixes URL matching may strip as locales (fallback only, #86). Which
   * segments are locales is an app trait the consumer declares — the engine default is a small
   * conservative list (`DEFAULT_LOCALE_PREFIXES`); override it when the app serves other locales
   * or has real routes that look like locales (`/my`, `/tv`). `[]` disables stripping. */
  localePrefixes?: readonly string[];
  /** API host scope shared by step expects and explicit waits. */
  requestMatch?: RequestMatchOptions;
  /** Per-event trace scope (spec/core/trace.md) — `step`/`assertion`/`heal` kinds; absent → no emission. */
  trace?: TraceScope;
  /** Values for `{name}` placeholders in `type` steps, filled at run time and never frozen (#174).
   * A scoped secret (`{ value, origin }`) is refused on any page outside its origin. */
  secrets?: Secrets;
}

/** Route one step to the first handler that supports it; record success/failure either way. */
async function executeStep(handlers: StepHandler[], step: Step, driver: Driver, budget?: BudgetScope): Promise<ExecutedAction> {
  try {
    budget?.check();
    const handler = handlers.find((h) => h.supports(step));
    if (!handler) throw stepError("handler", `no step handler for kind "${step.kind}"`);
    if (budget) await budget.operation("step.execute", () => handler.execute(step, driver));
    else await handler.execute(step, driver);
    return { step, ok: true };
  } catch (err) {
    rethrowBudget(err);
    const errorKind = errorKindOf(err);
    return { step, ok: false, error: err instanceof Error ? err.message : String(err), ...(errorKind ? { errorKind } : {}) };
  }
}

/**
 * Run a step with per-step `expect` verification (spec/core/surgical-heal.md): skip if it already
 * holds (safe idempotency — gated on `expect`, so never a false pass), else execute and require it
 * to hold afterwards (catches a step that ran but didn't reach its outcome). Deterministic; a
 * divergence goes to `healer` when one is supplied, otherwise the step fails.
 */
async function runStep(
  handlers: StepHandler[],
  step: Step,
  driver: Driver,
  index: number,
  expectTimeoutMs: number,
  urlMatch: ConditionMatchOptions,
  healer?: StepHealer,
  trace?: TraceScope,
  onExecuted?: (action: ExecutedAction) => void,
  budget?: BudgetScope,
  signal?: AbortSignal,
): Promise<ExecutedAction> {
  // A `requestStatus` expect is event evidence over the run's CUMULATIVE request log, not page
  // state: an idempotency pre-check would be satisfied by an earlier step's (or page-load's)
  // matching request and silently skip this step. Pre-check only state-like conditions, and gate
  // request matching to requests observed after this step started (watermark).
  // An `expect` with no field set (`{}`) names no condition: treat it as absent, so it can
  // neither pre-satisfy the skip nor count as a post-condition (fail closed, #69/#137).
  const expect = step.expect && Object.values(step.expect).some((v) => v !== undefined) ? step.expect : undefined;
  const collection = isCollectionStep(step);
  // Existing page state cannot establish that this run's declared collection selection was exercised.
  if (!collection && expect && expect.requestStatus === undefined && (await conditionMet(driver, expect, 0, urlMatch))) {
    // Already satisfied — safe skip, but never a SILENT one: the marker keeps a wrongly
    // pre-satisfied expect (the #56→#86/#87/#96 failure class) observable to hosts (#86).
    return { step, ok: true, skipped: true };
  }
  const sinceRequestIndex = expect?.requestStatus
    ? (await driver.observe()).logic.requests.length
    : 0;
  const result = await executeStep(handlers, step, driver, budget);
  onExecuted?.(result); // retain dispatch evidence if post-condition polling/repair is interrupted
  if (!result.ok || !expect) return result;

  // Wait for the post-condition (readiness), don't check once — an async effect may land after the step.
  if (await pollCondition(driver, expect, expectTimeoutMs, { sinceRequestIndex, urlMatch })) return result;

  // Diverged: ran but `expect` didn't hold within the window — repair only this step.
  if (healer && !collection) {
    let declined = false;
    const heal = () => healer.heal(step, index, driver, () => { declined = true; });
    const healed = await (budget ? budget.operation("step.heal", heal) : heal());
    signal?.throwIfAborted();
    budget?.check();
    if (healed) {
      onExecuted?.({ step: healed.step, ok: true });
      if (await pollCondition(driver, healed.step.expect ?? expect, expectTimeoutMs, { sinceRequestIndex, urlMatch })) {
        trace?.emit({
          kind: "heal",
          phase: "heal",
          stepRef: index,
          payload: { layer: "step", broke: step, became: healed.step, judgedBy: "original" },
        });
        return { step: healed.step, ok: true };
      }
    } else if (declined) {
      // No replacement ran. The original action may have completed while repair was thinking.
      // Reuse its request watermark and matching rules; do not restart a wait or dispatch.
      let satisfied: boolean;
      try {
        // Budgeted drivers already guard each read and retain participant-specific stop reasons.
        satisfied = await conditionMet(driver, expect, sinceRequestIndex, urlMatch, budget ? undefined : signal);
      } finally {
        // Cancellation can arrive while a read's rejection propagates through the awaits.
        if (budget) budget.check();
        else signal?.throwIfAborted();
      }
      if (satisfied) return result;
    }
  }
  return { step, ok: false, error: `post-condition not met: ${JSON.stringify(expect)}`, errorKind: "post-condition" };
}

/**
 * Why a replay stopped collecting evidence partway, or `undefined` if every step ran. Assertions
 * only prove evidence that was *collected*: trailing steps never executed, so assertions satisfied
 * by the executed prefix must not read as a green (#90; same fail-closed stance as the
 * empty-assertion rule, #69). The string names the step and why, so a CI gate can tell "run didn't
 * finish" apart from "assertions failed"; a healed step is recorded ok, so a healed run is not
 * penalized. Pass the result as `finalizeVerdict`'s `incomplete`. A re-discovery is a loop rather
 * than a step list, so its "incomplete" is `Scenario.truncated` rendered as a reason — both feed
 * the same finalizer so a rule added there applies to both paths.
 */
export function blockedReason(actions: ExecutedAction[], totalSteps: number): string | undefined {
  const blockedAt = actions.findIndex((a) => !a.ok);
  if (blockedAt === -1) return undefined;
  const remaining = totalSteps - actions.length;
  return (
    `step ${blockedAt + 1}/${totalSteps} blocked: ${actions[blockedAt]?.error ?? "step failed"}` +
    (remaining > 0 ? ` (${remaining} later step(s) never ran)` : "")
  );
}

/** Fail a verdict for a reason the assertions could not see, keeping any detail the critic left. */
function failClosed(verdict: Verdict, why: string, kind: "blocked" | "truncated"): Verdict {
  return { ...verdict, passed: false, detail: verdict.detail ? `${verdict.detail}; ${why}` : why, failClosed: kind };
}

/** App-health guards: derived from the run's own traffic, not from what the flow set out to do. */
const GUARD_KINDS: ReadonlySet<string> = new Set(["no-failed-requests", "no-console-errors"]);

/**
 * The failures a re-discovery could conceivably repair: the goal assertions (`navigated`,
 * `request-status`, `custom`, `expect`), not the app-health guards. A 500 or a console error is
 * not a broken path — re-discovering cannot fix it, and a repair that reached the goal is still
 * the right path when a guard tripped on the way. Used on both ends of outcome-heal (#186): to
 * decide whether to re-discover at all, and as one half of whether to hand the repair back — the
 * other half is that the re-discovery reached `done` (`Scenario.truncated` unset), which this
 * function does not see: it filters `results` and never reads `passed` or `detail`.
 */
export function goalFailures(verdict: Verdict): AssertionResult[] {
  return verdict.results.filter((r) => !r.passed && r.reason !== "inconclusive" && !GUARD_KINDS.has(r.assertion.kind));
}

export type RediscoveryIneligibleReason = "passed" | "budget" | "collection-position" | "predicate-selection" | "environment" | "inconclusive" | "no-goal-failure";
export type RediscoveryEligibility = { eligible: true } | { eligible: false; reason: RediscoveryIneligibleReason };

/**
 * Whether a replay result may be repaired by re-discovering the scenario (#326), the same decision
 * `runScenario` makes before its outcome-heal. When several reasons apply, the first in the order
 * passed, budget, collection-position, predicate-selection, environment, inconclusive,
 * no-goal-failure is returned.
 * Accepts the critic's raw verdict as well as a finalized one: a raw verdict is finalized against
 * the result's actions first, so a budget stop or transport failure is classified before it is read.
 * Pure: no driver or model work. Eligible is not permission to dispatch (opt-in, cancellation and
 * budget still apply) and not acceptance (a re-discovery is still judged by `finalizeVerdict`).
 * A host may add its own conditions on top.
 */
export function rediscoveryEligibility(scenario: Pick<Scenario, "steps">, result: Pick<Result, "verdict" | "evidence">): RediscoveryEligibility {
  const { actions } = result.evidence.execution;
  // A finalized green always carries `proof` and a finalized red always carries `failure`.
  const finalized = result.verdict.passed ? result.verdict.proof !== undefined : result.verdict.failure !== undefined;
  const verdict = finalized ? result.verdict : finalizeVerdict(result.verdict, blockedReason(actions, scenario.steps.length), actions);
  if (verdict.passed) return { eligible: false, reason: "passed" };
  if (verdict.failure === "budget") return { eligible: false, reason: "budget" };
  // A re-discovery would replace a declared position with whatever it finds (#306).
  if (scenario.steps.some(step => isCollectionStep(step) && !("target" in step && step.target.collection?.choice)))
    return { eligible: false, reason: "collection-position" };
  if (scenario.steps.some(isCollectionStep)) return { eligible: false, reason: "predicate-selection" };
  // A missing secret or dead browser is not something a new path can supply (#173).
  if (verdict.failure === "environment") return { eligible: false, reason: "environment" };
  // Guards alone are the app's health, not the path (#186); an unjudged check is not a failed goal.
  if (!result.evidence.execution.blocked && goalFailures(verdict).length === 0)
    return { eligible: false, reason: verdict.results.some(r => r.reason === "inconclusive") ? "inconclusive" : "no-goal-failure" };
  return { eligible: true };
}

/**
 * The last word on a verdict, shared by replay and outcome-heal (#186). The critic judges the
 * assertions; `incomplete` is what the assertions cannot see about the run itself — a replay that
 * blocked (`blockedReason`, #90) or a re-discovery that ended before `done` — and either one means
 * the evidence stopped partway, so assertions satisfied by the prefix must not read as green. A
 * rule of that shape belongs here, not at a call site: the heal path once returned the critic's
 * verdict raw and silently skipped every rule the replay path applied.
 */
export function finalizeVerdict(
  judged: Verdict,
  incomplete?: string | { reason: string; kind: "blocked" | "truncated" },
  actions: readonly ExecutedAction[] = [],
  scenario?: Pick<Scenario, "unprovenAction">,
): Verdict {
  if (judged.budget) {
    const { proof: _proof, ...stopped } = judged;
    return { ...stopped, passed: false, failure: "budget" };
  }
  // A bare string is what `blockedReason` returns, so it means a blocked replay; a re-discovery
  // that ended before `done` says so with the object form.
  const cut = typeof incomplete === "string" ? { reason: incomplete, kind: "blocked" as const } : incomplete;
  const verdict = cut ? failClosed(judged, cut.reason, cut.kind) : judged;
  // A green says how much it is worth (#197), a red says what to do next (#173): the same
  // finalizer, so replay and outcome-heal never disagree about either. A host may finalize an
  // already-finalized verdict (a completion check of its own on top of a green), so whichever
  // colour the verdict ends up, the other colour's field is dropped — never both.
  const { proof: _proof, failure: _failure, ...bare } = verdict;
  if (verdict.passed) return { ...bare, proof: proofOf(verdict.results.filter(r => r.reason !== "inconclusive").map((r) => r.assertion), scenario?.unprovenAction) };
  return { ...bare, failure: classifyFailure(verdict, actions) };
}

/**
 * Grade what a set of checks can prove (#197), from the metadata the freeze already stamped:
 * `vacuous` (#137) says whether a check could fail at all, the kind says what a check speaks to.
 * Pure over assertions, so it grades a freeze before any replay (`cairn discover`) and a green
 * verdict after one with the same rule. `work` needs one non-vacuous `request-status` or `custom`
 * — the same test as `provesAnAction`, blind spot included: a `request-status` on a GET counts,
 * because the freeze cannot tell a page load from a read the flow needed, and changing that here
 * would silently change the #184 gate too. `judged` is an LLM `expect` with nothing mechanical
 * behind it. `arrival` is a destination alone. `none` is a green that would also be green on a
 * broken flow.
 */
export function proofOf(assertions: readonly Assertion[], unprovenAction?: string): VerdictProof {
  // Guards are the app's health, not the flow: counted by kind, and kept out of the vacuity
  // arithmetic — #137 stamps them vacuous on a clean start for its own gate, but a 500 mid-flow
  // still trips them, so "could not fail" would be false for them.
  const flow = assertions.filter((a) => !GUARD_KINDS.has(a.kind));
  const live = flow.filter((a) => a.vacuous !== true);
  const work = live.filter((a) => a.kind === "request-status" || a.kind === "custom").length;
  // The critic checks a destination only when `to` is non-empty (`if (assertion.to && …)`), so an
  // empty string is a bare `navigated`, not an arrival check — the same predicate on both sides.
  const arrival = live.filter((a) => a.kind === "navigated" && Boolean(a.to)).length;
  const judged = live.some((a) => a.kind === "expect");
  return {
    grade: work > 0 ? "work" : judged ? "judged" : arrival > 0 ? "arrival" : "none",
    discriminating: live.length,
    vacuous: flow.length - live.length,
    work,
    arrival,
    guards: assertions.length - flow.length,
    ...(unprovenAction ? { unprovenAction } : {}),
  };
}

/** Statuses that say the app refused the caller (credentials, rate) rather than the flow. */
const REFUSED: ReadonlySet<number> = new Set([401, 403, 429]);

/** Every status the critic saw was a refusal — a still-pending `0` or any other status means the
 * endpoint did something else too, and that is the flow's. */
const refusedOnly = (r: AssertionResult) => r.statuses !== undefined && r.statuses.length > 0 && r.statuses.every((s) => REFUSED.has(s));

/**
 * Name the red (#173): which of three next actions a failed verdict calls for, read from the
 * structured signals the verdict carries (#212) — never from `detail`, which is for people. First
 * match wins, and the order is the priority a CI gate wants: a step that could not run outranks
 * what the assertions say about a run that stopped early.
 *
 * - a blocked step → by its `errorKind`: `transport` or `handler` → `environment` (the run's
 *   machinery, or the host's wiring); `resolution`, `post-condition`, `timeout`, or an untyped
 *   throw → `script`. Read from `actions`, or from `failClosed: "blocked"` when a caller finalized
 *   without them (then `script`: nothing says otherwise);
 * - failing closed because the freeze proves nothing or the re-discovery ended before `done` →
 *   `script`;
 * - a goal assertion failed → `flow`, unless every failed goal is a `request-status` whose every
 *   observed status was a refusal → `environment`;
 * - only the app-health guards failed → still `flow` (a 500 is the same 500 whether a goal or a
 *   guard saw it), unless every failed request the guard saw was a refusal → `environment`;
 * - every failure is the judge's own (`reason` set: LLM failed, no handler) → `environment`. Last,
 *   not first: the app's own failures, goals and guards, are read before a judge that could not
 *   judge names the class, so LLM flakiness next to a real 500 still reads as the 500;
 * - otherwise `flow`: when unsure, a red is a regression until shown otherwise.
 */
export function classifyFailure(verdict: Verdict, actions: readonly ExecutedAction[] = []): FailureClass {
  if (verdict.budget) return "budget";
  const blocked = actions.find((a) => !a.ok);
  if (blocked) return blocked.errorKind === "transport" || blocked.errorKind === "handler" ? "environment" : "script";
  if (verdict.failClosed !== undefined) return "script";
  const failed = verdict.results.filter((r) => !r.passed && r.reason !== "inconclusive");
  const app = failed.filter((r) => r.reason === undefined); // what the app itself did, judge failures set aside
  const goals = app.filter((r) => !GUARD_KINDS.has(r.assertion.kind));
  if (goals.length > 0) return goals.every((r) => r.assertion.kind === "request-status" && refusedOnly(r)) ? "environment" : "flow";
  if (app.length > 0) return app.every((r) => r.assertion.kind === "no-failed-requests" && refusedOnly(r)) ? "environment" : "flow";
  if (failed.length > 0 || verdict.results.some(r => r.reason === "inconclusive" && r.required)) return "environment";
  return "flow";
}

export function runHarness(
  harness: Harness,
  task: string,
  opts: RunHarnessOptions = {},
): Promise<Result> {
  return withWorkflowEntry(opts, () => runHarnessEntry(harness, task, opts));
}

async function runHarnessEntry(harness: Harness, task: string, opts: RunHarnessOptions): Promise<Result> {
  let result: Result;
  try {
    result = await withBudget(opts, "replay", async (options, scope) => {
      if (!scope) return runHarnessWithinBudget(harness, task, options);
      return runHarnessWithinBudget({ ...harness, driver: scope.driver(harness.driver),
        context: { provide: task => scope.operation("context.provide", () => harness.context.provide(task)) },
        planner: { plan: ctx => scope.operation("planner.plan", () => harness.planner.plan(ctx)) },
        critic: { judge: (evidence, assertions, ctx) => {
          scope.phase = "judge";
          scope.evidence = evidence;
          return scope.operation("critic.judge", () => harness.critic.judge(evidence, assertions, ctx));
        } },
        reporter: { emit: async () => {} },
      }, task, options);
    });
  } catch (error) {
    if (!(error instanceof BudgetExceededError) || opts[budgetScope]) throw error;
    opts.trace?.emit({ kind: "budget-exhausted", payload: error.budget });
    if (opts.workflow) throw error; // the workflow owner publishes the stop result
    result = budgetResult(task, error);
  }
  // Publish only after the owner has accepted the final value, never a late green.
  if (opts.budget !== undefined || opts[budgetScope] || opts.workflow) await harness.reporter.emit(result);
  return result;
}

async function runHarnessWithinBudget(harness: Harness, task: string, opts: RunHarnessOptions): Promise<Result> {
  // Execute uses the step rules captured on entry. The supplied critic may still hold
  // the host's judgment options, so keep those live for the contract checks before and after Judge.
  if (opts.replayCleanup) opts = { ...opts, requestMatch: structuredClone(opts.requestMatch), localePrefixes: opts.localePrefixes?.slice(),
    stepHandlers: opts.stepHandlers?.slice() };
  validateSecrets(opts.secrets);
  const capture = opts.evidenceCapture ? new EvidenceCaptureSession(opts.evidenceCapture, "replay", opts.secrets) : undefined;
  const selected = opts.selectedItemEvidence ? new SelectedItemEvidenceSession(opts.selectedItemEvidence) : undefined;
  if (opts.stepHandlers && opts.selectedItemEvidence?.bindings.length)
    throw new Error("selected-item evidence requires the built-in step handlers");
  if (opts.stepHealer && opts.selectedItemEvidence?.bindings.length)
    throw new Error("selected-item evidence does not support automatic step healing");
  try {
    return await runHarnessWithCapture(harness, task, opts, capture, selected);
  } finally {
    capture?.finish(opts.signal);
    selected?.finish(opts.signal);
  }
}

async function runHarnessWithCapture(harness: Harness, task: string, opts: RunHarnessOptions, capture?: EvidenceCaptureSession,
  selected?: SelectedItemEvidenceSession): Promise<Result> {
  const { context, planner, driver, critic, reporter } = harness;
  const expectTimeoutMs = opts.expectTimeoutMs ?? DEFAULT_EXPECT_TIMEOUT_MS;
  const ctx = await context.provide(task);
  const original = await planner.plan(ctx);
  let planned = original;
  const judgment = () => ({ ...opts.judgment, opaque: opts.judgment?.opaque ?? true, judgmentIntent: ctx.intent ?? null });
  let cleanup: ReplayCleanupDecision | undefined;
  const notifyCleanup = opts.replayCleanup?.onDecision;
  if (opts.replayCleanup) {
    // A low-level embedder may configure the step verifier independently of its critic.
    const equal = (a?: readonly string[], b?: readonly string[]) =>
      a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => v === b[i]));
    const differentStepMatchRules = !equal(opts.localePrefixes ?? DEFAULT_LOCALE_PREFIXES, opts.judgment?.localePrefixes ?? DEFAULT_LOCALE_PREFIXES)
      || !equal(opts.requestMatch?.allowedHosts, opts.judgment?.requestMatch?.allowedHosts);
    planned = await applyReplayCleanup(planned, { ...opts.replayCleanup, onDecision: decision => { cleanup = decision; } },
      { signal: opts.signal, stepHandlers: opts.stepHandlers, stepHealer: opts.stepHealer, differentStepMatchRules,
        judgment: judgment(), screenshots: opts.captureScreenshots,
        protectedPrefixLength: Math.max(capture?.protectedPrefixLength ?? 0, selected?.protectedPrefixLength ?? 0) });
    opts.signal?.throwIfAborted();
    opts[budgetScope]?.check();
  }
  // Snapshot judgment/collection declarations before browser work. Legacy target identities
  // still flow unchanged through the healer seams; collection declarations cannot be healed.
  const executionScenario = (source: Scenario) => ({ ...source, assertions: source.assertions.map(a => ({ ...a })),
    steps: source.steps.map(step => isCollectionStep(step) && "target" in step
      ? { ...step, target: { collection: validateCollectionTarget(step.target) } } : step) });
  let scenario = executionScenario(planned);
  let contract = await scenarioContract(scenario, judgment());
  if (cleanup?.status === "approved" && compareContracts(scenario.contract, contract) !== "same") {
    // The injected critic's declared settings changed while the approval was being checked.
    // No action has run: the full path is still available without retrying a mutation.
    cleanup = { status: "declined", reason: "stale-approval" };
    scenario = executionScenario(original);
    contract = await scenarioContract(scenario, judgment());
  }
  if (scenario.steps.some(step => "target" in step && step.target.collection?.choice)
    && (!selected || opts.stepHandlers || opts.stepHealer))
    throw new Error("predicate selection requires selected-item bindings and the unmodified replay handlers");
  selected?.validateScenario(scenario);
  const appends = new Appends(driver, scenario.steps.map(step => "target" in step ? step.target.collection : undefined),
    (action,count) => opts.trace?.emit({kind:"collection-append", phase:"replay", payload:{action,count}}),
    () => { opts.signal?.throwIfAborted(); opts[budgetScope]?.check(); });
  const provenance = copyProvenance(scenario.provenance);
  // `wildcards` rides with the scenario, not the run options: whether `*` means "one run-minted
  // segment" is a property of the file being replayed, and an older file predates the notation.
  const urlMatch: ConditionMatchOptions = {
    localePrefixes: opts.localePrefixes,
    wildcards: scenario.wildcards,
    requestMatch: opts.requestMatch,
  };
  const handlers = opts.stepHandlers ?? defaultStepHandlers(opts.actions ?? {}, opts.secrets ?? {}, urlMatch, opts.signal);

  // Drive steps; stop on the first failure but still observe the resulting state.
  // The driver is NOT closed here — whoever constructed it owns its lifecycle (#98).
  const actions: ExecutedAction[] = [];
  for (const step of scenario.steps) {
    if (opts[budgetScope]) opts[budgetScope].phase = "replay";
    opts.signal?.throwIfAborted(); // cooperative cancellation between steps (host owns Stop)
    const budget = opts[budgetScope];
    let recorded: number | undefined;
    const rule = "target" in step ? step.target.collection : undefined;
    if (appends.active) await appends.before(step.kind);
    const stepDriver = appends.bind(selected?.driverFor(step, driver, opts.signal) ?? driver, rule);
    const result = await runStep(handlers, step, stepDriver, actions.length, expectTimeoutMs, urlMatch, opts.stepHealer, opts.trace,
      budget ? action => { recorded = budget.recordAction(action); } : undefined, budget, opts.signal);
    opts.signal?.throwIfAborted();
    opts[budgetScope]?.check();
    actions.push(result);
    if (budget) {
      if (recorded === undefined) budget.recordAction(result);
      else budget.updateAction(recorded, result);
    }
    // A skipped wait performs no input. A skipped load or a replacement
    // step has no reliable before/after pair for the intended action.
    if ((result.skipped && step.kind !== "waitFor") || result.step.kind !== step.kind) appends.reset();
    else if (result.ok && appends.active) await appends.after(actions.length, step.kind, rule);
    // Accept source evidence only after dispatch and post-condition completion. Destination
    // reads share this awaited boundary with checkpoints, before observers or the next action.
    if (selected) {
      await selected.after(result, driver, opts.signal);
      opts.signal?.throwIfAborted();
      opts[budgetScope]?.check();
    }
    // One capture serves both consumers — and only when someone stores it: a host timeline
    // (`onStep`) or a sink that keeps attachment bytes. Nobody watching = no screenshot taken.
    const wantsShot = opts.captureScreenshots && (opts.onStep !== undefined || opts.trace?.acceptsAttachments === true);
    let shot: Promise<string | undefined> | undefined;
    const takeScreenshot = () => shot ??= driver.screenshot().catch(() => undefined);
    if (capture) {
      await capture.after(result, driver, opts.signal, wantsShot ? takeScreenshot : undefined);
      opts.signal?.throwIfAborted();
      opts[budgetScope]?.check();
    }
    const screenshot = wantsShot ? await takeScreenshot() : undefined;
    // `result.step`, not `step` — a healed step is recorded as what actually ran. The `attachment`
    // ref is stamped by the Tracer from this event's `seq`; the bytes go to the sink, not the payload.
    opts.trace?.emit(
      {
        kind: "step",
        phase: "replay",
        stepRef: actions.length - 1,
        payload: { step: result.step, ok: result.ok, skipped: result.skipped, error: result.error, ...(result.errorKind ? { errorKind: result.errorKind } : {}) },
      },
      screenshot,
    );
    if (opts.onStep) {
      opts.onStep({ ...result, index: actions.length - 1, screenshot });
    }
    if (!result.ok) break;
  }

  // Auto-wait for network idle so evidence captures late subresources, not a race (design §3).
  await driver.settle();

  const { checkpoints: _priorCheckpoints, captureRunId: _priorCaptureRunId,
    selectedItems: _priorSelectedItems, selectedItemRunId: _priorSelectedItemRunId, ...observed } = await driver.observe();
  const evidence: Evidence = {
    ...observed,
    ...(capture ? { checkpoints: capture.finish(), captureRunId: capture.runId } : {}),
    ...(selected ? { selectedItems: selected.finish(), selectedItemRunId: selected.runId } : {}),
    execution: { ...observed.execution, actions, blocked: actions.some((a) => !a.ok) },
  };

  // Judge assertions, then require step completion too — either alone can miss a failure.
  const judged = await critic.judge(evidence, scenario.assertions, ctx);
  for (const r of judged.results) opts.trace?.emit({ kind: "assertion", phase: "replay", payload: assertionPayload(r) });
  // Custom params retain their reference identity for existing integrations. If a host mutates
  // those shared inputs during execution/judgment, do not claim a comparable fixed contract.
  const after = await scenarioContract(scenario, judgment());
  const verdict = { ...finalizeVerdict(judged, blockedReason(actions, scenario.steps.length), actions, scenario),
    contract: after.complete && after.fingerprint === contract.fingerprint ? contract : { ...contract, complete: false },
    ...(provenance ? { provenance } : {}) };
  const out: Result = { scenario: scenario.name, context: ctx, evidence, verdict, ...(cleanup ? { replayCleanup: cleanup } : {}) };
  if (cleanup && notifyCleanup) {
    try { notifyCleanup(structuredClone(cleanup)); } catch { /* A diagnostic observer cannot change the verdict. */ }
  }
  if (opts.usage) out.usage = opts.usage();
  await reporter.emit(out);
  return out;
}
