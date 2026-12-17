/** Domain types for the pipeline (Context → Plan → Execute → Judge → Report). App-agnostic by invariant #1. */

export interface Context {
  intent: string;
}

/** Per-step surgical-heal metadata: `intent` is what a heal re-decides from; `expect` is a
 * post-condition replay verifies deterministically (same shape as `waitFor`). See spec/core/surgical-heal.md. */
export interface StepMeta {
  intent?: string;
  expect?: WaitUntil;
}

export type Step = StepMeta &
  (
    | { kind: "goto"; url: string }
    | { kind: "click"; target: Target }
    | { kind: "doubleClick"; target: Target }
    | { kind: "hover"; target: Target }
    | { kind: "type"; target: Target; text: string }
    | { kind: "select"; target: Target; value: string }
    | { kind: "pressKey"; key: string }
    | { kind: "scroll"; direction?: "down" | "up" }
    /** Block until the app reaches a condition (auth ready, a request, an element) before continuing.
     * Deterministic — polls the Driver's own observation, no LLM (invariant #4). */
    | { kind: "waitFor"; until: WaitUntil; timeoutMs?: number }
    /** A product-defined interaction: the host registers a handler for `name`. */
    | { kind: "custom"; name: string; params?: Record<string, unknown> }
  );

/**
 * A condition a `waitFor` step blocks on. All provided fields must hold (AND). Checked against the
 * Driver's `observe()`/`snapshot()` — so any Driver supports it without a new port method.
 */
export interface WaitUntil {
  /** the final URL includes this substring */
  url?: string;
  /** a captured request reached `status`, matched by `urlMatchesFrozen`: the part of `urlIncludes`
   * before `?` is a URL substring, the part after `?` is a subset of the URL's parsed query */
  requestStatus?: { urlIncludes: string; status: number; method?: string };
  /** an element with this accessible name is present (optionally constrained by `role`) */
  text?: string;
  role?: string;
}

/**
 * Locate an element by intent, not a driver handle. A frozen target carries several
 * locators so replay survives UI change without falling back to the LLM:
 * `text` (accessible name) is primary, with `nth` picking among identically-named matches;
 * `role` + `index` (position among same-role elements) is a rename-resilient fallback;
 * `selector` is a CSS escape hatch.
 */
export interface Target {
  /** Explicit run-relative selection (#306), exclusive with all legacy locator fields.
   * The selected resource may differ on each replay. Never a fixed-resource identity. */
  collection?: CollectionDeclaration;
  text?: string;
  role?: string;
  index?: number;
  /**
   * 0-based position among the elements whose accessible name matches `text` (and `role`, when
   * given) — "the 3rd Accept button" is `{ text: "Accept", role: "button", nth: 2 }`. The readable
   * way to address one of several identically-named elements (list UIs), and heal-friendly: the
   * name survives UI change and the position re-derives. Same 0-based convention as `index`;
   * ignored without `text`.
   */
  nth?: number;
  selector?: string;
}

/** Exact accessible identity within a declared scope; never substring/fallback matching. */
export interface CollectionLocator {
  role: string;
  name?: string;
}

/** Measured query/filter/sort state, checked at capture and again before dispatch.
 * Values are persistent, nonsecret authoring data; no credential substitution is performed. */
export interface CollectionCondition {
  control: CollectionLocator;
  value?: string;
  checked?: boolean | "mixed";
  disabled?: boolean;
}

/** Explicit nonsecret resource identity supplied by an application or host. */
export interface CollectionResourceKey {
  kind: "attribute";
  scope: "item" | "action";
  attribute: string;
}

/** A bounded equality predicate, never natural-language eligibility or a locator fallback. */
export interface CollectionChoicePredicate {
  kind: "attribute-equals";
  scope: "item" | "action";
  attribute: string;
  value: string | { bindingId: string };
}

export interface CollectionChoice {
  version: 1;
  cardinality: 1;
  policy: "first-dom";
  identity: CollectionResourceKey;
  where: CollectionChoicePredicate[];
  /** Only a proven pre-dispatch refusal may consume this allowance. */
  maxReselections: 0 | 1;
}

/** Host-chosen ID of the code that reads a collection (#370). Cairn carries it and never
 * interprets it: it is neither a DOM identity nor a selection ID, and it cannot change membership. */
export type CollectionReaderId = string;

interface CollectionScope {
  root: CollectionLocator;
  readerId?: CollectionReaderId;
  itemRole: "listitem" | "option";
  /** Exactly one matching action inside the selected member, excluding nested collections. */
  target: CollectionLocator;
  order: "dom";
  conditions?: CollectionCondition[];
}

type ExactCount = { expectedCount: number; minCount?: never };
/** The driver must bind a gap-free prefix from the start, including at least this many members. */
type PrefixCount = { minCount: number; expectedCount?: never };

/** Host-declared plain links with no accessible collection root (#343). Membership is the
 * host's CSS, never inferred from names, siblings or layout. */
export interface LinkMembership {
  /** Must match exactly one element, which bounds the collection. */
  scope: string;
  /** Run as `scope.querySelectorAll(member)`, so it starts with `:scope`. Every match is a member. */
  member: string;
  /** Selector inside the member for its link. Without it, the member itself is the link. */
  action?: string;
  /** With `action`: the member's links must all share one href. It counts once; the first link is clicked. */
  group?: "destination";
}
export type LinkCollectionScope = (ExactCount | PrefixCount) & {
  links: LinkMembership;
  from?: never;
  readerId?: CollectionReaderId;
  order: "dom";
  index: number;
  root?: never; itemRole?: never; target?: never; conditions?: never; choice?: never;
};

/** A position and an eligible choice are separate persisted contracts. This is the role form, the
 * type `Driver.observeCollection` receives; link declarations reach `Driver.observeLinkCollection`. */
export type CollectionTarget = CollectionScope & { links?: never } & (
  | { /** Zero-based position among ALL members, not only enabled/matching action candidates. */
      index: number; choice?: never } & ((PrefixCount & { from?: "last-append" }) | { expectedCount?: number; minCount?: never; from?: never })
  | { choice: CollectionChoice; from?: never; index?: never; expectedCount?: number; minCount?: never }
);
/** Either collection form, as a `Target.collection` declares it. */
export type CollectionDeclaration = CollectionTarget | LinkCollectionScope;

/** Discovery only. The replay declaration always has a resolved, named root. */
export type PageCollectionTarget = Omit<CollectionScope, "root"> & {
  root: { role: string; choose: "page" };
  from?: never;
  index: number;
} & (ExactCount | PrefixCount);

export interface CollectionRootCandidate {
  /** Driver-local handle bound to this observation and to the root node, not its name. */
  id: string;
  name: string;
  /** One-based position before excluding unnamed or ambiguously named roots. */
  position: number;
}

/** Run-local adapter facts. Refs bind both the node and collection/condition continuity.
 * Missing or ambiguous actions retain their member's position with no target. */
export interface CollectionObservation {
  /** Run-local node tokens, required only for last-append dispatch. */
  rootIdentity?: string;
  order: "dom";
  complete: boolean;
  /** Count of consecutive members verified from position zero. For minCount, the exact ref
   * also guards this prefix and the selected action until dispatch. Not a total. */
  verifiedPrefixLength?: number;
  items: Array<{ position: number; identity?: string; target?: PageElement; disabled?: boolean;
    /** Measured in the same observation as membership, including ineligible members. */
    choice?: { complete: boolean; key?: string; values?: string[] } }>;
  conditions: Array<{ value?: string; checked?: boolean | "mixed"; disabled?: boolean }>;
}

/** Provenance of a frozen assertion, recorded at freeze (spec/core/trace.md): `user` = merged
 * from the case's own criteria (`SuiteCase.expect`/`assertions`); `derived` = grounded from the
 * observed evidence by `deriveAssertions`. Absent on skills frozen before provenance shipped —
 * a reader surfaces those as "unknown", never guesses (fail-closed, like a missing `caseHash`). */
export interface AssertionMeta {
  origin?: "user" | "derived";
  /** Already satisfied by the starting state (right after the entry goto), so this check can pass
   * without the flow doing anything (#137). Stamped at freeze; when EVERY assertion carries it,
   * replay fails closed — the empty-assertion rule's sibling. */
  vacuous?: true;
  /** Why the check cannot discriminate, when it is not the usual reason. Absent means the starting
   * state already satisfied it; `no-destination` means the freeze had a destination it could not
   * name (no path, or a run-minted last segment), so "the flow navigated somewhere" is all that is
   * left. The verdict says which, instead of reporting a flow that did navigate as one that
   * changed nothing. */
  vacuousBecause?: "no-destination";
}

/**
 * `expect` is the only kind an LLM judges; a scenario with only mechanical kinds replays
 * deterministically (invariant #4).
 */
export type Assertion = AssertionMeta &
  (
  | {
      kind: "navigated";
      to?: string;
      /** Discovery already observed this destination before the last executed step whose request
       * tail contains a successful, non-benign, same-site mutation (#203). Advisory provenance:
       * reaching this URL does not prove post-mutation navigation, nor that navigation is pending.
       * Stamped only on derived assertions; replay judgment is unchanged. Correct on-page saves
       * also carry this marker: it must not become a failure gate without additional evidence. */
      observedBeforeLastMutation?: true;
    }
  | { kind: "no-console-errors" }
  | { kind: "no-failed-requests" }
  /** `urlIncludes` matches the same way as `WaitUntil.requestStatus` (`urlMatchesFrozen`): substring
   * before `?`, parsed-query subset after. `method` (optional) scopes the match, so a same-prefix
   * GET can't satisfy a POST check — parity with the step-level `expect.requestStatus`. */
  | {
      kind: "request-status";
      urlIncludes: string;
      status: number;
      method?: string;
      /** Host criteria (`DiscoverOptions.criteria`) this check was PROPOSED for. Records why the
       * model proposed it, never that it suffices to prove the criterion, and it takes no part in
       * judgment, grading or the contract fingerprint. Set only on a model-proposed check, only
       * with ids the host supplied; absent otherwise. A `SuiteCase.assertions` check's ids are
       * dropped at the freeze. */
      criterionIds?: string[];
    }
  | { kind: "expect"; criterion: string }
  /** A product-defined success criterion: the host registers a handler for `name`. */
  | { kind: "custom"; name: string; params?: Record<string, unknown> }
  );

/** A success criterion the host approved for a discovery. `id` is the host's own handle. */
export interface HostCriterion {
  id: string;
  text: string;
}

/** Declared judgment inputs, not a content hash of the steps or a guarantee of equal outcomes. */
export interface ContractIdentity {
  version: 1;
  fingerprint: string;
  intentHash?: string;
  /** False when intent/judge inputs are unknown or cannot be represented without loss. */
  complete: boolean;
}

/** Creation inputs are separate from the contract that judges replay. No raw app description. */
export interface ScenarioProvenance {
  appContextHash?: string;
}

/** Why authoring stopped incomplete; not evidence of an application defect. */
export type TruncationReason = "no-progress" | "action-no-progress" | "page-guidance-expired" | "click-dispatch-uncertain"
  | "action-dispatch-uncertain" | "selection-unbound" | "selection-failed" | "selection-unproven";

export interface Scenario {
  name: string;
  /** Optional on legacy files. Recomputed from current inputs for each verdict. */
  contract?: ContractIdentity;
  provenance?: ScenarioProvenance;
  steps: Step[];
  assertions: Assertion[];
  /** Set when discovery stops incomplete, including an unconfirmed guided click. That click
   * is not in the confirmed steps, and its possible effects are not assertion evidence. */
  truncated?: boolean;
  /** Advisory authoring failure, not evidence of a product defect. */
  truncationReason?: TruncationReason;
  /** Set by discover when this freeze wrote a `*` for a segment the run minted, in a `navigated`
   * destination or a step's URL expect. Absent means the file predates the notation, so a `*` in it
   * is a literal path character and is matched as one — a page whose real path contains one keeps
   * the meaning it was frozen with instead of quietly widening under a newer engine. */
  wildcards?: true;
  /** `METHOD url` of a request discover saw the flow fire that no check could be frozen for — its
   * URL has no stable path to check (`POST https://api.shop.co/`, or a run-minted first path
   * segment), so any check written from it would be satisfied by every request to that host.
   * Advisory (spec/core/judgment.md): the remaining assertions can be satisfied without the action
   * ever firing, and the CLI says so at freeze time; replay does not fail on it yet. Absent whenever
   * a proof was frozen. */
  unprovenAction?: string;
  /** Host criteria (`DiscoverOptions.criteria`) with no surviving request check attributed to them:
   * never proposed for, or proposed for and dropped by grounding. Not a verdict on the criterion.
   * Absent when no criteria were supplied or every one is attributed. */
  unattributedCriteria?: string[];
}

/** Opt into measured facts and exact-node references; omitted keeps legacy snapshots. */
export interface SnapshotOptions {
  perception?: boolean;
  /** Include extra measured state for comparing actions. Omit for ordinary perception. */
  actionOutcomes?: boolean;
}

/** Measured state of the region affected by Driver.scroll. Omission means unknown.
 * Identity must survive snapshots but change across documents/regions. Coverage promises
 * the snapshot covers this region's accessible content; never infer it from an unchanged list.
 * These run-local facts are not persisted in scenarios or diagnostic fingerprints. */
export interface ScrollState {
  region: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scrollWidth: number;
  scrollHeight: number;
}

/** The target-bearing actions a decision can aim at one observed element. */
export type TargetAction = "click" | "doubleClick" | "hover" | "type" | "select";

/** Measured per-action eligibility of one observed element, supplied by a Driver or host and valid
 * only for the snapshot that carries it. A missing action is unknown, never a negative fact. Only
 * "disallowed" changes behavior: the engine rejects that action on that exact target before dispatch. */
export type ActionEligibility = Partial<Record<TargetAction, "supported" | "disallowed">>;

/** An observed candidate; accessible semantics remain separate from measured interaction facts. */
export interface PageElement {
  /** Opaque driver token. Never persisted or sent directly to the model. */
  ref?: string;
  /** Positive measured facts; absence means unknown. */
  inActivePopup?: boolean;
  occluded?: boolean;
  /** A measured interaction candidate (for example cursor:pointer), not proof of action success. */
  clickable?: boolean;
  /** Driver-local measured clickable region identity, meaningful within this snapshot. */
  clickableRegion?: string;
  /** Optional measured action eligibility. Not derived from `clickable`, `role` or `disabled`. */
  actions?: ActionEligibility;
  role: string;
  name: string;
  checked?: boolean | "mixed";
  /** Observed toggle, selection and disclosure states. Missing does not mean false. */
  pressed?: boolean | "mixed";
  selected?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  value?: string;
}

/** Emitted per executed step so a consumer (e.g. a desktop timeline) can render live progress. */
export interface StepProgress extends ExecutedAction {
  index: number;
  /** A screenshot data URL, present only when screenshot capture is enabled. */
  screenshot?: string;
}

export interface SettleOptions {
  idleMs?: number;
  timeoutMs?: number;
  pollMs?: number;
  /** URL substrings excluded only from the network-idle wait. Requests remain in evidence
   * and assertions; this is separate from the product's benign failure policy. */
  ignoreRequests?: readonly string[];
}

export interface NetworkRequest {
  method: string;
  url: string;
  status: number;
  resourceType?: string;
}

/** Three observable layers. Execution + logic drive the deterministic verdict (never "the screen
 * looked right"); perception (screenshots) feeds the host's visual replay and is available to custom
 * checks — built-in critics don't judge it yet (LLM-vision assertions are future). */
export interface Evidence {
  /** Run-local relation results only; raw selected/destination keys are not exported. */
  selectedItems?: import("./selected-item-evidence.js").SelectedItemEvidenceRecord[];
  selectedItemRunId?: string;
  /** Run-local intermediate reads. Never reused as final-page evidence or persisted in Scenario. */
  checkpoints?: import("./evidence-capture.js").EvidenceCheckpointRecord[];
  captureRunId?: string;
  execution: {
    actions: ExecutedAction[];
    navigated: boolean;
    finalUrl?: string;
    blocked: boolean;
  };
  perception: {
    screenshot?: string;
  };
  logic: {
    requests: NetworkRequest[];
    console: ConsoleMessage[];
  };
}

/** Why a step could not run, typed where the error is thrown so a verdict never has to read the
 * message (#212). `resolution`: the target did not resolve. `post-condition`: the step ran but its
 * `expect` never held. `timeout`: a `waitFor` gave up. `transport`: the driver's own machinery
 * failed (browser gone, a call that never returned). `handler`: the host registered no handler. */
export type StepErrorKind = "resolution" | "post-condition" | "timeout" | "transport" | "handler";

export interface ExecutedAction {
  /** The step that ran: a successful StepHealer replacement, not the planned step it replaced. */
  step: Step;
  ok: boolean;
  error?: string;
  /** Typed cause of `error`, when the thrower said (`stepError`); absent for an untyped throw. */
  errorKind?: StepErrorKind;
  /** True when the step was not executed because its `expect` already held (idempotency pre-check).
   * Surfaced so a skip is always observable — a wrongly pre-satisfied expect must never hide as a
   * plain ok (#86). */
  skipped?: boolean;
}

export interface ConsoleMessage {
  type: string;
  text: string;
}

export interface AssertionResult {
  /** A required custom check could not be confirmed; another passing check cannot cover it. */
  required?: true;
  assertion: Assertion;
  passed: boolean;
  detail?: string;
  /** Every distinct HTTP status the critic saw: for `request-status` the endpoint's responses (the
   * matched one when it passed), for `no-failed-requests` each unrecovered failure; arrival order,
   * `0` for a request still pending. Structured so a reader never parses `detail` (#212). */
  statuses?: number[];
  /** The critic could not judge this check at all: the LLM behind an `expect` failed, or no
   * handler exists for the kind or the `custom` name. `inconclusive` means the host lacked
   * evidence on this run; passed is false but this is neither a pass nor an app failure. */
  reason?: "judge-failed" | "no-handler" | "inconclusive";
}

/**
 * What a red verdict asks the reader to do next (#173). `flow`: the app did not do what the flow
 * asserts — block the build. `script`: the frozen scenario no longer fits the app (a step could not
 * run, or the freeze proves nothing) — re-discover. `environment`: neither the app nor the script —
 * the run's machinery (browser, transport, judge) or the host's setup (a handler nobody registered),
 * or the app refusing the caller with 401/403/429 — retry, or fix the setup. Derived from evidence
 * the verdict already holds; leans to `flow` when unsure, so a real regression is never filed
 * under "retry".
 */
export type FailureClass = "flow" | "script" | "environment" | "budget";

/**
 * What a green verdict actually proves (#197), the mirror of `failure` on a red. A green from a
 * 2xx mutation and a green from "the final URL matched" are not worth the same, and a consumer
 * rendering a run should be able to say which it got. Advisory: `passed` is unchanged.
 */
export interface VerdictProof {
  /** The strongest thing the checks prove. `work`: a non-vacuous `request-status` or `custom`
   * check saw the action happen. `judged`: no mechanical proof, but an LLM `expect` judged the
   * outcome — a claim about the work, not a measurement of it. `arrival`: only a destination
   * (`navigated` with `to`) held — the page was reached, the work is inferred. `none`: nothing
   * here speaks to the flow — the health guards still fire on an error, but a flow that quietly
   * did nothing passes. (Over a freeze, `none` also covers "every check vacuous"; on a green
   * verdict that case never arrives, because #137 fails it closed.) */
  grade: "work" | "judged" | "arrival" | "none";
  /** Flow checks that could have gone red: not stamped `vacuous` at freeze (#137). Guards are
   * counted apart, under `guards`. */
  discriminating: number;
  /** Flow checks the starting state already satisfied — they cannot fail, so they prove nothing. */
  vacuous: number;
  /** Non-vacuous flow checks by what they prove: `work` (`request-status`, `custom`), `arrival`
   * (`navigated` with a destination). */
  work: number;
  arrival: number;
  /** App-health guards present (`no-failed-requests`, `no-console-errors`), counted by kind, not
   * by stamp: the freeze marks them vacuous on a clean start so a guards-only scenario fails
   * closed, yet a flow can still trip them, so they are neither discriminating nor vacuous here. */
  guards: number;
  /** An action the freeze saw fire that none of these checks can express (#184), carried from
   * the scenario so a replay's green says it too. */
  unprovenAction?: string;
}

export interface Verdict {
  /** Runtime stop, not an application assertion failure. */
  budget?: import("./budget.js").BudgetExhaustion;
  passed: boolean;
  /** Contract actually used for this judgment; missing on historical/unevaluated results. */
  contract?: ContractIdentity;
  /** Provenance of the scenario being judged, not the host's current description. */
  provenance?: ScenarioProvenance;
  results: AssertionResult[];
  /** Set when the verdict didn't come from the results alone — e.g. failing closed on an empty assertion set. */
  detail?: string;
  /** Present only when `passed` is false: which of the three next actions this red calls for. */
  failure?: FailureClass;
  /** Present only when `passed` is true: how much this green is worth (#197). */
  proof?: VerdictProof;
  /** Why the verdict failed closed regardless of the results: no assertions (#69), every one
   * vacuous (#137), a replay that blocked (#90), a re-discovery that ended before `done` (#186). */
  failClosed?: "no-assertions" | "all-vacuous" | "all-inconclusive" | "blocked" | "truncated";
}

/** What one completion cost, reported by a backend that can measure (HTTP APIs report exact
 * token counts; subprocess backends can't and simply never report — absent fields = unknown). */
export interface LlmUsage {
  inputTokens?: number;
  outputTokens?: number;
  /** Prompt tokens served from the provider's cache (billed cheaper). */
  cacheReadTokens?: number;
}

/** Aggregated LLM usage for one run. `llmCalls` is exact — counted at the seam regardless of
 * backend; token sums cover only the `measuredCalls` that reported. A clean deterministic
 * replay shows `llmCalls: 0` — the engine's core economics, proven per run. */
export interface RunUsage {
  llmCalls: number;
  measuredCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface Result {
  /** Present only when replay was asked to use a cleanup approval. */
  replayCleanup?: import("./replay-cleanup.js").ReplayCleanupDecision;
  scenario: string;
  context: Context;
  evidence: Evidence;
  verdict: Verdict;
  usage?: RunUsage;
}
