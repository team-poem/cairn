/**
 * The ports of the cairn engine (invariant #2: add behavior by implementing one of these,
 * never by branching inside a stage). Core depends only on these; `../adapters` implement them.
 */
import type {
  Assertion,
  AssertionResult,
  Context,
  CollectionTarget,
  CollectionObservation,
  PageCollectionTarget,
  CollectionRootCandidate,
  Evidence,
  LinkCollectionScope,
  LlmUsage,
  PageElement,
  SnapshotOptions,
  ScrollState,
  Result,
  Scenario,
  SettleOptions,
  Step,
  Target,
  Verdict,
} from "./types.js";
import type { TraceEvent } from "./trace.js";
import type { PageGuidanceScope, PageGuidanceScopeFacts } from "./guidance-scope.js";
export type { PageGuidanceLocator, PageGuidanceSet, PageGuidanceScope, PageGuidanceScopeNode, PageGuidanceScopeFacts, GuidanceScopeDiagnostic } from "./guidance-scope.js";
export { ScopedGuidanceExpired } from "./guidance-scope.js";

/** Grounding from any source (NL, git diff, ticket, RAG). */
export interface ContextProvider {
  provide(task: string): Promise<Context>;
}

/**
 * Intent → ordered Scenario for the plan-then-execute pipeline (frozen replay uses no LLM, invariant #4).
 * Discovery is NOT a Planner: `discover()` is a separate free function that interleaves observe→act→adapt
 * against the live browser (invariant #3), so it can't be a pure `plan(ctx)`. The CLI's `discover` calls
 * it directly, outside the Harness/Planner pipeline.
 */
export interface Planner {
  plan(ctx: Context): Promise<Scenario>;
}

/** Drives a browser. Replaceable without touching core (invariant #5); resolves targets from intent, not handles.
 *
 * Lifecycle: whoever constructs a Driver owns it — the engine closes only drivers it created
 * (`runScenario`'s default); a caller-supplied driver is closed by the caller. `close()` ends the
 * session permanently: a closed driver must not be reused — construct a new instance instead (#98).
 *
 * Trusted input: interaction methods (`click`/`type`/`select`/…) must dispatch *trusted*,
 * user-level events (CDP input, real key/mouse), never a synthetic JS `.click()` — a controlled
 * component ignores untrusted events, so a shortcut would silently no-op. The reference driver
 * (Chrome DevTools MCP) satisfies this; a custom driver must too.
 *
 * Accessible semantics stay a11y-native: `snapshot()` reports what the accessibility tree exposes — cairn
 * perceives like assistive tech, so a control whose state lives outside a11y (a custom widget with
 * no `aria-checked`/role/name — an accessibility violation) is *invisible or mis-reported to cairn
 * exactly as it is to a screen reader*. The engine does not special-case app-specific DOM to work
 * around this (invariant #1). A consumer whose app has such widgets injects corrected perception by
 * wrapping `snapshot()` in its own Driver — the sanctioned seam — while the real fix is the app
 * exposing proper ARIA state.
 *
 * `snapshot({ perception: true })` may additionally return measured interaction facts and opaque
 * refs. Supply candidates in source order without a model-budget cutoff; the engine owns ranking
 * and quotas. Do not change a role to encode a clickable hint. Exact refs require `locateRef` and
 * every targeted action to address the same observed node or fail, never reselect by name. See
 * spec/core/perception.md for the selection policy, lifetime, and legacy compatibility contract.
 *
 * A Driver that throws can say why (#212): `throw stepError("transport", msg)` — or any Error with
 * a plain `kind` of `resolution` | `post-condition` | `timeout` | `transport` | `handler` — decides
 * whether the red is the script's (exit 3, re-discover) or the environment's (exit 4, retry). An
 * untyped throw counts as the script's, the loud side. */
export interface Driver {
  goto(url: string): Promise<void>;
  /** A guidance receipt requires full scope validation (see snapshotWithGuidanceScope), then
   * checkBeforeDispatch immediately before submitting input. Propagate a thrown check. */
  click(target: Target, ref?: string, checkBeforeDispatch?: () => void): Promise<void>;
  /** Observe one action, including multi-input actions such as opening a custom select and
   * choosing an option. Call beforeSend immediately before each input, never on a lookup.
   * Propagate a thrown check without sending that input. An acknowledged first input cannot
   * be undone by failure to resolve the second target. Synchronous; implement both hooks. */
  armActionOutcomeDispatch?(beforeSend: () => void): void;
  clearActionOutcomeDispatch?(): void;
  /** Opt in for one click only. Immediately before sending input, call beforeClick with the
   * document/node identity of the resolved target, or undefined if it could not be measured.
   * A thrown callback vetoes dispatch. Never infer an identity from a locator, role or name.
   * Check checkActive again before any follow-up input (e.g. accepting a native dialog). */
  armActionOutcomeIdentity?(beforeClick?: (identity: string | undefined) => void, checkActive?: () => void): void;
  /** Consume the identity after a confirmed click on that node, clearing the arm even if
   * dispatch failed. Tokens are transient, not locators, trace data or replay evidence. */
  takeActionOutcomeIdentity?(): string | undefined;
  doubleClick(target: Target, ref?: string): Promise<void>;
  hover(target: Target, ref?: string): Promise<void>;
  type(target: Target, text: string, ref?: string): Promise<void>;
  /** Resolve a target and return it enriched with resilient locators (role, structural index) for freezing. */
  locate(target: Target): Promise<Target>;
  /** Exact-node capability: enrich and dispatch the SAME observed node, or reject stale refs.
   * Implementations accepting refs must honor them in every target-bearing interaction. */
  locateRef?(ref: string): Promise<Target>;
  /** Reader IDs (#370) this driver serves, for both `observeCollection` and `observeLinkCollection`.
   * A collection that declares a `readerId` is observed only when the ID is listed here. A driver that
   * omits this, or an unlisted ID, is refused with `unsupported` and zero clicks, because a driver that
   * predates readerId would silently read its default list. Targets without a `readerId` are unaffected. */
  readonly readerIds?: readonly string[];
  /** Named readers that support node identity in both observations. */
  readonly collectionIdentityReaderIds?: readonly string[];
  /** All current members in DOM order, including ineligible ones. Tokens must survive
   * recapture but not node replacement. Never invalidate a pending action's refs.
   * For last-append dispatch observeCollection receives absolute index/minCount and
   * returns the same rootIdentity and item identities with the guarded prefix. */
  observeCollectionMembership?(selection: CollectionTarget): Promise<{rootIdentity: string; identities: string[]}>;
  /** Subset of readerIds that can enumerate page-chosen roots and guard the chosen node through
   * dispatch (#386). A named reader that implements only replay does not opt in by inheritance. */
  readonly collectionRootReaderIds?: readonly string[];
  /** Observe a declared collection independently of model selection/truncation. Full coverage
   * is required unless minCount is declared. For minCount, report verifiedPrefixLength only
   * if position zero and every following position in that prefix are established.
   * Each returned ref must reject changed membership/order, control conditions or selected-node
   * state before targeted dispatch. With minCount it is sufficient to guard the required prefix;
   * additions beyond it do not change the selected position. Choice declarations require complete identity
   * and predicate facts for every member; ignoring them cannot authorize dispatch. Never reselect
   * by name or silently substitute a neighbor.
   * A declared `readerId` selects the host's reader. Core hands it to the driver only when the
   * driver lists it in `readerIds`; otherwise it refuses with `unsupported` before any observation.
   * Optional: unsupported drivers are refused by the built-in handler before any action. */
  observeCollection?(selection: CollectionTarget): Promise<CollectionObservation>;
  /** Enumerate uniquely replayable roots in observed order without invalidating action refs. */
  observeCollectionRoots?(selection: PageCollectionTarget): Promise<{ candidates: CollectionRootCandidate[] }>;
  /** Measure only the root bound to rootId. Its exact action refs must also guard that same
   * root and its unique replay name through dispatch. Never fall back to a name lookup. */
  observeCollectionAtRoot?(selection: CollectionTarget, rootId: string): Promise<CollectionObservation>;
  /** Perform exactly one collection click, retaining an explicit pre-action resource key only
   * when continuity with the actual dispatched target is confirmed. Missing evidence returns
   * incomplete; a thrown operation must NEVER be retried to recover evidence. The sole exception
   * is SelectionNotDispatchedError for an invalidated choice reference BEFORE any mutation call:
   * it certifies non-dispatch and permits only explicitly bounded fresh selection, not a retry
   * of the old reference. Never use that error after a transport call may have sent the click. */
  clickWithSelectedItemEvidence?(target: Target, ref: string,
    source: import("./selected-item-evidence.js").SelectedItemKey): Promise<import("./selected-item-evidence.js").ResourceKeyObservation>;
  /** Independently read one explicitly configured destination key, not an expected value. */
  readResourceKey?(destination: import("./selected-item-evidence.js").DestinationResourceKey): Promise<import("./selected-item-evidence.js").ResourceKeyObservation>;
  /** Observe a declared plain-link collection (#343) under the observeCollection contract. A member's
   * action is its declared link, bound to that link's exact node, and a changed href expires the ref.
   * Optional: without it, link collections are refused before any action. */
  observeLinkCollection?(selection: LinkCollectionScope): Promise<CollectionObservation>;
  /** Click a link collection's selected link once. Return its href as the final guard reads it,
   * immediately before dispatch, complete only when the click left that document for a new one in
   * the same tab. Refuse, before dispatch, a link whose arrival cannot be observed (new tab,
   * download, same document, non-http). Optional: without it, a link destination check is refused
   * in discovery and left unconfirmed on replay, never passed. */
  clickLinkWithDestination?(target: Target, ref: string): Promise<import("./selected-item-evidence.js").ResourceKeyObservation>;
  /** Read the top-level URL, without its fragment, of the tab the last clickLinkWithDestination
   * dispatched in, by that tab's identity rather than whichever tab is selected. */
  readLinkArrival?(): Promise<import("./selected-item-evidence.js").ResourceKeyObservation>;
  /** Choose an option in a dropdown by its value — native `<select>` or a custom ARIA
   * combobox/listbox/option, resolved by the driver. */
  select(target: Target, value: string, ref?: string): Promise<void>;
  /** Press a key or combo (e.g. "Enter", "Escape", "Control+a"). */
  pressKey(key: string): Promise<void>;
  /** Scroll the page to reveal lazy/below-the-fold content. */
  scroll(direction?: "down" | "up"): Promise<void>;
  /** Capture the current page as a data URL (for visual replay); undefined if unavailable. */
  screenshot(): Promise<string | undefined>;
  snapshot(options?: SnapshotOptions): Promise<PageElement[]>;
  /** Fresh perception rows for a pending task, without replacing the existing exact-node
   * guard. Emit an existing ref only for its original node. Adapters implementing this
   * capability require an exact ref (or a validated guidance receipt) for task inputs;
   * their ordinary name lookup may use fuzzy fallbacks. */
  snapshotForTask?(options: SnapshotOptions): Promise<PageElement[]>;
  /** Capture the ordinary perception snapshot and optional scope facts at the same observation.
   * Only attest complete facts for exhaustive, disjoint matches and stable node identities.
   * Dispatch requires a nonempty, temporary targetRef bound to these facts and this unique node.
   * click(target, targetRef, checkBeforeDispatch) must recheck the document and URL, the unique actionable
   * target, and all declared prerequisite identities, states, membership and order immediately
   * before input. Never choose a fallback target. If this cannot be established, do not click.
   * Reject expired receipts before calling checkBeforeDispatch. Once that callback returns,
   * an ordinary failure is an unconfirmed click, not a reason to retry. Propagate transport
   * errors and cancellation as such; never retry an input that may have been submitted.
   * Receipts are private to discovery/exploration; they are not model refs or replay locators.
   * When scope coverage cannot be established, still provide the listing but omit facts. */
  snapshotWithGuidanceScope?(scope: PageGuidanceScope, options?: SnapshotOptions): Promise<{elements: PageElement[]; facts?: PageGuidanceScopeFacts; targetRef?: string}>;
  /** Optional positive coverage of the region scroll() actually affects. Unknown/unsupported
   * topology returns undefined. Called only by an opted-in discovery policy, around its snapshot. */
  scrollState?(): Promise<ScrollState | undefined>;
  /** Auto-wait for the app to quiesce after an action (network idle + any render/JS beat a driver can
   * observe). Best-effort, time-bounded, never throws. It is a *heuristic*, not a guarantee — a step's
   * real readiness is gated deterministically by its `expect` (polled at replay, invariant #4) or an
   * explicit `waitFor`; `settle` just reduces the race, it doesn't replace them (design §3). */
  settle(options?: SettleOptions): Promise<void>;
  /** Request evidence is cumulative within the driver session: append new requests and update
   * pending statuses in place. Navigations must not shrink/reorder the log used by step watermarks.
   * Independent runs use fresh drivers; a goto within a run is not an evidence reset. */
  observe(): Promise<Evidence>;
  close(): Promise<void>;
}

/** A product-defined interaction for a `{ kind: "custom", name }` step — composes the Driver. */
export type CustomAction = (driver: Driver, params: Record<string, unknown>) => Promise<void>;

/** Correct the perceived state of controls a page exposes OUTSIDE the a11y tree (a custom checkbox
 * whose visual state lives in a styled class, not `aria-checked`). Runs on each snapshot before the
 * elements reach the model, returning them with corrected state. The engine stays a11y-native and
 * app-agnostic (invariant #1) — it offers the seam; the consumer supplies the app-specific reading. */
export type PerceptionAdapter = (elements: PageElement[]) => PageElement[] | Promise<PageElement[]>;

/** One listed row of the observation a decision will use: no refs, values or measured geometry. */
export interface PageGuidanceElement {
  role: string;
  name: string;
  nth?: number;
  checked?: boolean | "mixed";
  disabled?: boolean;
  inActivePopup?: boolean;
}

/** The documented view a page-guidance provider receives for ONE decision observation (#304). */
export interface PageGuidanceRequest {
  purpose: "discover" | "explore";
  /** The engine's temporary observation ID, never a Driver ref; not stable across runs. */
  observationId: string;
  /** Read immediately before this observation's capture. Not atomic with it. */
  url?: string;
  /** The rows the model sees, in listing order, after `perceive` and selection. */
  elements: readonly PageGuidanceElement[];
  /** Aborted on provider timeout, caller cancellation or run deadline. */
  signal: AbortSignal;
}

/** Host-authored advice for the current observation only. Never evidence, permission or a check.
 * Must not drive the browser or call a model on the engine's behalf. */
export type PageGuidanceReply = string | { text: string; freshness: "declared-scope" } | undefined;
export type PageGuidanceProvider = (request: PageGuidanceRequest) => PageGuidanceReply | Promise<PageGuidanceReply>;

/**
 * One link in the Execute stage's dispatch chain (invariant #2): the pipeline routes each Step
 * to the first handler that `supports` it, instead of branching inside the stage. Built-in kinds
 * and product `custom` actions resolve through this one seam (Spring `HandlerAdapter`-style).
 */
export interface StepHandler {
  supports(step: Step): boolean;
  execute(step: Step, driver: Driver): Promise<void>;
}

/** Repairs a step whose `expect` failed at replay — surgically, from the step's `intent`, not by
 * re-discovering the whole scenario. The LLM lives here (sanctioned, invariant #4(b)); injected only
 * when healing is asked, so clean replay stays LLM-free. Returns the corrective step, or null. */
export interface StepHealer {
  /** Call onDeclined only when returning null without attempting a corrective action, including
   * through privately held drivers. It permits one check of the original expect, not success by
   * itself. A failed/uncertain dispatch must not call it. Null alone preserves the failed step. */
  heal(step: Step, index: number, driver: Driver, onDeclined?: () => void): Promise<StepHeal | null>;
}

export interface StepHeal {
  index: number;
  step: Step;
}

/**
 * Persists frozen scenarios. `ref` is a store-defined reference — a file path for the built-in
 * `FileSkillStore`; an S3 key, DB id, or registry name for another store. `load` throws when the
 * reference is missing or the artifact isn't a bare Scenario; `freeze` returns the canonical
 * reference it wrote. The CLI's load/replay/freeze paths all route through this port
 * (invariant #2) — the frozen skill itself stays plain data either way (pattern ≠ data).
 */
export interface SkillStore {
  load(ref: string): Promise<Scenario>;
  freeze(ref: string, scenario: Scenario): Promise<string>;
}

/**
 * One link in the Judge stage's dispatch chain (mirror of StepHandler): a Critic routes each
 * Assertion to the first handler that `supports` it. Mechanical, product `custom`, and LLM
 * `expect` checks compose as separate handlers — critics differ only by which they register.
 * Optional `ctx` grounds LLM judgment (e.g. the task intent); deterministic handlers ignore it.
 */
export interface AssertionHandler {
  supports(assertion: Assertion): boolean;
  judge(
    assertion: Assertion,
    evidence: Evidence,
    ctx?: Context,
  ): AssertionResult | Promise<AssertionResult>;
}

/** Judges evidence against assertions (mechanical, baseline, or LLM). Optional `ctx` grounds LLM judgment (e.g. the task intent); deterministic critics ignore it, so replay stays deterministic (invariant #4). */
export interface Critic {
  judge(evidence: Evidence, assertions: Assertion[], ctx?: Context): Promise<Verdict>;
}

/** Emits a result anywhere — console, json, an arbitrary tracker. */
export interface Reporter {
  emit(result: Result): Promise<void>;
}

/** Bytes for an attachment a `step` event refers to by `id` (spec/core/trace.md §Attachments).
 * `data` is a data URL, as `Driver.screenshot()` returns it — each serialization decides what to
 * do with it (a stored trace writes a sidecar; a live stream may forward the URL as-is). */
export interface TraceAttachment {
  /** Seq-derived, assigned by the Tracer — the same string the step event carries. */
  id: string;
  /** `data:<mediaType>;base64,<payload>`. */
  data: string;
}

/** Receives the lifecycle event stream (spec/core/trace.md). Sync fire-and-forget: the engine
 * calls it inline and swallows throws — an implementation that does IO buffers internally.
 * Absent → no events are built at all (zero cost), and behavior is unchanged. */
export interface TraceSink {
  emit(event: TraceEvent): void;
  /** Optional. A sink that implements it gets attachment bytes and its step events carry
   * `attachment` ids; a sink that doesn't never causes them to be captured at all (zero cost —
   * same stance as an absent sink). Called before the event that references the id. */
  attach?(attachment: TraceAttachment): void;
}

export interface Harness {
  context: ContextProvider;
  planner: Planner;
  driver: Driver;
  critic: Critic;
  reporter: Reporter;
}

/** Model-agnostic LLM seam (invariant #5); `createLlmClient` picks the implementation. */
export interface LlmClient {
  readonly id: string;
  complete(prompt: string, opts?: CompleteOptions): Promise<string>;
}

export interface CompleteOptions {
  /** Cooperative cancellation, including a run's remaining deadline. */
  signal?: AbortSignal;
  system?: string;
  maxTokens?: number;
  /** Report what this completion cost, when the backend can measure it (HTTP APIs). Call at most
   * once per completion; a backend that can't measure (subprocess CLIs) just never calls it —
   * measurement is owned by the seam, never fabricated by the engine. */
  onUsage?: (usage: LlmUsage) => void;
}
